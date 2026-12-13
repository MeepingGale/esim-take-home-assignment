import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Logger } from "@nestjs/common";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { LazadaApiError, type LazadaOrder, type LazadaOrderItem } from "../../src/channels/lazada/api.js";
import { HttpLazadaApi } from "../../src/channels/lazada/http-lazada.api.js";
import { LazadaEventsService } from "../../src/channels/lazada/lazada-events.service.js";
import { LazadaPollService } from "../../src/channels/lazada/lazada-poll.service.js";
import { LazadaGateway } from "../../src/channels/lazada/lazada.gateway.js";
import { lazadaTime, mapLazadaFinance, mapLazadaOrder, mapLazadaReverse } from "../../src/channels/lazada/map.js";
import { lazadaSign, verifyLazadaPush } from "../../src/channels/lazada/sign.js";
import { APP_CONFIG, CHANNEL_GATEWAYS } from "../../src/common/tokens.js";
import type { AppConfig } from "../../src/config/app-config.js";
import { dec } from "../../src/common/money.js";
import { ProviderEventsService } from "../../src/issuance/provider-events.service.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import { upsertSettlementLines } from "../../src/orders/settlement.js";
import { createTestApp, TEST_LAZADA_KEY, TEST_LAZADA_SECRET, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { drain, mappedCodes } from "../support/factories.js";
import { FakeLazadaApi } from "../support/fake-lazada-api.js";
import { FakeProvider } from "../support/fake-provider.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/lazada/${name}.json`, import.meta.url), "utf8"));
const NOW = new Date("2026-12-12T00:00:00Z");

let seq = 0;
/** The fixture order with a unique order_id and its three items (ids 7001..7003) carrying `sku`. */
function orderFrom(sku: string, over: Partial<LazadaOrder> = {}): { order: LazadaOrder; items: LazadaOrderItem[] } {
  const id = `2612120${String(++seq).padStart(5, "0")}`;
  const items: LazadaOrderItem[] = fixture("order_items_qty3").data.map((i: LazadaOrderItem) => ({ ...i, order_id: id, sku }));
  return { order: { ...fixture("order").data, order_id: id, ...over }, items };
}
/** A push fixture pointed at `orderId`; `status`/`line` default to the fixture's. */
function pushBody(name: string, orderId: string, data: Record<string, unknown> = {}) {
  const b = fixture(name);
  b.data = { ...b.data, trade_order_id: orderId, ...data };
  return b;
}

describe("Lazada HTTP client and signatures", () => {
  const cfg = { appKey: "key-1", appSecret: "s3cret", accessToken: "tok-1", baseUrl: "https://lazada.test/rest" };
  const server = setupServer();
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterAll(() => server.close());
  afterEach(() => server.resetHandlers());

  it("R3.1 signs API calls with sorted params and path prefix, uppercase hex", async () => {
    const path = "/orders/get";
    const params = { timestamp: "1796000000000", app_key: "key-1", sign_method: "sha256", offset: "0", access_token: "tok-1", sign: "ignored" };
    const expected = createHmac("sha256", "s3cret").update(`${path}access_token` + "tok-1" + "app_key" + "key-1" + "offset0" + "sign_methodsha256" + "timestamp1796000000000").digest("hex").toUpperCase();
    expect(lazadaSign(path, params, "s3cret")).toBe(expected);
    expect(expected).toMatch(/^[0-9A-F]{64}$/);

    let seen: URL | undefined;
    server.use(
      http.get(`${cfg.baseUrl}${path}`, ({ request }) => {
        seen = new URL(request.url);
        return HttpResponse.json({ code: "0", data: { orders: [fixture("order").data], count: 1 } });
      }),
    );
    const orders = await new HttpLazadaApi(cfg, { now: () => 1796000000_000 }).getOrders({ updateAfter: new Date("2026-12-01T00:00:00Z"), offset: 100 });
    expect(orders).toHaveLength(1);
    const q = Object.fromEntries(seen!.searchParams);
    const { sign, ...rest } = q;
    expect(rest).toMatchObject({ app_key: "key-1", access_token: "tok-1", sign_method: "sha256", timestamp: "1796000000000", offset: "100", limit: "100" });
    expect(rest.update_after).toBe("2026-12-01T00:00:00+00:00");
    expect(sign).toBe(lazadaSign(path, rest, "s3cret"));
  });

  it("R3.1 verifies push Authorization case-insensitively over app_key + raw body", () => {
    const pc = { appKey: "key-1", appSecret: "s3cret" };
    const raw = Buffer.from('{"message_type":0,  "data":{"trade_order_id":"1"}}'); // irregular spacing
    const auth = createHmac("sha256", pc.appSecret).update(pc.appKey).update(raw).digest("hex");
    expect(verifyLazadaPush(raw, auth, pc)).toBe(true);
    expect(verifyLazadaPush(raw, auth.toUpperCase(), pc)).toBe(true);
    expect(verifyLazadaPush(Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), auth, pc)).toBe(false);
    expect(verifyLazadaPush(raw, "short", pc)).toBe(false);
    expect(verifyLazadaPush(raw, "", pc)).toBe(false);
  });

  it("R3.1 an unset app secret verifies nothing, not even an empty-key signature", () => {
    const raw = Buffer.from("{}");
    const forged = createHmac("sha256", "").update("").update(raw).digest("hex");
    expect(verifyLazadaPush(raw, forged, { appKey: "", appSecret: "" })).toBe(false);
  });

  it("R3.1 reads orders, items, reverse detail and finance rows from the data envelope; an error code throws LazadaApiError", async () => {
    server.use(
      http.get(`${cfg.baseUrl}/order/get`, () => HttpResponse.json(fixture("order"))),
      http.get(`${cfg.baseUrl}/order/items/get`, () => HttpResponse.json(fixture("order_items_qty3"))),
      http.get(`${cfg.baseUrl}/order/reverse/return/detail/list`, () => HttpResponse.json(fixture("reverse_detail_one_line"))),
      http.get(`${cfg.baseUrl}/finance/transaction/details/get`, ({ request }) => {
        const q = new URL(request.url).searchParams;
        expect(q.get("start_time")).toBe("2026-12-01");
        expect(q.get("end_time")).toBe("2026-12-12");
        expect(q.get("limit")).toBe("500");
        return HttpResponse.json(fixture("finance_transactions"));
      }),
      http.post(`${cfg.baseUrl}/order/reverse/cancel/seller/decide`, () => HttpResponse.json({ code: "ILLEGAL_ACCESS_TOKEN", message: "token expired" })),
    );
    const api = new HttpLazadaApi(cfg);
    expect((await api.getOrder("26121200001")).order_id).toBe("26121200001");
    expect(await api.getOrderItems("26121200001")).toHaveLength(3);
    expect((await api.getReverseDetail("9001")).reverse_order_lines).toHaveLength(1);
    expect(await api.getFinanceTransactions({ from: new Date("2026-12-01T00:00:00Z"), to: new Date("2026-12-12T00:00:00Z"), offset: 0 })).toHaveLength(5);
    await expect(api.decideCancel("9001", true)).rejects.toMatchObject({ code: "ILLEGAL_ACCESS_TOKEN", detail: "token expired" });
    await expect(api.decideCancel("9001", true)).rejects.toBeInstanceOf(LazadaApiError);
  });

  it("R2.3 price_quantity/update sends a signed XML payload and reads per-SKU failures", async () => {
    let form: URLSearchParams | undefined;
    let url: URL | undefined;
    server.use(
      http.post(`${cfg.baseUrl}/product/price_quantity/update`, async ({ request }) => {
        url = new URL(request.url);
        form = new URLSearchParams(await request.text());
        return HttpResponse.json({ code: "500", message: "partial", detail: [{ seller_sku: "B&B", message: "price too low" }] });
      }),
    );
    const res = await new HttpLazadaApi(cfg).updatePrices([
      { skuId: "11", sellerSku: "A-1", price: "12.50" },
      { skuId: null, sellerSku: "B&B", price: "3.00" },
    ]);
    expect(res).toEqual({ failed: [{ sellerSku: "B&B", reason: "price too low" }] });
    const payload = form!.get("payload")!;
    expect(payload).toContain("<SkuId>11</SkuId><SellerSku>A-1</SellerSku><Price>12.50</Price>");
    expect(payload).toContain("<SellerSku>B&amp;B</SellerSku><Price>3.00</Price>");
    // system params in the query, the payload in the form body, and one signature over both
    const all: Record<string, string> = { ...Object.fromEntries(url!.searchParams), payload };
    const { sign, ...rest } = all;
    expect(sign).toBe(lazadaSign("/product/price_quantity/update", rest, "s3cret"));
  });

  it("R3.1 digital delivery, item cancellation and the cancel decision use the documented endpoints", async () => {
    const calls: { path: string; form: Record<string, string> }[] = [];
    server.use(
      http.post(new RegExp(`${cfg.baseUrl}/(order/digital/delivered|order/reverse/cancel/validate|order/reverse/cancel/create|order/reverse/cancel/seller/decide)$`), async ({ request }) => {
        calls.push({ path: new URL(request.url).pathname.replace("/rest", ""), form: Object.fromEntries(new URLSearchParams(await request.text())) });
        return HttpResponse.json({ code: "0", data: { reason_options: [{ reason_id: "15" }] } });
      }),
    );
    const api = new HttpLazadaApi(cfg);
    await api.deliverDigital("O1", ["7001", "7002"]);
    await api.cancelItems("O1", ["7003"]);
    await api.decideCancel("9001", false);
    expect(calls.map((c) => c.path)).toEqual(["/order/digital/delivered", "/order/reverse/cancel/validate", "/order/reverse/cancel/create", "/order/reverse/cancel/seller/decide"]);
    expect(calls[0]!.form).toMatchObject({ order_id: "O1", order_item_ids: "[7001,7002]" });
    expect(calls[2]!.form).toMatchObject({ order_id: "O1", order_item_id_list: "[7003]", reason_id: "15" });
    expect(calls[3]!.form).toMatchObject({ reverse_order_id: "9001", agree_cancel: "false" });
  });

  it("R3.1 a digital delivery reporting item_err_code for an item throws", async () => {
    server.use(http.post(`${cfg.baseUrl}/order/digital/delivered`, () => HttpResponse.json({ code: "0", data: { result: [{ order_item_id: 7001, item_err_code: "ORDER_ITEM_STATUS_ERROR" }] } })));
    await expect(new HttpLazadaApi(cfg).deliverDigital("O1", ["7001"])).rejects.toMatchObject({ code: "ORDER_ITEM_STATUS_ERROR" });
  });
});

describe("Lazada mapping", () => {
  it("R3.1 maps a quantity-3 purchase (3 order items) to 3 items of quantity 1", () => {
    const { order, items } = orderFrom("SKU-A");
    const o = mapLazadaOrder(order, items)!;
    expect(o).toMatchObject({ channel: "LAZADA", externalOrderId: order.order_id, buyer: { name: "Aisha Rahman", ref: "8800123" } });
    expect(o.paidAt).toEqual(new Date("2026-12-12T02:00:00Z"));
    expect(o.totalPaidMyr.toFixed(2)).toBe("75.00");
    expect(o.items.map((i) => i.externalLineId)).toEqual(["7001", "7002", "7003"]);
    for (const i of o.items) {
      expect(i).toMatchObject({ productCode: "SKU-A", quantity: 1 });
      expect(i.unitPriceMyr.toFixed(2)).toBe("25.00");
    }
  });

  it("R3.1 skips items with need_cancel_confirm or is_cancel_pending, and anything not pending", () => {
    const { order, items } = orderFrom("SKU-A");
    items[0]!.need_cancel_confirm = true;
    items[1]!.is_cancel_pending = 1;
    const o = mapLazadaOrder(order, items)!;
    expect(o.items.map((i) => i.externalLineId)).toEqual(["7003"]);
    expect(o.totalPaidMyr.toFixed(2)).toBe("25.00");
    items[2]!.status = "unpaid";
    expect(mapLazadaOrder(order, items)).toBeNull();
    const fresh = orderFrom("SKU-A");
    fresh.items.forEach((i) => (i.status = "delivered"));
    expect(mapLazadaOrder(fresh.order, fresh.items)).toBeNull();
  });

  it("R3.1 accepts timestamp in ms and s", () => {
    const at = new Date("2026-12-12T02:05:00Z");
    expect(lazadaTime(1797041100)).toEqual(at);
    expect(lazadaTime(1797041100_000)).toEqual(at);
    expect(lazadaTime("1797041100")).toEqual(at);
    expect(lazadaTime("2026-12-12 10:05:00 +0800")).toEqual(at);
    expect(() => lazadaTime("garbage")).toThrow();
    const { order, items } = orderFrom("SKU-A", { created_at: 1797040800 });
    expect(mapLazadaOrder(order, items)!.paidAt).toEqual(new Date("2026-12-12T02:00:00Z"));
    expect(mapLazadaOrder({ ...order, created_at: 1797040800_000 }, items)!.paidAt).toEqual(new Date("2026-12-12T02:00:00Z"));
  });

  it("R4.1 a one-line reverse order refunds one unit; cents become MYR", () => {
    const r = mapLazadaReverse(fixture("reverse_detail_one_line").data);
    expect(r).toMatchObject({ channel: "LAZADA", externalRefundId: "9001", externalOrderId: "26121200001", status: "COMPLETED" });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ externalLineId: "7001", quantity: 1 });
    expect(r.lines[0]!.buyerAmountMyr.toFixed(2)).toBe("25.00");
    // 1 cent is 0.01, never 1
    const cent = mapLazadaReverse({ ...fixture("reverse_detail_one_line").data, reverse_order_lines: [{ reverse_order_line_id: "1", trade_order_line_id: "7001", reverse_status: "REFUND_SUCCESS", refund_amount: "1" }] });
    expect(cent.lines[0]!.buyerAmountMyr.toFixed(2)).toBe("0.01");
  });

  it("R4.1 reverse statuses map to COMPLETED, REQUESTED or REJECTED", () => {
    const status = (s: string) => mapLazadaReverse({ ...fixture("reverse_detail_one_line").data, reverse_status: s }).status;
    expect(status("REFUND_SUCCESS")).toBe("COMPLETED");
    expect(["REQUEST_INITIATE", "WAREHOUSE_RECEIVED", "SELLER_REPLY"].map(status)).toEqual(["REQUESTED", "REQUESTED", "REQUESTED"]);
    expect(["REQUEST_REJECT", "REQUEST_CANCEL"].map(status)).toEqual(["REJECTED", "REJECTED"]);
  });

  it("R5.1 finance rows become settlement lines summed per order", () => {
    const lines = mapLazadaFinance(fixture("finance_transactions").data);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toMatchObject({ channel: "LAZADA", externalOrderId: "26121200001", source: "LAZADA_FINANCE", externalRef: "TX-1001", feeName: "Item Price Credit", final: true });
    expect(lines[1]!.amountMyr.toFixed(2)).toBe("-2.50");
    expect(lines[4]).toMatchObject({ externalRef: "TX-1005", final: false });
    expect(lines.reduce((s, l) => s.plus(l.amountMyr), dec(0)).toFixed(2)).toBe("44.25");
  });
});

describe("Lazada intake, returns, cancellation, finance and prices", () => {
  let t: TestApp;
  let api: FakeLazadaApi;
  let fake: FakeProvider;
  let codes: string[];

  beforeEach(async () => {
    await t?.close();
    api = new FakeLazadaApi();
    fake = new FakeProvider();
    t = await createTestApp({ lazadaApi: api, provider: fake, clock: () => NOW });
    await resetDb(t.db);
    await runSeed(t.db);
    codes = await mappedCodes(t.db, "LAZADA", 3);
  });
  afterAll(() => t?.close());

  const config = () => t.app.get<AppConfig>(APP_CONFIG);
  const events = () => t.app.get(LazadaEventsService);
  const authFor = (raw: string) => createHmac("sha256", TEST_LAZADA_SECRET).update(TEST_LAZADA_KEY).update(raw).digest("hex");
  /** POSTs the exact bytes with a correct signature. */
  const push = (raw: string, auth = authFor(raw)) => t.http.post("/webhooks/lazada").set("content-type", "application/json").set("authorization", auth).send(raw);
  const stored = () => t.db.inboundEvent.findMany({ where: { source: "LAZADA" } });
  const orderRow = (id: string) => t.db.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel: "LAZADA", externalOrderId: id } }, include: { items: { include: { units: true }, orderBy: { externalLineId: "asc" } } } });
  /** A seeded quantity-3 order known to the API and ingested through a push. */
  async function ingested(sku = codes[0]!) {
    const { order, items } = orderFrom(sku);
    api.set(order, items);
    await push(JSON.stringify(pushBody("push_order", String(order.order_id)))).expect(200);
    await events().processPending();
    return { id: String(order.order_id), order, items };
  }
  const reverse = (id: string, orderId: string, over: Record<string, unknown> = {}) => {
    const r = { ...fixture("reverse_detail_one_line").data, reverse_order_id: id, trade_order_id: orderId, ...over };
    api.reverses.set(id, r);
    return r;
  };
  const deliverAll = async (orderId: string) => {
    await drain(t.app.get(PurchaseService));
    for (const u of (await orderRow(orderId)).items.flatMap((i) => i.units)) {
      const key = (await t.db.purchaseAttempt.findFirstOrThrow({ where: { unitId: u.id }, orderBy: { attemptNo: "desc" } })).idempotencyKey;
      await t.http.post("/webhooks/provider").send(fake.issueWebhook(key).body).expect(200);
    }
    await t.app.get(ProviderEventsService).processPending();
  };

  it("R3.1 replies 200 to a valid push (any signature case), and stores it once", async () => {
    const raw = JSON.stringify(pushBody("push_order", "26121200001"));
    const res = await push(raw);
    expect(res.status).toBe(200);
    expect(res.text).toBe("");
    await push(raw, authFor(raw).toUpperCase()).expect(200);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "0", signatureValid: true, processedAt: null, dedupeKey: "0|7001|pending|1796090700" });
  });

  it("R3.1 a push with a bad signature is 401 and stored only as invalid", async () => {
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const raw = JSON.stringify(pushBody("push_order", "X1"));
    await push(raw, authFor(raw + " ")).expect(401);
    await t.http.post("/webhooks/lazada").set("content-type", "application/json").send(raw).expect(401); // no Authorization header
    const rows = await stored();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => !r.signatureValid && r.dedupeKey.startsWith("invalid:"))).toBe(true);
    expect(await events().processPending()).toBe(0);
    expect(await t.db.order.count()).toBe(0);
    expect(alert).toHaveBeenCalledTimes(2);
    alert.mockRestore();
  });

  it("R3.1 a push is rejected when the app secret is not configured", async () => {
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const cfg = config();
    const saved = { ...cfg.lazada };
    cfg.lazada.appSecret = "";
    cfg.lazada.appKey = "";
    const raw = JSON.stringify(pushBody("push_order", "X2"));
    await t.http.post("/webhooks/lazada").set("content-type", "application/json").set("authorization", createHmac("sha256", "").update(raw).digest("hex")).send(raw).expect(401);
    Object.assign(cfg.lazada, saved);
    alert.mockRestore();
  });

  it("R3.1 a pending-order push ingests the order: three order items make 3 units of quantity 1", async () => {
    const { id } = await ingested();
    const o = await orderRow(id);
    expect(o.items.map((i) => [i.externalLineId, i.productCode, i.quantity])).toEqual([
      ["7001", codes[0], 1],
      ["7002", codes[0], 1],
      ["7003", codes[0], 1],
    ]);
    expect(o.items.flatMap((i) => i.units)).toHaveLength(3);
    expect((await stored())[0]!.processedAt).not.toBeNull();
  });

  it("R3.1 an order with no ingestible items is not ingested yet", async () => {
    const { order, items } = orderFrom(codes[0]!, { statuses: ["unpaid"] });
    items.forEach((i) => (i.status = "unpaid"));
    api.set(order, items);
    await push(JSON.stringify(pushBody("push_order", String(order.order_id), { order_status: "unpaid" }))).expect(200);
    expect(await events().processPending()).toBe(1);
    expect(await t.db.order.count()).toBe(0);
  });

  it("R3.3 the same line pushed 3× and polled once is ingested once", async () => {
    const { id, order } = await ingested();
    const raw = JSON.stringify(pushBody("push_order", id));
    await push(raw).expect(200);
    await push(raw).expect(200);
    expect(await stored()).toHaveLength(1);
    const res = await t.app.get(LazadaPollService).poll(new Date(lazadaTime(order.updated_at).getTime() - 3600_000));
    expect(res).toEqual({ seen: 1, failed: 0 });
    expect(await t.db.order.count()).toBe(1);
    expect(await t.db.esimUnit.count()).toBe(3);
    // and a poll alone finds an order whose push was lost
    const lost = orderFrom(codes[1]!);
    api.set(lost.order, lost.items);
    await t.app.get(LazadaPollService).poll(new Date(lazadaTime(order.updated_at).getTime() - 1000));
    expect(await t.db.order.count()).toBe(2);
  });

  it("R3.3 poll pages by offset and slides the window instead of passing offset 5000", async () => {
    const base = Date.parse("2026-12-12T00:00:00Z");
    for (let i = 0; i < 5230; i++) {
      api.orders.set(`P${i}`, { order_id: `P${i}`, statuses: ["unpaid"], created_at: base + i * 1000, updated_at: base + i * 1000 });
    }
    const res = await t.app.get(LazadaPollService).poll(new Date(base - 1000));
    expect(res).toEqual({ seen: 5230, failed: 0 });
    expect(Math.max(...api.orderCalls.map((c) => c.offset))).toBeLessThanOrEqual(5000);
    const starts = api.orderCalls.filter((c) => c.offset === 0).map((c) => c.updateAfter.getTime());
    expect(starts.length).toBe(2); // one slide
    expect(starts[0]).toBe(base - 1000);
    expect(starts[1]).toBeGreaterThan(starts[0]!);
  });

  it("R3.1 parses push timestamps sent in ms and in s, and a return sent as type 0 'returned'", async () => {
    const { id, order } = await ingested();
    expect(fixture("push_order").timestamp).toBeGreaterThan(1e12); // ms
    expect(fixture("push_returned_type0").timestamp).toBeLessThan(1e11); // s
    const rev = reverse("9101", id);
    for (const item of api.items.get(id)!) if (item.order_item_id === "7001") item.reverse_order_id = "9101";
    api.set({ ...order, statuses: ["returned"] }, api.items.get(id)!);
    await push(JSON.stringify(pushBody("push_returned_type0", id))).expect(200);
    await events().processPending();
    const refunds = await t.db.refund.findMany({ where: { order: { externalOrderId: id } }, include: { units: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ externalRefundId: rev.reverse_order_id, status: "COMPLETED" });
    expect(refunds[0]!.units).toHaveLength(1);
  });

  it("R4.1 a type 10 reverse push of one line refunds exactly one unit for 25.00", async () => {
    const { id } = await ingested();
    reverse("9001", id);
    await push(JSON.stringify(pushBody("push_reverse", id))).expect(200);
    await events().processPending();
    const refunds = await t.db.refund.findMany({ where: { order: { externalOrderId: id } }, include: { units: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ externalRefundId: "9001", status: "COMPLETED" });
    expect(refunds[0]!.buyerRefundMyr.toFixed(2)).toBe("25.00");
    expect(refunds[0]!.units).toHaveLength(1);
    const units = (await orderRow(id)).items.flatMap((i) => i.units);
    expect(units.filter((u) => u.status === "REFUNDED")).toHaveLength(1);
    expect(api.decisions).toEqual([]); // a return is not a cancel decision
  });

  const cancelLines = (...ids: string[]) => ids.map((l) => ({ reverse_order_line_id: `${l}1`, trade_order_line_id: l, reverse_status: "REQUEST_INITIATE", refund_amount: 2500 }));

  it("R4.1 a CANCEL reverse order of every item before fulfilment is accepted after every unit is refunded", async () => {
    const { id } = await ingested();
    reverse("9201", id, { request_type: "CANCEL", reverse_status: "REQUEST_INITIATE", reverse_order_lines: cancelLines("7001", "7002", "7003") });
    await push(JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9201", reverse_status: "REQUEST_INITIATE" }))).expect(200);
    await events().processPending();
    expect(api.decisions).toEqual([{ reverseOrderId: "9201", accept: true }]);
    const o = await orderRow(id);
    expect(o.status).toBe("CANCELLED");
    expect(o.items.flatMap((i) => i.units).map((u) => u.status)).toEqual(["REFUNDED", "REFUNDED", "REFUNDED"]);
    const refund = await t.db.refund.findFirstOrThrow({ where: { orderId: o.id }, include: { units: true } });
    expect(refund).toMatchObject({ externalRefundId: "cancel:9201", status: "COMPLETED" });
    expect(refund.units).toHaveLength(3);
    expect(refund.buyerRefundMyr.toFixed(2)).toBe("75.00");
  });

  it("R4.1 a Lazada buyer cancelling 1 of 3 items refunds only that item and the other 2 are unaffected", async () => {
    const { id } = await ingested();
    reverse("9211", id, { request_type: "CANCEL", reverse_status: "REQUEST_INITIATE", reverse_order_lines: cancelLines("7002") });
    await push(JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9211", reverse_status: "REQUEST_INITIATE" }))).expect(200);
    await events().processPending();
    expect(api.decisions).toEqual([{ reverseOrderId: "9211", accept: true }]);
    const o = await orderRow(id);
    expect(o.status).not.toBe("CANCELLED");
    expect(o.items.map((i) => [i.externalLineId, i.units.map((u) => u.status)])).toEqual([["7001", ["PENDING"]], ["7002", ["REFUNDED"]], ["7003", ["PENDING"]]]);
    const refund = await t.db.refund.findFirstOrThrow({ where: { orderId: o.id }, include: { units: true } });
    expect(refund.units).toHaveLength(1);
    expect(refund.buyerRefundMyr.toFixed(2)).toBe("25.00");
  });

  it("R4.1 a single-item CANCEL is judged on that item alone: accepted for an undelivered item, rejected for the delivered one", async () => {
    const { id } = await ingested();
    await drain(t.app.get(PurchaseService));
    const [first] = (await orderRow(id)).items;
    const key = (await t.db.purchaseAttempt.findFirstOrThrow({ where: { unitId: first!.units[0]!.id }, orderBy: { attemptNo: "desc" } })).idempotencyKey;
    await t.http.post("/webhooks/provider").send(fake.issueWebhook(key).body).expect(200);
    await t.app.get(ProviderEventsService).processPending();
    reverse("9221", id, { request_type: "CANCEL", reverse_status: "REQUEST_INITIATE", reverse_order_lines: cancelLines("7003") });
    await push(JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9221", reverse_status: "REQUEST_INITIATE" }))).expect(200);
    await events().processPending();
    expect(api.decisions).toEqual([{ reverseOrderId: "9221", accept: true }]); // 7003 was never delivered
    reverse("9222", id, { request_type: "CANCEL", reverse_status: "REQUEST_INITIATE", reverse_order_lines: cancelLines("7001") });
    await push(JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9222", reverse_status: "REQUEST_INITIATE", status_update_time: 1796090802 }))).expect(200);
    await events().processPending();
    expect(api.decisions[1]).toEqual({ reverseOrderId: "9222", accept: false }); // 7001 was
  });

  it("R4.1 a need_cancel_confirm item on an order push triggers the same cancel decision", async () => {
    const { id, order, items } = await ingested();
    reverse("9301", id, { request_type: "CANCEL", reverse_status: "REQUEST_INITIATE" });
    items[0]!.need_cancel_confirm = true;
    items[0]!.reverse_order_id = "9301";
    api.set(order, items);
    await push(JSON.stringify(pushBody("push_order", id, { order_status: "pending", status_update_time: 1796090999 }))).expect(200);
    await events().processPending();
    expect(api.decisions).toEqual([{ reverseOrderId: "9301", accept: true }]);
  });

  it("R4.1 a CANCEL after delivery is rejected and refunds nothing (D9)", async () => {
    const { id } = await ingested();
    await deliverAll(id);
    reverse("9401", id, { request_type: "CANCEL", reverse_status: "REQUEST_INITIATE" });
    await push(JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9401", reverse_status: "REQUEST_INITIATE" }))).expect(200);
    await events().processPending();
    expect(api.decisions).toEqual([{ reverseOrderId: "9401", accept: false }]);
    expect(await t.db.refund.count()).toBe(0);
  });

  it("R4.3 a CANCEL that Lazada already completed refunds its items even after delivery, without an answer, once", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { id } = await ingested();
    await deliverAll(id);
    const done = cancelLines("7001").map((l) => ({ ...l, reverse_status: "REFUND_SUCCESS" }));
    reverse("9601", id, { request_type: "CANCEL", reverse_status: "REFUND_SUCCESS", reverse_order_lines: done });
    const reversePush = (round: number) => JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9601", reverse_status: "REFUND_SUCCESS", status_update_time: 1796090900 + round }));
    await push(reversePush(0)).expect(200);
    await events().processPending();

    expect(api.decisions).toEqual([]);
    const o = await orderRow(id);
    expect(o.items.map((i) => [i.externalLineId, i.units.map((u) => [u.status, u.refundHold])])).toEqual([
      ["7001", [["REFUNDED", true]]],
      ["7002", [["DELIVERED", false]]],
      ["7003", [["DELIVERED", false]]],
    ]);
    const refunds = await t.db.refund.findMany({ where: { orderId: o.id }, include: { units: true } });
    expect(refunds.map((r) => ({ id: r.externalRefundId, status: r.status, amount: r.buyerRefundMyr.toFixed(2), units: r.units.map((u) => u.unitId) }))).toEqual([
      { id: "cancel:9601", status: "COMPLETED", amount: "25.00", units: [o.items[0]!.units[0]!.id] },
    ]);
    const shown = (await t.http.get(`/orders/by-token/${o.accessToken}`).expect(200)).body.units.filter((u: { qrCode?: string }) => u.qrCode);
    expect(shown.map((u: { id: string }) => u.id).sort()).toEqual([o.items[1]!.units[0]!.id, o.items[2]!.units[0]!.id].sort());

    await push(reversePush(1)).expect(200);
    await events().processPending();
    expect(await t.db.refund.count()).toBe(1);
    expect(api.decisions).toEqual([]);
  });

  it("R4.1 a CANCEL while a refund is pending is rejected and writes nothing", async () => {
    const { id } = await ingested();
    reverse("9501", id, { reverse_status: "REQUEST_INITIATE", reverse_order_lines: [{ reverse_order_line_id: "95011", trade_order_line_id: "7001", reverse_status: "REQUEST_INITIATE", refund_amount: 2500 }] });
    await push(JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9501", reverse_status: "REQUEST_INITIATE" }))).expect(200);
    await events().processPending();
    expect(await t.db.refund.count({ where: { status: "REQUESTED" } })).toBe(1);
    reverse("9502", id, { request_type: "CANCEL", reverse_status: "REQUEST_INITIATE" });
    await push(JSON.stringify(pushBody("push_reverse", id, { reverse_order_id: "9502", reverse_status: "REQUEST_INITIATE", status_update_time: 1796090801 }))).expect(200);
    await events().processPending();
    expect(api.decisions).toEqual([{ reverseOrderId: "9502", accept: false }]);
    expect(await t.db.refund.count()).toBe(1);
  });

  it("R3.1 a push whose processing fails stays unprocessed and the next sweep retries it", async () => {
    const { order, items } = orderFrom(codes[0]!);
    await push(JSON.stringify(pushBody("push_order", String(order.order_id)))).expect(200); // order unknown to the API
    expect(await events().processPending()).toBe(0);
    expect((await stored())[0]).toMatchObject({ processedAt: null, attempts: 1 });
    expect((await stored())[0]!.lastError).toBeTruthy();
    api.set(order, items);
    expect(await events().processPending()).toBe(1);
    expect(await t.db.order.count()).toBe(1);
  });

  it("R5.1 finance rows are stored as settlement lines, updated in place by transaction_number", async () => {
    const { id } = await ingested();
    const rows = fixture("finance_transactions").data.map((r: Record<string, string>) => ({ ...r, order_no: id }));
    api.finance = rows;
    const res = await t.app.get(LazadaPollService).syncFinance(new Date("2026-12-01T00:00:00Z"), new Date("2026-12-12T00:00:00Z"));
    expect(res).toEqual({ rows: 5, stored: 5 });
    let lines = await t.db.settlementLine.findMany({ orderBy: { externalRef: "asc" } });
    expect(lines).toHaveLength(5);
    expect(lines.map((l) => l.final)).toEqual([true, true, true, true, false]);
    expect(lines.reduce((s, l) => s.plus(l.amountMyr), dec(0)).toFixed(2)).toBe("44.25");

    // the unpaid row settles later; same transaction_number → same line
    api.finance = rows.map((r: Record<string, string>) => (r.transaction_number === "TX-1005" ? { ...r, paid_status: "paid" } : r));
    await t.app.get(LazadaPollService).syncFinance(new Date("2026-12-01T00:00:00Z"), new Date("2026-12-12T00:00:00Z"));
    lines = await t.db.settlementLine.findMany();
    expect(lines).toHaveLength(5);
    expect(lines.every((l) => l.final)).toBe(true);
  });

  it("R5.1 finance rows of an unknown order are skipped", async () => {
    const lines = mapLazadaFinance(fixture("finance_transactions").data);
    expect(await upsertSettlementLines(t.db, lines)).toBe(0);
  });

  describe("gateway", () => {
    const gateway = () => t.app.get(LazadaGateway);
    const withOrder = (id: string, statuses: string[] = ["pending", "pending", "pending"]) => {
      const { order, items } = orderFrom("SKU-A");
      const o = { ...order, order_id: id };
      api.set(o, items.map((i, n) => ({ ...i, order_id: id, status: statuses[n]! })));
    };

    it("R3.1 the module registers the Lazada gateway in the shared registry", () => {
      expect(t.app.get<Record<string, unknown>>(CHANNEL_GATEWAYS).LAZADA).toBe(gateway());
    });

    it("R2.3 pushPrices chunks to 20 SKUs per call and maps failures back to product codes", async () => {
      const prices = Array.from({ length: 45 }, (_, i) => ({ productCode: `P${i}`, externalSkuId: i % 2 ? `${i}` : null, priceMyr: dec(i + 0.5) }));
      api.priceFailures.set("P7", "price too low");
      const res = await gateway().pushPrices({ id: "l", externalItemId: "99" }, prices);
      expect(api.priceCalls.map((c) => c.length)).toEqual([20, 20, 5]);
      expect(api.priceCalls[0]![1]).toEqual({ skuId: "1", sellerSku: "P1", price: "1.50" } satisfies (typeof api.priceCalls)[number][number]);
      expect(api.priceCalls[0]![0]).toEqual({ skuId: null, sellerSku: "P0", price: "0.50" });
      expect(res.failed).toEqual([{ productCode: "P7", reason: "price too low" }]);
      expect(res.ok).toHaveLength(44);
      expect(res.ok).not.toContain("P7");
    });

    it("R2.3 pushPrices reports an unpublished listing as failed without calling Lazada", async () => {
      expect(await gateway().pushPrices({ id: "l", externalItemId: null }, [{ productCode: "A", externalSkuId: "1", priceMyr: dec("1") }])).toEqual({ ok: [], failed: [{ productCode: "A", reason: "LISTING_NOT_PUBLISHED" }] });
      expect(api.priceCalls).toEqual([]);
    });

    it("R3.1 ship delivers digital items, using the order_item_ids", async () => {
      withOrder("G1");
      await gateway().ship({ externalOrderId: "G1", fulfilledLineIds: ["7001", "7002", "7003"] });
      expect(api.delivered).toEqual([{ orderId: "G1", ids: ["7001", "7002", "7003"] }]);
      expect(api.cancelledItems).toEqual([]);
    });

    it("R3.1 cancelLines cancels the failed items, using the order_item_ids, and never delivers", async () => {
      withOrder("G2");
      await gateway().cancelLines({ externalOrderId: "G2", lines: ["7002", "7003"].map((externalLineId) => ({ externalLineId, quantity: 1 })) });
      expect(api.cancelledItems).toEqual([{ orderId: "G2", ids: ["7002", "7003"] }]);
      expect(api.delivered).toEqual([]);
    });

    it("R3.1 cancelLines and ship are idempotent: already-cancelled and already-delivered items count as done", async () => {
      withOrder("G4", ["delivered", "delivered", "canceled"]);
      await gateway().cancelLines({ externalOrderId: "G4", lines: [{ externalLineId: "7003", quantity: 1 }] });
      await gateway().ship({ externalOrderId: "G4", fulfilledLineIds: ["7001", "7002"] });
      expect(api.delivered).toEqual([]);
      expect(api.cancelledItems).toEqual([]);

      // an interrupted attempt: the API errors although the item did get delivered
      withOrder("G5");
      api.deliverError = new LazadaApiError("ORDER_ITEM_STATUS_ERROR", "already delivered");
      const real = api.deliverDigital.bind(api);
      api.deliverDigital = async (o, ids) => {
        api.items.get(o)!.forEach((i) => (i.status = "delivered"));
        return real(o, ids);
      };
      await gateway().ship({ externalOrderId: "G5", fulfilledLineIds: ["7001"] });

      // an API error on an item that is still pending stays an error, so the sweep retries
      withOrder("G6");
      api.deliverDigital = real;
      await expect(gateway().ship({ externalOrderId: "G6", fulfilledLineIds: ["7001"] })).rejects.toBeInstanceOf(LazadaApiError);
    });

    it("R3.1 answerCancellation maps to the seller's cancel decision on the reverse order", async () => {
      await gateway().answerCancellation({ externalOrderId: "O1", cancellationId: "9001" }, true);
      await gateway().answerCancellation({ externalOrderId: "O2", cancellationId: "9002" }, false);
      expect(api.decisions).toEqual([{ reverseOrderId: "9001", accept: true }, { reverseOrderId: "9002", accept: false }]);
    });

    it("R3.1 an order is marked delivered on Lazada when its last unit is delivered", async () => {
      const { id } = await ingested();
      await deliverAll(id);
      expect((await orderRow(id)).status).toBe("COMPLETED");
      expect(api.delivered).toEqual([{ orderId: id, ids: ["7001", "7002", "7003"] }]);
    });
  });
});
