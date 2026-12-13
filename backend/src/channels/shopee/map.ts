import { dec, round2, type Decimal } from "../../common/money.js";
import { Prisma } from "../../generated/prisma/client.js";
import type { NormalizedOrder } from "../../orders/types.js";
import type { SettlementLineInput } from "../../orders/settlement.js";
import type { NormalizedRefund } from "../../refunds/types.js";
import type { ShopeeEscrowDetail, ShopeeOrderDetail, ShopeeReturnDetail } from "./api.js";

const money = (v: number | string): Decimal => dec(String(v));

/** One Shopee order line is one model with `model_quantity_purchased` units; its id is `${order_item_id}:${model_id}`. */
export const shopeeLineId = (orderItemId: number | string, modelId: number | string) => `${orderItemId}:${modelId}`;

/** Null unless the order is READY_TO_SHIP with a pay_time (the only state in which we fulfil). */
export function mapShopeeOrder(d: ShopeeOrderDetail): NormalizedOrder | null {
  if (d.order_status !== "READY_TO_SHIP" || !d.pay_time) return null;
  const items = (d.item_list ?? []).map((i) => {
    const discounted = money(i.model_discounted_price);
    // bundle deals report 0 as the discounted price: fall back to the listed price
    const unitPriceMyr = discounted.isZero() && i.model_original_price !== undefined ? money(i.model_original_price) : discounted;
    return { externalLineId: shopeeLineId(i.order_item_id, i.model_id), productCode: i.model_sku, quantity: i.model_quantity_purchased, unitPriceMyr };
  });
  const total = d.total_amount !== undefined ? money(d.total_amount) : items.reduce((s, i) => s.plus(i.unitPriceMyr.times(i.quantity)), dec(0));
  return {
    channel: "SHOPEE",
    externalOrderId: d.order_sn,
    buyer: { name: d.buyer_username, ref: d.buyer_user_id === undefined ? undefined : String(d.buyer_user_id) },
    paidAt: new Date(d.pay_time * 1000),
    totalPaidMyr: total,
    items,
    raw: d,
  };
}

/**
 * `total` (≥ 0) split in proportion to `weights` (equal shares if they are all 0): each share is rounded down to the cent and
 * the last takes the remainder, so no share is negative and they add up to the total exactly.
 */
function splitByWeight(total: Decimal, weights: Decimal[]): Decimal[] {
  const t = round2(total);
  const sumW = weights.reduce((s, w) => s.plus(w), dec(0));
  const ws = sumW.isZero() ? weights.map(() => dec(1)) : weights;
  const all = sumW.isZero() ? dec(weights.length) : sumW;
  let given = dec(0);
  return ws.map((w, i) => {
    if (i === ws.length - 1) return t.minus(given);
    const share = t.times(w).div(all).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
    given = given.plus(share);
    return share;
  });
}

/**
 * ACCEPTED, or CLOSED with a refund → COMPLETED; REQUESTED/PROCESSING/JUDGING/SELLER_DISPUTE → REQUESTED; CANCELLED, or
 * CLOSED without a refund → REJECTED. `lineIds` maps model_id → the order's externalLineId (return items carry no order_item_id).
 * An item's buyer amount is its `refund_amount`; items without one share what is left of the return's `refund_amount` in
 * proportion to item_price × amount (or amount, without item prices).
 */
export function mapShopeeReturn(d: ShopeeReturnDetail, lineIds: ReadonlyMap<string, string> = new Map()): NormalizedRefund {
  const total = money(d.refund_amount);
  const without = d.item.filter((i) => i.refund_amount === undefined);
  const left = total.minus(d.item.reduce((s, i) => (i.refund_amount === undefined ? s : s.plus(money(i.refund_amount))), dec(0)));
  const byPrice = without.every((i) => i.item_price !== undefined);
  const shares = splitByWeight(left.lt(0) ? dec(0) : left, without.map((i) => (byPrice ? money(i.item_price!).times(i.amount) : dec(i.amount))));
  const status: NormalizedRefund["status"] =
    d.status === "ACCEPTED" || (d.status === "CLOSED" && total.gt(0)) ? "COMPLETED" : d.status === "CANCELLED" || d.status === "CLOSED" ? "REJECTED" : "REQUESTED";
  return {
    channel: "SHOPEE",
    externalRefundId: d.return_sn,
    externalOrderId: d.order_sn,
    status,
    lines: d.item.map((i) => ({
      externalLineId: i.order_item_id !== undefined ? shopeeLineId(i.order_item_id, i.model_id) : lineIds.get(String(i.model_id)),
      productCode: i.item_sku,
      quantity: i.amount,
      buyerAmountMyr: i.refund_amount !== undefined ? money(i.refund_amount) : shares[without.indexOf(i)]!,
    })),
    raw: d,
  };
}

/** Escrow → one settlement line from `escrow_amount_after_adjustment`; final only once the order is COMPLETED. */
export function mapShopeeEscrow(e: ShopeeEscrowDetail, orderSn: string, orderStatus: string): SettlementLineInput {
  const amount = e.order_income.escrow_amount_after_adjustment ?? e.order_income.escrow_amount;
  if (amount === undefined) throw new Error(`escrow of order ${orderSn} has no amount`);
  return {
    channel: "SHOPEE",
    externalOrderId: orderSn,
    source: "SHOPEE_ESCROW",
    externalRef: `escrow:${orderSn}`,
    feeName: "escrow_amount_after_adjustment",
    amountMyr: money(amount),
    final: orderStatus === "COMPLETED",
    raw: e,
  };
}
