import { LazadaApiError, type LazadaApi, type LazadaFinanceRow, type LazadaOrder, type LazadaOrderItem, type LazadaReverseDetail } from "../channels/lazada/api.js";
import { lazadaTime } from "../channels/lazada/map.js";
import type { MockMarketplaceStore } from "./mock-marketplace.store.js";

const PAGE = 100;

/** "2026-12-12 10:00:00 +0000": the format Lazada sends (UTC here). */
export const lazadaStamp = (d: Date): string => `${d.toISOString().slice(0, 19).replace("T", " ")} +0000`;

/** LazadaApi over the in-memory store (MARKETPLACE_MODE=mock). */
export class MockLazadaApi implements LazadaApi {
  constructor(private readonly store: MockMarketplaceStore) {}

  async getOrder(orderId: string): Promise<LazadaOrder> {
    const o = this.store.lazadaOrders.get(orderId);
    if (!o) throw new LazadaApiError("ORDER_NOT_FOUND", `no order ${orderId}`);
    return structuredClone(o);
  }

  async getOrderItems(orderId: string): Promise<LazadaOrderItem[]> {
    return structuredClone(this.store.lazadaItems.get(orderId) ?? []);
  }

  async getOrders(q: { updateAfter: Date; offset: number }): Promise<LazadaOrder[]> {
    const all = [...this.store.lazadaOrders.values()]
      .filter((o) => lazadaTime(o.updated_at).getTime() >= q.updateAfter.getTime())
      .sort((a, b) => lazadaTime(a.updated_at).getTime() - lazadaTime(b.updated_at).getTime());
    return structuredClone(all.slice(q.offset, q.offset + PAGE));
  }

  async getReverseDetail(reverseOrderId: string): Promise<LazadaReverseDetail> {
    const r = this.store.lazadaReverses.get(reverseOrderId);
    if (!r) throw new LazadaApiError("REVERSE_NOT_FOUND", `no reverse order ${reverseOrderId}`);
    return structuredClone(r);
  }

  async getFinanceTransactions(q: { from: Date; to: Date; offset: number }): Promise<LazadaFinanceRow[]> {
    return structuredClone(this.store.lazadaFinance.slice(q.offset, q.offset + PAGE));
  }

  async updatePrices(skus: { skuId: string | null; sellerSku: string; price: string }[]) {
    for (const s of skus) this.store.lazadaPrices.set(s.sellerSku, s.price);
    return { failed: [] };
  }

  private setStatus(orderId: string, ids: string[], status: string) {
    for (const i of this.store.lazadaItems.get(orderId) ?? []) if (ids.includes(String(i.order_item_id))) i.status = status;
    const order = this.store.lazadaOrders.get(orderId);
    if (order) order.updated_at = lazadaStamp(new Date());
  }

  async deliverDigital(orderId: string, orderItemIds: string[]): Promise<void> {
    this.setStatus(orderId, orderItemIds, "delivered");
  }

  async cancelItems(orderId: string, orderItemIds: string[]): Promise<void> {
    this.setStatus(orderId, orderItemIds, "canceled");
  }

  async decideCancel(reverseOrderId: string, accept: boolean): Promise<void> {
    const r = this.store.lazadaReverses.get(reverseOrderId);
    if (!r) throw new LazadaApiError("REVERSE_NOT_FOUND", `no reverse order ${reverseOrderId}`);
    r.reverse_status = accept ? "REFUND_SUCCESS" : "REQUEST_REJECT";
    for (const l of r.reverse_order_lines) l.reverse_status = r.reverse_status;
    // the items no longer wait for a decision; accepted ones are cancelled
    const lineIds = new Set(r.reverse_order_lines.map((l) => String(l.trade_order_line_id)));
    for (const i of this.store.lazadaItems.get(String(r.trade_order_id)) ?? []) {
      if (!lineIds.has(String(i.order_item_id))) continue;
      i.need_cancel_confirm = false;
      i.is_cancel_pending = false;
      if (accept) i.status = "canceled";
    }
  }
}
