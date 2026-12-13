import { LazadaApiError, type LazadaApi, type LazadaFinanceRow, type LazadaOrder, type LazadaOrderItem, type LazadaReverseDetail } from "./api.js";
import { lazadaSign } from "./sign.js";

export type HttpLazadaConfig = { appKey: string; appSecret: string; accessToken: string; baseUrl: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ORDERS_LIMIT = 100;
const FINANCE_LIMIT = 500;
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Every `item_err_code` other than empty/"0" in a response body (digital delivery reports errors per item). */
function itemErrors(v: unknown): { code: string; detail: string }[] {
  if (Array.isArray(v)) return v.flatMap(itemErrors);
  if (!isRecord(v)) return [];
  const code = v.item_err_code;
  const own = typeof code === "string" && code !== "" && code !== "0" ? [{ code, detail: String(v.item_err_msg ?? v.message ?? `order item ${String(v.order_item_id ?? "")}`) }] : [];
  return [...own, ...Object.values(v).flatMap(itemErrors)];
}

/**
 * Lazada Open Platform over HTTP. System params (app_key, timestamp, sign_method, access_token, sign) go in the query; API params
 * in the query for GET and in a form body for POST; the signature covers all of them (`lazadaSign`). A response `code` other than
 * "0" throws LazadaApiError. Endpoint parameter names for finance, reverse orders, digital delivery and item cancellation come from
 * a community copy of the docs and are unverified against the live API.
 */
export class HttpLazadaApi implements LazadaApi {
  constructor(
    private readonly cfg: HttpLazadaConfig,
    private readonly opts: { now?: () => number } = {},
  ) {}

  private async send(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const system: Record<string, string> = {
      app_key: this.cfg.appKey,
      timestamp: String(this.opts.now?.() ?? Date.now()),
      sign_method: "sha256",
      access_token: this.cfg.accessToken,
    };
    const all = { ...params, ...system };
    const query = new URLSearchParams(method === "GET" ? { ...all, sign: lazadaSign(path, all, this.cfg.appSecret) } : { ...system, sign: lazadaSign(path, all, this.cfg.appSecret) });
    const res = await fetch(`${this.cfg.baseUrl}${path}?${query}`, {
      method,
      headers: method === "POST" ? { "content-type": "application/x-www-form-urlencoded" } : undefined,
      body: method === "POST" ? new URLSearchParams(params).toString() : undefined,
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new LazadaApiError("", `non-JSON response from ${path}`, res.status);
    }
    if (!isRecord(json)) throw new LazadaApiError("", `unexpected response from ${path}`, res.status);
    const code = json.code === undefined || json.code === null ? "" : String(json.code);
    if (!res.ok || code !== "0") throw new LazadaApiError(code, typeof json.message === "string" ? json.message : "", res.status, json.detail);
    return json;
  }

  private async call(method: "GET" | "POST", path: string, params: Record<string, string> = {}): Promise<unknown> {
    return (await this.send(method, path, params)).data;
  }

  async getOrder(orderId: string): Promise<LazadaOrder> {
    const d = await this.call("GET", "/order/get", { order_id: orderId });
    if (!isRecord(d)) throw new LazadaApiError("", `order ${orderId} not found`);
    return d as unknown as LazadaOrder;
  }

  async getOrderItems(orderId: string): Promise<LazadaOrderItem[]> {
    const d = await this.call("GET", "/order/items/get", { order_id: orderId });
    if (!Array.isArray(d)) throw new LazadaApiError("", `order ${orderId}: no items`);
    return d as LazadaOrderItem[];
  }

  async getOrders(q: { updateAfter: Date; offset: number }): Promise<LazadaOrder[]> {
    const d = await this.call("GET", "/orders/get", {
      update_after: q.updateAfter.toISOString().replace(/\.\d{3}Z$/, "+00:00"),
      sort_by: "updated_at",
      sort_direction: "ASC",
      offset: String(q.offset),
      limit: String(ORDERS_LIMIT),
    });
    return isRecord(d) && Array.isArray(d.orders) ? (d.orders as LazadaOrder[]) : [];
  }

  /** The detail list answers `data` as the reverse order itself, or as `{ items: [reverse order] }`. */
  async getReverseDetail(reverseOrderId: string): Promise<LazadaReverseDetail> {
    const d = await this.call("GET", "/order/reverse/return/detail/list", { reverse_order_id: reverseOrderId });
    const detail = isRecord(d) && Array.isArray(d.items) ? d.items[0] : d;
    if (!isRecord(detail) || !Array.isArray(detail.reverse_order_lines)) throw new LazadaApiError("", `reverse order ${reverseOrderId} not found`);
    return detail as unknown as LazadaReverseDetail;
  }

  async getFinanceTransactions(q: { from: Date; to: Date; offset: number }): Promise<LazadaFinanceRow[]> {
    const d = await this.call("GET", "/finance/transaction/details/get", { start_time: day(q.from), end_time: day(q.to), offset: String(q.offset), limit: String(FINANCE_LIMIT) });
    return Array.isArray(d) ? (d as LazadaFinanceRow[]) : [];
  }

  /** XML payload keyed by SellerSku (+ SkuId when known); a `detail` list on an error response names the SKUs that failed, the rest went through. */
  async updatePrices(skus: { skuId: string | null; sellerSku: string; price: string }[]): Promise<{ failed: { sellerSku: string; reason: string }[] }> {
    const items = skus.map((s) => `<Sku>${s.skuId ? `<SkuId>${xml(s.skuId)}</SkuId>` : ""}<SellerSku>${xml(s.sellerSku)}</SellerSku><Price>${xml(s.price)}</Price></Sku>`).join("");
    const payload = `<Request><Product><Skus>${items}</Skus></Product></Request>`;
    try {
      await this.call("POST", "/product/price_quantity/update", { payload });
      return { failed: [] };
    } catch (e) {
      const detail = e instanceof LazadaApiError ? e.body : undefined;
      if (!Array.isArray(detail)) throw e;
      const failed = detail.filter(isRecord).map((f) => ({
        sellerSku: String(f.seller_sku ?? f.SellerSku ?? f.sellerSku ?? ""),
        reason: String(f.message ?? f.msg ?? (e as LazadaApiError).detail),
      }));
      if (failed.length === 0 || failed.some((f) => !skus.some((s) => s.sellerSku === f.sellerSku))) throw e;
      return { failed };
    }
  }

  async deliverDigital(orderId: string, orderItemIds: string[]): Promise<void> {
    const d = await this.call("POST", "/order/digital/delivered", { order_id: orderId, order_item_ids: `[${orderItemIds.join(",")}]` });
    const [err] = itemErrors(d);
    if (err) throw new LazadaApiError(err.code, err.detail);
  }

  /** Seller-side cancellation of items: validate (which names the reason options), then create. */
  async cancelItems(orderId: string, orderItemIds: string[]): Promise<void> {
    const list = `[${orderItemIds.join(",")}]`;
    const v = await this.call("POST", "/order/reverse/cancel/validate", { order_id: orderId, order_item_id_list: list });
    const options = isRecord(v) && Array.isArray(v.reason_options) ? v.reason_options : [];
    const first = options.find(isRecord);
    await this.call("POST", "/order/reverse/cancel/create", { order_id: orderId, order_item_id_list: list, ...(first?.reason_id !== undefined ? { reason_id: String(first.reason_id) } : {}) });
  }

  async decideCancel(reverseOrderId: string, accept: boolean): Promise<void> {
    await this.call("POST", "/order/reverse/cancel/seller/decide", { reverse_order_id: reverseOrderId, agree_cancel: String(accept) });
  }
}
