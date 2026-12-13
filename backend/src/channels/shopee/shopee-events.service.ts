import { Inject, Injectable, Logger } from "@nestjs/common";
import { dec } from "../../common/money.js";
import { CLOCK, SHOPEE_API } from "../../common/tokens.js";
import { OrdersService } from "../../orders/orders.service.js";
import { upsertSettlementLines } from "../../orders/settlement.js";
import { PrismaService } from "../../prisma/prisma.service.js";
import { RefundsService } from "../../refunds/refunds.service.js";
import { cancellationRefundId } from "../../refunds/types.js";
import { safeErrorText } from "../../issuance/provider-events.service.js";
import type { ShopeeApi, ShopeeOrderDetail } from "./api.js";
import { mapShopeeEscrow, mapShopeeOrder, mapShopeeReturn } from "./map.js";
import { ShopeeGateway } from "./shopee.gateway.js";

const MAX_TRIES = 10;
const BATCH = 100;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

@Injectable()
export class ShopeeEventsService {
  private readonly log = new Logger(ShopeeEventsService.name);

  constructor(
    private readonly db: PrismaService,
    @Inject(SHOPEE_API) private readonly api: ShopeeApi,
    private readonly orders: OrdersService,
    private readonly refunds: RefundsService,
    private readonly gateway: ShopeeGateway,
    @Inject(CLOCK) private readonly clock: () => Date,
  ) {}

  async process(eventId: string): Promise<void> {
    await this.processOne(eventId);
  }

  /** Processes stored, validly signed Shopee pushes not yet processed (at most 10 tries each). Returns how many got processed. */
  async processPending(): Promise<number> {
    const due = await this.db.inboundEvent.findMany({
      where: { source: "SHOPEE", signatureValid: true, processedAt: null, attempts: { lt: MAX_TRIES } },
      orderBy: { receivedAt: "asc" },
      take: BATCH,
      select: { id: true },
    });
    let processed = 0;
    for (const { id } of due) if (await this.processOne(id)) processed++;
    return processed;
  }

  /**
   * One order as the API reports it, from a push or a poll (both end here; ingest is idempotent, so they never double up):
   * READY_TO_SHIP with pay_time → ingest; IN_CANCEL → D9; CANCELLED → the cancellation Shopee carried out is recorded;
   * COMPLETED → escrow. Anything else (UNPAID, SHIPPED, …) is ignored.
   */
  async handleOrderDetail(d: ShopeeOrderDetail): Promise<void> {
    switch (d.order_status) {
      case "READY_TO_SHIP": {
        const order = mapShopeeOrder(d);
        if (order) await this.orders.ingestOrder(order);
        return;
      }
      case "IN_CANCEL":
        return this.onBuyerCancellation(d.order_sn);
      case "CANCELLED":
        // Shopee already refunded the buyer (a cancellation we accepted, or e.g. its own cancel after the ship-by date):
        // every unit not yet refunded is refunded and held, so no eSIM of it is delivered or shown again
        return this.refunds.recordPlatformCancellation("SHOPEE", d.order_sn, cancellationRefundId(d.order_sn));
      case "COMPLETED": {
        const escrow = await this.api.getEscrowDetail(d.order_sn);
        await upsertSettlementLines(this.db, [mapShopeeEscrow(escrow, d.order_sn, d.order_status)]);
        return;
      }
      default:
        return;
    }
  }

  /** D9 (see RefundsService.cancelOrderIfUndelivered): accept only after the refund of every remaining unit committed, else reject. */
  private async onBuyerCancellation(orderSn: string): Promise<void> {
    const accept = await this.refunds.cancelOrderIfUndelivered("SHOPEE", orderSn, cancellationRefundId(orderSn));
    await this.gateway.answerCancellation({ externalOrderId: orderSn }, accept);
  }

  private async onReturn(returnSn: string): Promise<void> {
    const detail = await this.api.getReturnDetail(returnSn);
    const order = await this.db.order.findUnique({
      where: { channel_externalOrderId: { channel: "SHOPEE", externalOrderId: detail.order_sn } },
      select: { items: { select: { externalLineId: true } } },
    });
    // return items carry model_id but no order_item_id: resolve the order line from `${order_item_id}:${model_id}`
    const lineIds = new Map((order?.items ?? []).map((i) => [i.externalLineId.split(":")[1] ?? "", i.externalLineId]));
    await this.refunds.requestRefund(mapShopeeReturn(detail, lineIds));
  }

  /** Null when handled; otherwise why the event stays unprocessed. */
  private async handle(payload: unknown): Promise<string | null> {
    const body = isRecord(payload) ? payload : {};
    const data = isRecord(body.data) ? body.data : {};
    switch (body.code) {
      case 3: {
        const sn = data.ordersn ?? data.order_sn; // the push says `ordersn`, the API `order_sn`
        if (typeof sn !== "string" || !sn) return "MALFORMED_EVENT";
        const detail = (await this.api.getOrderDetail([sn])).find((d) => d.order_sn === sn);
        if (!detail) return "ORDER_NOT_FOUND_ON_SHOPEE";
        await this.handleOrderDetail(detail);
        return null;
      }
      case 29: {
        const sn = data.return_sn;
        if (typeof sn !== "string" || !sn) return "MALFORMED_EVENT";
        await this.onReturn(sn);
        return null;
      }
      default:
        this.log.warn(`ignoring Shopee push code ${String(body.code)}`);
        return null;
    }
  }

  /** True when the event got processed now. Never throws: a failure is kept in lastError and the next sweep retries the event. */
  private async processOne(eventId: string): Promise<boolean> {
    try {
      const ev = await this.db.inboundEvent.findUnique({ where: { id: eventId } });
      if (!ev || ev.source !== "SHOPEE" || !ev.signatureValid || ev.processedAt) return false;
      let lastError: string | null;
      try {
        lastError = await this.handle(ev.payload);
      } catch (e) {
        lastError = safeErrorText(e);
        this.log.warn(`Shopee event ${eventId} failed (try ${ev.attempts + 1}); will retry: ${lastError}`);
      }
      await this.db.inboundEvent.update({
        where: { id: eventId },
        data: { attempts: { increment: 1 }, lastError, ...(lastError === null ? { processedAt: this.clock() } : {}) },
      });
      return lastError === null;
    } catch (e) {
      this.log.error(`Shopee event ${eventId} could not be processed: ${safeErrorText(e)}`);
      return false;
    }
  }
}
