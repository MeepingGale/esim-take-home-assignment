import { Inject, Injectable, Logger } from "@nestjs/common";
import type { ChannelGateway, FailedLine } from "../channels/gateway.js";
import { APP_CONFIG, BUYER_NOTIFIER, CHANNEL_GATEWAYS, CLOCK } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import type { Channel, OrderStatus, UnitStatus } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";
import type { BuyerNotifier } from "./notifier.js";

const DONE: UnitStatus[] = ["DELIVERED", "FAILED", "REFUNDED"];
const OPEN: OrderStatus[] = ["RECEIVED", "FULFILLING"];
const BATCH = 100;

type OutcomeLine = { externalLineId: string; quantity: number; units: { status: UnitStatus; deliveredAt: Date | null }[] };
export type OrderOutcome = { status: "COMPLETED" | "PARTIALLY_FAILED" | "CANCELLED"; fulfilledLineIds: string[]; failedLines: FailedLine[] };

/**
 * The status an order takes once every unit is DELIVERED, FAILED or REFUNDED; null while a unit is still open (or with no
 * lines). CANCELLED only when every line was refunded before any delivery (all its units REFUNDED, none ever delivered).
 * Otherwise: failed lines go to the marketplace to be cancelled with their failed quantity (the line's FAILED units, or its
 * whole quantity when it has no units: an unmapped SKU bought nothing); fulfilled lines are the lines with a unit that was
 * ever delivered (`deliveredAt` set: DELIVERED, or REFUNDED after delivery), so a partly failed line is in both lists; a
 * line refunded before any delivery is in neither. Either list may be empty.
 */
export function orderOutcome(lines: OutcomeLine[]): OrderOutcome | null {
  const units = lines.flatMap((l) => l.units);
  if (lines.length === 0 || !units.every((u) => DONE.includes(u.status))) return null;
  const everDelivered = (u: OutcomeLine["units"][number]) => u.deliveredAt !== null;
  const refundedUndelivered = (l: OutcomeLine) => l.units.length > 0 && l.units.every((u) => u.status === "REFUNDED" && !everDelivered(u));
  if (lines.every(refundedUndelivered)) return { status: "CANCELLED", fulfilledLineIds: [], failedLines: [] };

  const failedQuantity = (l: OutcomeLine) => (l.units.length === 0 ? l.quantity : l.units.filter((u) => u.status === "FAILED").length);
  const failedLines = lines.map((l) => ({ externalLineId: l.externalLineId, quantity: failedQuantity(l) })).filter((l) => l.quantity > 0);
  const fulfilledLineIds = lines.filter((l) => l.units.some(everDelivered)).map((l) => l.externalLineId);
  return { status: failedLines.length > 0 ? "PARTIALLY_FAILED" : "COMPLETED", fulfilledLineIds, failedLines };
}

@Injectable()
export class DeliveryService {
  private readonly log = new Logger(DeliveryService.name);

  constructor(
    private readonly db: PrismaService,
    @Inject(BUYER_NOTIFIER) private readonly notifier: BuyerNotifier,
    @Inject(CHANNEL_GATEWAYS) private readonly gateways: Partial<Record<Channel, ChannelGateway>>,
    @Inject(CLOCK) private readonly clock: () => Date,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Claims an ISSUED unit that is not on refund hold (ISSUED → DELIVERED), then notifies the buyer outside any transaction,
   * so concurrent callers send once. A failed send reverts the unit to ISSUED and rethrows: the event inbox's retry or
   * `deliverPending` delivers it later. After a delivery, completes the order if this was its last open unit.
   */
  async deliverUnit(unitId: string): Promise<"DELIVERED" | "SKIPPED"> {
    const { count } = await this.db.esimUnit.updateMany({
      where: { id: unitId, status: "ISSUED", refundHold: false },
      data: { status: "DELIVERED", deliveredAt: this.clock() },
    });
    if (count !== 1) return "SKIPPED";

    const { iccid, orderItem } = await this.db.esimUnit.findUniqueOrThrow({
      where: { id: unitId },
      select: { iccid: true, orderItem: { select: { order: { select: { id: true, channel: true, accessToken: true, buyerEmail: true, buyerRef: true } } } } },
    });
    const order = orderItem.order;
    try {
      await this.notifier.sendEsim({
        orderId: order.id,
        unitId,
        channel: order.channel,
        buyer: { email: order.buyerEmail ?? undefined, ref: order.buyerRef ?? undefined },
        iccid: iccid!,
        orderLink: `${this.config.publicBaseUrl}/?order=${order.accessToken}`,
      });
    } catch (e) {
      await this.db.esimUnit.updateMany({ where: { id: unitId, status: "DELIVERED" }, data: { status: "ISSUED", deliveredAt: null } });
      this.log.warn(`notifying the buyer of unit ${unitId} failed; left ISSUED for retry`);
      throw e;
    }
    await this.completeOrderIfDone(order.id);
    return "DELIVERED";
  }

  /**
   * Delivery sweep: ISSUED units not on refund hold, e.g. one issued by reconciliation whose notification failed, or one whose
   * success event ran out of inbox tries. Returns how many got delivered.
   */
  async deliverPending(): Promise<number> {
    const due = await this.db.esimUnit.findMany({ where: { status: "ISSUED", refundHold: false }, orderBy: { issuedAt: "asc" }, take: BATCH, select: { id: true } });
    let delivered = 0;
    for (const { id } of due) {
      try {
        if ((await this.deliverUnit(id)) === "DELIVERED") delivered++;
      } catch {
        // the error may come from the notifier, whose input carries the order token: log the unit only
        this.log.warn(`delivery sweep: unit ${id} not delivered; the next sweep retries it`);
      }
    }
    return delivered;
  }

  /**
   * Once every unit of the order is DELIVERED, FAILED or REFUNDED: RECEIVED|FULFILLING → COMPLETED, PARTIALLY_FAILED or
   * CANCELLED (see `orderOutcome`) in one conditional update, so exactly one caller wins, and only that caller tells the
   * marketplace (never for CANCELLED): first it cancels what is still outstanding of the failed lines and records that, then
   * it ships the fulfilled lines. If either call fails, the order goes back to its previous status and `completePending`
   * retries it; a recorded cancel is not sent again.
   */
  async completeOrderIfDone(orderId: string): Promise<void> {
    await this.complete(orderId);
  }

  /**
   * Completion sweep: RECEIVED|FULFILLING orders whose units are all DELIVERED, FAILED or REFUNDED (an order handed back
   * after a failed cancel or ship, or one with only unmapped lines). Returns how many got completed.
   */
  async completePending(): Promise<number> {
    const due = await this.db.order.findMany({
      where: { status: { in: OPEN }, items: { some: {}, none: { units: { some: { status: { notIn: DONE } } } } } },
      orderBy: { paidAt: "asc" },
      take: BATCH,
      select: { id: true },
    });
    let completed = 0;
    for (const { id } of due) {
      try {
        if (await this.complete(id)) completed++;
      } catch (e) {
        this.log.warn(`completion sweep: order ${id} failed; the next sweep retries it: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return completed;
  }

  /** True when this call completed the order (and told the marketplace, unless it was cancelled). */
  private async complete(orderId: string): Promise<boolean> {
    const order = await this.db.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, channel: true, externalOrderId: true, items: { select: { externalLineId: true, quantity: true, units: { select: { status: true, deliveredAt: true } } } } },
    });
    const prior = order.status;
    const outcome = OPEN.includes(prior) ? orderOutcome(order.items) : null;
    if (!outcome) return false;
    const { status, fulfilledLineIds, failedLines } = outcome;
    const { count } = await this.db.order.updateMany({ where: { id: orderId, status: prior }, data: { status } });
    if (count !== 1) return false;
    if (status === "CANCELLED" || order.channel === "WEBSITE") return true;

    const gateway = this.gateways[order.channel];
    if (!gateway) {
      this.log.warn(`no ${order.channel} gateway bound; order ${order.externalOrderId} not marked fulfilled on the marketplace`);
      return true;
    }
    try {
      await this.cancelOutstanding(gateway, orderId, order.externalOrderId, failedLines);
      if (fulfilledLineIds.length > 0) await gateway.ship({ externalOrderId: order.externalOrderId, fulfilledLineIds });
      return true;
    } catch (e) {
      // hand the claim back, so the completion sweep can win it again and retry what is left
      await this.db.order.updateMany({ where: { id: orderId, status }, data: { status: prior } });
      this.log.error(`ALERT ${order.channel} cancel/ship failed for order ${order.externalOrderId}; left ${prior} for the completion sweep: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * Cancels on the marketplace what is still outstanding of each failed line (its failed quantity minus the line's
   * `cancelledQuantity`), then records it in one transaction, each line only if its `cancelledQuantity` is still the value
   * read. Read after the status claim, so a completion that wins the claim after another one handed it back sees what that
   * one recorded. A cancel that succeeded but was never recorded (crash, lost response) is sent again by the next attempt.
   */
  private async cancelOutstanding(gateway: ChannelGateway, orderId: string, externalOrderId: string, failedLines: FailedLine[]): Promise<void> {
    if (failedLines.length === 0) return;
    const items = await this.db.orderItem.findMany({ where: { orderId }, select: { id: true, externalLineId: true, cancelledQuantity: true } });
    const byLine = new Map(items.map((i) => [i.externalLineId, i]));
    const todo = failedLines.flatMap((f) => {
      const item = byLine.get(f.externalLineId)!;
      const quantity = f.quantity - item.cancelledQuantity;
      return quantity > 0 ? [{ item, quantity }] : [];
    });
    if (todo.length === 0) return;

    await gateway.cancelLines({ externalOrderId, lines: todo.map(({ item, quantity }) => ({ externalLineId: item.externalLineId, quantity })) });
    const recorded = await this.db.$transaction(
      todo.map(({ item, quantity }) =>
        this.db.orderItem.updateMany({ where: { id: item.id, cancelledQuantity: item.cancelledQuantity }, data: { cancelledQuantity: item.cancelledQuantity + quantity } }),
      ),
    );
    // cannot happen while the status claim is held; never count a cancel twice, and keep what the other lines recorded
    recorded.forEach(({ count }, n) => {
      if (count !== 1) this.log.error(`ALERT ${gateway.channel} line ${todo[n]!.item.externalLineId} of order ${externalOrderId} changed while being cancelled; its cancel was not recorded`);
    });
  }
}
