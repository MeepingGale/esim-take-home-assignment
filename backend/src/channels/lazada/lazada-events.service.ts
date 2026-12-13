import { Inject, Injectable, Logger } from "@nestjs/common";
import { CLOCK, LAZADA_API } from "../../common/tokens.js";
import { safeErrorText } from "../../issuance/provider-events.service.js";
import { OrdersService } from "../../orders/orders.service.js";
import { PrismaService } from "../../prisma/prisma.service.js";
import { RefundsService } from "../../refunds/refunds.service.js";
import { cancellationRefundId } from "../../refunds/types.js";
import type { LazadaApi, LazadaOrder } from "./api.js";
import { flag, lazadaReverseState, mapLazadaOrder, mapLazadaReverse } from "./map.js";
import { LazadaGateway } from "./lazada.gateway.js";

const MAX_TRIES = 10;
const BATCH = 100;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Ids arrive as numbers or strings; empty/absent → null. */
const idOf = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);
const unique = (xs: (string | null)[]): string[] => [...new Set(xs.filter((x): x is string => !!x && x !== "0"))];

@Injectable()
export class LazadaEventsService {
  private readonly log = new Logger(LazadaEventsService.name);

  constructor(
    private readonly db: PrismaService,
    @Inject(LAZADA_API) private readonly api: LazadaApi,
    private readonly orders: OrdersService,
    private readonly refunds: RefundsService,
    private readonly gateway: LazadaGateway,
    @Inject(CLOCK) private readonly clock: () => Date,
  ) {}

  async process(eventId: string): Promise<void> {
    await this.processOne(eventId);
  }

  /** Processes stored, validly signed Lazada pushes not yet processed (at most 10 tries each). Returns how many got processed. */
  async processPending(): Promise<number> {
    const due = await this.db.inboundEvent.findMany({
      where: { source: "LAZADA", signatureValid: true, processedAt: null, attempts: { lt: MAX_TRIES } },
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
   * open buyer cancellations (D9) → returns (type 0 "returned", or order status `returned`) → intake of the pending items.
   * An order that is only `unpaid` is ignored.
   */
  async handleOrder(order: LazadaOrder, hint: { returned?: boolean; lineId?: string | null } = {}): Promise<void> {
    const id = String(order.order_id);
    const statuses = order.statuses ?? [];
    if (statuses.length > 0 && statuses.every((s) => s === "unpaid")) return;
    const items = await this.api.getOrderItems(id);

    for (const reverseId of unique(items.filter((i) => flag(i.need_cancel_confirm)).map((i) => idOf(i.reverse_order_id)))) await this.onReverse(reverseId);

    if (hint.returned || statuses.includes("returned")) {
      const pushed = items.find((i) => String(i.order_item_id) === hint.lineId);
      const reverseIds = unique(pushed && idOf(pushed.reverse_order_id) ? [idOf(pushed.reverse_order_id)] : items.filter((i) => !flag(i.need_cancel_confirm)).map((i) => idOf(i.reverse_order_id)));
      if (reverseIds.length === 0) this.log.warn(`Lazada order ${id} is returned but no item carries a reverse_order_id yet`);
      for (const reverseId of reverseIds) await this.onReverse(reverseId);
    }

    const mapped = mapLazadaOrder(order, items);
    if (mapped) await this.orders.ingestOrder(mapped);
  }

  /**
   * A reverse order. An open CANCEL (buyer cancellation) follows D9 (see RefundsService.cancelOrderIfUndelivered): the seller's
   * answer is sent only after the refund of every remaining unit committed (accept) or when it cannot be (reject). A CANCEL
   * Lazada already refunded is recorded as done, delivered items included, with no answer. RETURN / ONLY_REFUND record a
   * refund of the units on its lines.
   */
  private async onReverse(reverseOrderId: string): Promise<void> {
    const detail = await this.api.getReverseDetail(reverseOrderId);
    if (detail.request_type !== "CANCEL") {
      await this.refunds.requestRefund(mapLazadaReverse(detail));
      return;
    }
    const state = lazadaReverseState(detail.reverse_status ?? detail.reverse_order_lines[0]?.reverse_status);
    if (state === "REJECTED") return;
    const orderId = String(detail.trade_order_id);
    const refundId = cancellationRefundId(String(detail.reverse_order_id));
    const lineIds = detail.reverse_order_lines.map((l) => String(l.trade_order_line_id));
    if (state === "COMPLETED") return this.refunds.recordPlatformCancellation("LAZADA", orderId, refundId, lineIds);
    const accept = await this.refunds.cancelOrderIfUndelivered("LAZADA", orderId, refundId, lineIds);
    await this.gateway.answerCancellation({ externalOrderId: orderId, cancellationId: String(detail.reverse_order_id) }, accept);
  }

  /** Null when handled; otherwise why the event stays unprocessed. */
  private async handle(payload: unknown): Promise<string | null> {
    const body = isRecord(payload) ? payload : {};
    const data = isRecord(body.data) ? body.data : {};
    switch (Number(body.message_type)) {
      case 0: {
        const orderId = idOf(data.trade_order_id);
        if (!orderId) return "MALFORMED_EVENT";
        await this.handleOrder(await this.api.getOrder(orderId), { returned: data.order_status === "returned", lineId: idOf(data.trade_order_line_id) });
        return null;
      }
      case 10: {
        const reverseId = idOf(data.reverse_order_id);
        if (!reverseId) return "MALFORMED_EVENT";
        await this.onReverse(reverseId);
        return null;
      }
      default:
        this.log.warn(`ignoring Lazada push message_type ${String(body.message_type)}`);
        return null;
    }
  }

  /** True when the event got processed now. Never throws: a failure is kept in lastError and the next sweep retries the event. */
  private async processOne(eventId: string): Promise<boolean> {
    try {
      const ev = await this.db.inboundEvent.findUnique({ where: { id: eventId } });
      if (!ev || ev.source !== "LAZADA" || !ev.signatureValid || ev.processedAt) return false;
      let lastError: string | null;
      try {
        lastError = await this.handle(ev.payload);
      } catch (e) {
        lastError = safeErrorText(e);
        this.log.warn(`Lazada event ${eventId} failed (try ${ev.attempts + 1}); will retry: ${lastError}`);
      }
      await this.db.inboundEvent.update({
        where: { id: eventId },
        data: { attempts: { increment: 1 }, lastError, ...(lastError === null ? { processedAt: this.clock() } : {}) },
      });
      return lastError === null;
    } catch (e) {
      this.log.error(`Lazada event ${eventId} could not be processed: ${safeErrorText(e)}`);
      return false;
    }
  }
}
