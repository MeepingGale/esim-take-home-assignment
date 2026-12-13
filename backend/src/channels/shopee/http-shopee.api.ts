import { ShopeeApiError, type ShopeeApi, type ShopeeEscrowDetail, type ShopeeOrderDetail, type ShopeeReturnDetail } from "./api.js";
import { shopeeSign, type ShopeeSignConfig } from "./sign.js";

export type HttpShopeeConfig = ShopeeSignConfig & { accessToken: string; baseUrl: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Shopee ids are int64 on the wire; they stay strings in our model. */
const wireId = (id: string): number | string => (/^\d{1,15}$/.test(id) ? Number(id) : id);
const ORDER_DETAIL_BATCH = 50;

/** Shopee Open Platform v2 over HTTP: every shop API call is signed per `shopeeSign`; `error` in the body (or a non-2xx) throws ShopeeApiError. */
export class HttpShopeeApi implements ShopeeApi {
  constructor(
    private readonly cfg: HttpShopeeConfig,
    private readonly opts: { now?: () => number } = {},
  ) {}

  private async call(method: "GET" | "POST", path: string, query: Record<string, string | number | undefined> = {}, body?: unknown): Promise<Record<string, unknown>> {
    const ts = Math.floor((this.opts.now?.() ?? Date.now()) / 1000);
    const params = new URLSearchParams({
      partner_id: this.cfg.partnerId,
      timestamp: String(ts),
      access_token: this.cfg.accessToken,
      shop_id: this.cfg.shopId,
      sign: shopeeSign(path, ts, this.cfg, this.cfg.accessToken),
    });
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== "") params.set(k, String(v));
    const res = await fetch(`${this.cfg.baseUrl}${path}?${params}`, {
      method,
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new ShopeeApiError("", `non-JSON response from ${path}`, res.status);
    }
    const err = isRecord(json) && typeof json.error === "string" ? json.error : "";
    if (!res.ok || err) throw new ShopeeApiError(err, isRecord(json) && typeof json.message === "string" ? json.message : "", res.status);
    if (!isRecord(json)) throw new ShopeeApiError("", `unexpected response from ${path}`, res.status);
    return isRecord(json.response) ? json.response : {};
  }

  async getOrderDetail(orderSns: string[]): Promise<ShopeeOrderDetail[]> {
    const out: ShopeeOrderDetail[] = [];
    for (let i = 0; i < orderSns.length; i += ORDER_DETAIL_BATCH) {
      const r = await this.call("GET", "/api/v2/order/get_order_detail", {
        order_sn_list: orderSns.slice(i, i + ORDER_DETAIL_BATCH).join(","),
        response_optional_fields: "item_list,pay_time",
      });
      if (!Array.isArray(r.order_list)) throw new ShopeeApiError("", "get_order_detail: no order_list");
      out.push(...(r.order_list as ShopeeOrderDetail[]));
    }
    return out;
  }

  async getOrderList(q: { from: Date; to: Date; cursor?: string }): Promise<{ orderSns: string[]; nextCursor?: string }> {
    const r = await this.call("GET", "/api/v2/order/get_order_list", {
      time_range_field: "update_time",
      time_from: Math.floor(q.from.getTime() / 1000),
      time_to: Math.floor(q.to.getTime() / 1000),
      page_size: 100,
      cursor: q.cursor,
    });
    const list = Array.isArray(r.order_list) ? (r.order_list as { order_sn: string }[]) : [];
    return { orderSns: list.map((o) => o.order_sn), nextCursor: r.more === true && typeof r.next_cursor === "string" && r.next_cursor ? r.next_cursor : undefined };
  }

  async getReturnDetail(returnSn: string): Promise<ShopeeReturnDetail> {
    return (await this.call("GET", "/api/v2/returns/get_return_detail", { return_sn: returnSn })) as unknown as ShopeeReturnDetail;
  }

  async getEscrowDetail(orderSn: string): Promise<ShopeeEscrowDetail> {
    const r = await this.call("GET", "/api/v2/payment/get_escrow_detail", { order_sn: orderSn });
    if (!isRecord(r.order_income)) throw new ShopeeApiError("", "get_escrow_detail: no order_income");
    return { order_sn: orderSn, order_income: r.order_income };
  }

  async updatePrice(itemId: string, prices: { modelId: string; price: string }[]): Promise<{ success: string[]; failure: { modelId: string; reason: string }[] }> {
    const r = await this.call("POST", "/api/v2/product/update_price", {}, {
      item_id: wireId(itemId),
      price_list: prices.map((p) => ({ model_id: wireId(p.modelId), original_price: Number(p.price) })),
    });
    const ok = Array.isArray(r.success_list) ? (r.success_list as { model_id: number | string }[]) : [];
    const bad = Array.isArray(r.failure_list) ? (r.failure_list as { model_id: number | string; failed_message?: string; failed_reason?: string }[]) : [];
    return {
      success: ok.map((s) => String(s.model_id)),
      failure: bad.map((f) => ({ modelId: String(f.model_id), reason: f.failed_message ?? f.failed_reason ?? "update_price failed" })),
    };
  }

  /** `get_shipping_parameter` decides the method: dropoff when offered, else the first pickup slot, else a bare call. */
  async shipOrder(orderSn: string): Promise<void> {
    const p = await this.call("GET", "/api/v2/logistics/get_shipping_parameter", { order_sn: orderSn });
    const needed = isRecord(p.info_needed) ? p.info_needed : {};
    const body: Record<string, unknown> = { order_sn: orderSn };
    if (Array.isArray(needed.dropoff)) body.dropoff = {};
    else if (Array.isArray(needed.pickup)) {
      const first = isRecord(p.pickup) ? p.pickup : {};
      const address = Array.isArray(first.address_list) ? first.address_list[0] : undefined;
      const slot = isRecord(address) && Array.isArray(address.time_slot_list) ? address.time_slot_list[0] : undefined;
      body.pickup = { address_id: isRecord(address) ? address.address_id : undefined, pickup_time_id: isRecord(slot) ? slot.pickup_time_id : undefined };
    }
    await this.call("POST", "/api/v2/logistics/ship_order", {}, body);
  }

  async cancelOrderLines(orderSn: string, lines: { itemId: string; modelId: string; quantity: number }[]): Promise<void> {
    await this.call("POST", "/api/v2/order/cancel_order", {}, {
      order_sn: orderSn,
      cancel_reason: "OUT_OF_STOCK",
      partial_cancel_item_list: lines.map((l) => ({ item_id: wireId(l.itemId), model_id: wireId(l.modelId), model_quantity: l.quantity })),
    });
  }

  async handleBuyerCancellation(orderSn: string, accept: boolean): Promise<void> {
    await this.call("POST", "/api/v2/order/handle_buyer_cancellation", {}, { order_sn: orderSn, operation: accept ? "ACCEPT" : "REJECT" });
  }
}
