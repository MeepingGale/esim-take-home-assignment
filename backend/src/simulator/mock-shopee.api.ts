import { ShopeeApiError, type ShopeeApi, type ShopeeEscrowDetail, type ShopeeOrderDetail, type ShopeeReturnDetail } from "../channels/shopee/api.js";
import type { MockMarketplaceStore } from "./mock-marketplace.store.js";

const nowSec = () => Math.floor(Date.now() / 1000);
const PAGE = 100;

/** ShopeeApi over the in-memory store (MARKETPLACE_MODE=mock). Unknown orders answer like Shopee's empty list. */
export class MockShopeeApi implements ShopeeApi {
  constructor(private readonly store: MockMarketplaceStore) {}

  async getOrderDetail(orderSns: string[]): Promise<ShopeeOrderDetail[]> {
    return orderSns.flatMap((sn) => {
      const o = this.store.shopeeOrders.get(sn);
      return o ? [structuredClone(o)] : [];
    });
  }

  async getOrderList(q: { from: Date; to: Date; cursor?: string }) {
    const all = [...this.store.shopeeOrders.values()]
      .filter((o) => (o.update_time ?? 0) * 1000 >= q.from.getTime() && (o.update_time ?? 0) * 1000 <= q.to.getTime())
      .map((o) => o.order_sn);
    const start = q.cursor ? Number(q.cursor) : 0;
    return { orderSns: all.slice(start, start + PAGE), nextCursor: start + PAGE < all.length ? String(start + PAGE) : undefined };
  }

  async getReturnDetail(returnSn: string): Promise<ShopeeReturnDetail> {
    const r = this.store.shopeeReturns.get(returnSn);
    if (!r) throw new ShopeeApiError("error_not_found", `no return ${returnSn}`);
    return structuredClone(r);
  }

  async getEscrowDetail(orderSn: string): Promise<ShopeeEscrowDetail> {
    const e = this.store.shopeeEscrows.get(orderSn);
    if (!e) throw new ShopeeApiError("error_not_found", `no escrow ${orderSn}`);
    return structuredClone(e);
  }

  async updatePrice(itemId: string, prices: { modelId: string; price: string }[]) {
    for (const p of prices) this.store.shopeePrices.set(`${itemId}:${p.modelId}`, p.price);
    return { success: prices.map((p) => p.modelId), failure: [] };
  }

  private order(sn: string): ShopeeOrderDetail {
    const o = this.store.shopeeOrders.get(sn);
    if (!o) throw new ShopeeApiError("error_not_found", `no order ${sn}`);
    return o;
  }

  async shipOrder(orderSn: string): Promise<void> {
    const o = this.order(orderSn);
    if (o.order_status !== "READY_TO_SHIP") throw new ShopeeApiError("error_status", `order ${orderSn} is ${o.order_status}, cannot ship`);
    o.order_status = "SHIPPED";
    o.update_time = nowSec();
  }

  async cancelOrderLines(orderSn: string, lines: { itemId: string; modelId: string; quantity: number }[]): Promise<void> {
    const o = this.order(orderSn);
    const cancelled = this.store.shopeeCancelledLines.get(orderSn) ?? new Map<string, number>();
    // model_quantity read as "this many more" (the stricter reading, unverified on Shopee): a repeated call cancels more
    for (const l of lines) {
      for (const i of o.item_list ?? []) {
        const id = String(i.order_item_id);
        if (String(i.item_id) === l.itemId && String(i.model_id) === l.modelId) cancelled.set(id, Math.min(i.model_quantity_purchased, (cancelled.get(id) ?? 0) + l.quantity));
      }
    }
    this.store.shopeeCancelledLines.set(orderSn, cancelled);
    if ((o.item_list ?? []).every((i) => (cancelled.get(String(i.order_item_id)) ?? 0) >= i.model_quantity_purchased)) o.order_status = "CANCELLED";
    o.update_time = nowSec();
  }

  async handleBuyerCancellation(orderSn: string, accept: boolean): Promise<void> {
    const o = this.order(orderSn);
    o.order_status = accept ? "CANCELLED" : "READY_TO_SHIP";
    o.update_time = nowSec();
  }
}
