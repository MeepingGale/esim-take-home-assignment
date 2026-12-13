import { ShopeeApiError, type ShopeeApi, type ShopeeEscrowDetail, type ShopeeOrderDetail, type ShopeeReturnDetail } from "../../src/channels/shopee/api.js";

/** In-memory ShopeeApi: seed `orders`/`returns`/`escrows`, read the recorded calls. Unknown ids answer like Shopee's empty list. */
export class FakeShopeeApi implements ShopeeApi {
  orders = new Map<string, ShopeeOrderDetail>();
  returns = new Map<string, ShopeeReturnDetail>();
  escrows = new Map<string, ShopeeEscrowDetail>();
  pageSize = 100;
  detailCalls: string[][] = [];
  listCalls: { from: Date; to: Date; cursor?: string }[] = [];
  priceCalls: { itemId: string; prices: { modelId: string; price: string }[] }[] = [];
  priceFailures = new Map<string, string>();
  shipped: string[] = [];
  cancelledLines: { orderSn: string; lines: { itemId: string; modelId: string; quantity: number }[] }[] = [];
  cancellations: { orderSn: string; accept: boolean }[] = [];
  shipError?: ShopeeApiError;

  set(d: ShopeeOrderDetail) {
    this.orders.set(d.order_sn, structuredClone(d));
  }

  async getOrderDetail(sns: string[]) {
    this.detailCalls.push(sns);
    return sns.flatMap((sn) => (this.orders.has(sn) ? [structuredClone(this.orders.get(sn)!)] : []));
  }

  async getOrderList(q: { from: Date; to: Date; cursor?: string }) {
    this.listCalls.push(q);
    const all = [...this.orders.values()].filter((o) => (o.update_time ?? 0) * 1000 >= q.from.getTime() && (o.update_time ?? 0) * 1000 <= q.to.getTime()).map((o) => o.order_sn);
    const start = q.cursor ? Number(q.cursor) : 0;
    const page = all.slice(start, start + this.pageSize);
    return { orderSns: page, nextCursor: start + this.pageSize < all.length ? String(start + this.pageSize) : undefined };
  }

  async getReturnDetail(sn: string) {
    const r = this.returns.get(sn);
    if (!r) throw new ShopeeApiError("error_not_found", `no return ${sn}`);
    return structuredClone(r);
  }

  async getEscrowDetail(sn: string) {
    const e = this.escrows.get(sn);
    if (!e) throw new ShopeeApiError("error_not_found", `no escrow ${sn}`);
    return structuredClone(e);
  }

  async updatePrice(itemId: string, prices: { modelId: string; price: string }[]) {
    this.priceCalls.push({ itemId, prices });
    const failure = prices.filter((p) => this.priceFailures.has(p.modelId)).map((p) => ({ modelId: p.modelId, reason: this.priceFailures.get(p.modelId)! }));
    return { success: prices.filter((p) => !this.priceFailures.has(p.modelId)).map((p) => p.modelId), failure };
  }

  async shipOrder(sn: string) {
    if (this.shipError) throw this.shipError;
    this.shipped.push(sn);
  }

  async cancelOrderLines(orderSn: string, lines: { itemId: string; modelId: string; quantity: number }[]) {
    this.cancelledLines.push({ orderSn, lines });
  }

  async handleBuyerCancellation(orderSn: string, accept: boolean) {
    this.cancellations.push({ orderSn, accept });
  }
}
