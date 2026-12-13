import { LazadaApiError, type LazadaApi, type LazadaFinanceRow, type LazadaOrder, type LazadaOrderItem, type LazadaReverseDetail } from "../../src/channels/lazada/api.js";
import { lazadaTime } from "../../src/channels/lazada/map.js";

/** In-memory LazadaApi: seed `orders`/`items`/`reverses`/`finance`, read the recorded calls. Mirrors /orders/get's offset ≤ 5000 rule. */
export class FakeLazadaApi implements LazadaApi {
  orders = new Map<string, LazadaOrder>();
  items = new Map<string, LazadaOrderItem[]>();
  reverses = new Map<string, LazadaReverseDetail>();
  finance: LazadaFinanceRow[] = [];
  pageSize = 100;
  orderCalls: { updateAfter: Date; offset: number }[] = [];
  financeCalls: { from: Date; to: Date; offset: number }[] = [];
  priceCalls: { skuId: string | null; sellerSku: string; price: string }[][] = [];
  priceFailures = new Map<string, string>();
  delivered: { orderId: string; ids: string[] }[] = [];
  cancelledItems: { orderId: string; ids: string[] }[] = [];
  decisions: { reverseOrderId: string; accept: boolean }[] = [];
  deliverError?: LazadaApiError;
  cancelError?: LazadaApiError;

  set(order: LazadaOrder, items: LazadaOrderItem[] = []) {
    this.orders.set(String(order.order_id), structuredClone(order));
    this.items.set(String(order.order_id), structuredClone(items));
  }

  async getOrder(id: string) {
    const o = this.orders.get(id);
    if (!o) throw new LazadaApiError("ORDER_NOT_FOUND", `no order ${id}`);
    return structuredClone(o);
  }

  async getOrderItems(id: string) {
    return structuredClone(this.items.get(id) ?? []);
  }

  async getOrders(q: { updateAfter: Date; offset: number }) {
    this.orderCalls.push(q);
    if (q.offset > 5000) throw new LazadaApiError("ILLEGAL_REQUEST", "offset must be ≤ 5000");
    const all = [...this.orders.values()]
      .filter((o) => lazadaTime(o.updated_at).getTime() >= q.updateAfter.getTime())
      .sort((a, b) => lazadaTime(a.updated_at).getTime() - lazadaTime(b.updated_at).getTime());
    return structuredClone(all.slice(q.offset, q.offset + this.pageSize));
  }

  async getReverseDetail(id: string) {
    const r = this.reverses.get(id);
    if (!r) throw new LazadaApiError("REVERSE_NOT_FOUND", `no reverse order ${id}`);
    return structuredClone(r);
  }

  async getFinanceTransactions(q: { from: Date; to: Date; offset: number }) {
    this.financeCalls.push(q);
    return structuredClone(this.finance.slice(q.offset, q.offset + this.pageSize));
  }

  async updatePrices(skus: { skuId: string | null; sellerSku: string; price: string }[]) {
    this.priceCalls.push(skus);
    return { failed: skus.filter((s) => this.priceFailures.has(s.sellerSku)).map((s) => ({ sellerSku: s.sellerSku, reason: this.priceFailures.get(s.sellerSku)! })) };
  }

  private setStatus(orderId: string, ids: string[], status: string) {
    for (const i of this.items.get(orderId) ?? []) if (ids.includes(String(i.order_item_id))) i.status = status;
  }

  async deliverDigital(orderId: string, ids: string[]) {
    if (this.deliverError) throw this.deliverError;
    this.delivered.push({ orderId, ids });
    this.setStatus(orderId, ids, "delivered");
  }

  async cancelItems(orderId: string, ids: string[]) {
    if (this.cancelError) throw this.cancelError;
    this.cancelledItems.push({ orderId, ids });
    this.setStatus(orderId, ids, "canceled");
  }

  async decideCancel(reverseOrderId: string, accept: boolean) {
    this.decisions.push({ reverseOrderId, accept });
  }
}
