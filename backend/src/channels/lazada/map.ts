import { dec, round2, type Decimal } from "../../common/money.js";
import type { NormalizedOrder } from "../../orders/types.js";
import type { SettlementLineInput } from "../../orders/settlement.js";
import type { NormalizedRefund } from "../../refunds/types.js";
import type { LazadaFinanceRow, LazadaOrder, LazadaOrderItem, LazadaReverseDetail } from "./api.js";

const money = (v: number | string): Decimal => dec(String(v));
/** The API sends booleans as true/false, 1/0 or "true"/"1". */
export const flag = (v: unknown): boolean => v === true || v === 1 || v === "1" || (typeof v === "string" && v.toLowerCase() === "true");

/** Epoch seconds or milliseconds (number or digit string; below 1e11 means seconds), or a date string such as "2026-12-12 10:00:00 +0800". */
export function lazadaTime(v: string | number | undefined): Date {
  let d: Date;
  if (typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v.trim()))) {
    const n = Number(v);
    d = new Date(n < 1e11 ? n * 1000 : n);
  } else if (typeof v === "string") {
    d = new Date(v.trim().replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/, "$1T$2$3:$4"));
  } else d = new Date(NaN);
  if (Number.isNaN(d.getTime())) throw new Error(`unparseable Lazada time ${JSON.stringify(v)}`);
  return d;
}

/** Items we may fulfil: `pending`, with no buyer cancellation open or awaiting our answer. */
export const isIngestible = (i: LazadaOrderItem): boolean => i.status === "pending" && !flag(i.need_cancel_confirm) && !flag(i.is_cancel_pending);

/**
 * One order item is one purchased unit (quantity 3 arrives as 3 items), so every NormalizedOrder item has quantity 1 and
 * `externalLineId = order_item_id`, `productCode = sku`. Null when no item is ingestible yet.
 */
export function mapLazadaOrder(order: LazadaOrder, allItems: LazadaOrderItem[]): NormalizedOrder | null {
  const items = allItems.filter(isIngestible).map((i) => ({
    externalLineId: String(i.order_item_id),
    productCode: i.sku,
    quantity: 1,
    unitPriceMyr: money(i.paid_price ?? i.item_price),
  }));
  if (items.length === 0) return null;
  const name = [order.customer_first_name, order.customer_last_name].filter(Boolean).join(" ");
  return {
    channel: "LAZADA",
    externalOrderId: String(order.order_id),
    buyer: { name: name || undefined, ref: order.buyer_id === undefined ? undefined : String(order.buyer_id) },
    // Lazada has no pay time: an order only turns `pending` once paid, so its creation time stands in
    paidAt: lazadaTime(order.created_at ?? order.updated_at),
    totalPaidMyr: items.reduce((s, i) => s.plus(i.unitPriceMyr), dec(0)),
    items,
    raw: { order, items: allItems },
  };
}

const COMPLETED = new Set(["REFUND_SUCCESS", "REFUND_DONE", "CLOSED_REFUND"]);
const REJECTED = new Set(["REQUEST_REJECT", "REQUEST_CANCEL", "CANCEL_REJECTED", "SELLER_REJECT", "CANCELLED", "CLOSED"]);

/** Reverse status (buyer-facing refund): refunded → COMPLETED; rejected or withdrawn → REJECTED; anything else is still open. */
export function lazadaReverseState(status: string | undefined): NormalizedRefund["status"] {
  const s = (status ?? "").toUpperCase();
  return COMPLETED.has(s) ? "COMPLETED" : REJECTED.has(s) ? "REJECTED" : "REQUESTED";
}

/** Each reverse line is one unit; `refund_amount` is in CENTS. */
export function mapLazadaReverse(d: LazadaReverseDetail): NormalizedRefund {
  return {
    channel: "LAZADA",
    externalRefundId: String(d.reverse_order_id),
    externalOrderId: String(d.trade_order_id),
    status: lazadaReverseState(d.reverse_status ?? d.reverse_order_lines[0]?.reverse_status),
    lines: d.reverse_order_lines.map((l) => ({ externalLineId: String(l.trade_order_line_id), quantity: 1, buyerAmountMyr: round2(money(l.refund_amount).div(100)) })),
    raw: d,
  };
}

/** Finance rows are decimal strings (signed); one settlement line per `transaction_number`, final once `paid`. */
export function mapLazadaFinance(rows: LazadaFinanceRow[]): SettlementLineInput[] {
  return rows
    .filter((r) => r.order_no !== undefined && r.order_no !== "")
    .map((r) => ({
      channel: "LAZADA" as const,
      externalOrderId: String(r.order_no),
      source: "LAZADA_FINANCE" as const,
      externalRef: r.transaction_number,
      feeName: r.fee_name,
      amountMyr: money(r.amount),
      final: r.paid_status === "paid",
      raw: r,
    }));
}
