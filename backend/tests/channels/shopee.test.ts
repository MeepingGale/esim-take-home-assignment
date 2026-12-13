import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Logger } from "@nestjs/common";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { ShopeeApiError, type ShopeeOrderDetail } from "../../src/channels/shopee/api.js";
import { HttpShopeeApi } from "../../src/channels/shopee/http-shopee.api.js";
import { mapShopeeEscrow, mapShopeeOrder, mapShopeeReturn } from "../../src/channels/shopee/map.js";
import { ShopeeEventsService } from "../../src/channels/shopee/shopee-events.service.js";
import { ShopeePollService } from "../../src/channels/shopee/shopee-poll.service.js";
import { ShopeeGateway } from "../../src/channels/shopee/shopee.gateway.js";
import { shopeeSign, verifyShopeePush } from "../../src/channels/shopee/sign.js";
import { APP_CONFIG } from "../../src/common/tokens.js";
import type { AppConfig } from "../../src/config/app-config.js";
import { dec } from "../../src/common/money.js";
import { DeliveryService } from "../../src/delivery/delivery.service.js";
import { ProviderEventsService } from "../../src/issuance/provider-events.service.js";
import { RefundsService } from "../../src/refunds/refunds.service.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import { upsertSettlementLines } from "../../src/orders/settlement.js";
import { PricePushService } from "../../src/pricing/price-push.service.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { drain, mappedCodes } from "../support/factories.js";
import { FakeShopeeApi } from "../support/fake-shopee-api.js";
import { FakeProvider } from "../support/fake-provider.js";
import { publishAll } from "../pricing/helpers.js";

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../fixtures/shopee/${name}.json`, import.meta.url), "utf8"));
const NOW = new Date("2026-12-12T00:00:00Z");

let seq = 0;
/** A fixture order with its SKU and a unique order_sn (so tests never collide), still carrying pay_time and the fixture's update_time. */
function detailFrom(name: string, sku: string, over: Partial<ShopeeOrderDetail> = {}): ShopeeOrderDetail {
  const d: ShopeeOrderDetail = fixture(name).response.order_list[0];
  d.item_list!.forEach((i) => (i.model_sku = sku));
  return { ...d, order_sn: `2612120T${String(++seq).padStart(5, "0")}`, ...over };
}
const pushBody = (name: string, orderSn: string) => {
  const b = fixture(name);
  if (b.data.ordersn) b.data.ordersn = orderSn;
  if (b.data.order_sn) b.data.order_sn = orderSn;
  return b;
};

describe("Shopee HTTP client and signatures", () => {
  const cfg = { partnerId: "1000001", partnerKey: "k-secret", shopId: "2000001", accessToken: "tok-1", baseUrl: "https://shopee.test" };
  const server = setupServer();
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterAll(() => server.close());
  afterEach(() => server.resetHandlers());

  it("R3.1 signs shop API calls per the documented base string", async () => {
    const path = "/api/v2/order/get_order_detail";
    const expected = createHmac("sha256", "k-secret").update(`1000001${path}1796000000tok-12000001`).digest("hex");
    expect(shopeeSign(path, 1796000000, cfg, "tok-1")).toBe(expected);
    // a public API call has no access token and no shop id in the base string
    expect(shopeeSign("/api/v2/auth/token/get", 1796000000, cfg)).toBe(createHmac("sha256", "k-secret").update("1000001/api/v2/auth/token/get1796000000").digest("hex"));

    let seen: URL | undefined;
    server.use(
      http.get(`${cfg.baseUrl}${path}`, ({ request }) => {
        seen = new URL(request.url);
        return HttpResponse.json(fixture("order_detail_ready"));
      }),
    );
    const api = new HttpShopeeApi(cfg, { now: () => 1796000000_000 });
    const [d] = await api.getOrderDetail(["2612120RDY001"]);
    expect(d!.order_sn).toBe("2612120RDY001");
    const q = seen!.searchParams;
    expect(Object.fromEntries(q)).toEqual({
      partner_id: "1000001",
      timestamp: "1796000000",
      access_token: "tok-1",
      shop_id: "2000001",
      sign: expected,
      order_sn_list: "2612120RDY001",
      response_optional_fields: "item_list,pay_time",
    });
  });

  it("R3.1 verifies push Authorization over url|raw body and rejects a re-serialized body", () => {
    const pc = { partnerKey: "k-secret", pushUrl: "https://hub.test/webhooks/shopee" };
    const raw = Buffer.from('{"code":3,"data":{"ordersn":"A1"}, "shop_id": 1}'); // deliberately irregular spacing
    const auth = createHmac("sha256", pc.partnerKey).update(`${pc.pushUrl}|`).update(raw).digest("hex");
    expect(verifyShopeePush(raw, auth, pc)).toBe(true);
    expect(verifyShopeePush(raw, auth.toUpperCase(), pc)).toBe(true);
    const reserialized = Buffer.from(JSON.stringify(JSON.parse(raw.toString())));
    expect(verifyShopeePush(reserialized, auth, pc)).toBe(false);
    expect(verifyShopeePush(raw, auth, { ...pc, pushUrl: "https://hub.test/other" })).toBe(false);
    expect(verifyShopeePush(raw, "short", pc)).toBe(false);
    expect(verifyShopeePush(raw, "", pc)).toBe(false);
  });

  it("R3.1 an unset partner key verifies nothing, not even an empty-key signature", () => {
    const raw = Buffer.from("{}");
    const url = "https://hub.test/webhooks/shopee";
    const forged = createHmac("sha256", "").update(`${url}|`).update(raw).digest("hex");
    expect(verifyShopeePush(raw, forged, { partnerKey: "", pushUrl: url })).toBe(false);
  });

  it("R2.3 update_price sends ≤50 models as numbers and reads success_list and failure_list", async () => {
    let body: unknown;
    server.use(
      http.post(`${cfg.baseUrl}/api/v2/product/update_price`, async ({ request }) => {
        body = await request.json();
        return HttpResponse.json(fixture("update_price_partial"));
      }),
    );
    const res = await new HttpShopeeApi(cfg).updatePrice("111", [
      { modelId: "5001", price: "12.50" },
      { modelId: "5002", price: "99.00" },
    ]);
    expect(body).toEqual({ item_id: 111, price_list: [{ model_id: 5001, original_price: 12.5 }, { model_id: 5002, original_price: 99 }] });
    expect(res).toEqual({ success: ["5001"], failure: [{ modelId: "5002", reason: "price exceeds 7x of the lowest price" }] });
  });

  it("R3.1 a Shopee error body or a non-2xx throws ShopeeApiError", async () => {
    server.use(
      http.get(`${cfg.baseUrl}/api/v2/returns/get_return_detail`, () => HttpResponse.json({ error: "error_auth", message: "Invalid access_token", response: {} })),
      http.post(`${cfg.baseUrl}/api/v2/logistics/ship_order`, () => new HttpResponse("boom", { status: 500 })),
      http.get(`${cfg.baseUrl}/api/v2/logistics/get_shipping_parameter`, () => HttpResponse.json({ error: "", message: "", response: { info_needed: { dropoff: ["branch_id"] } } })),
    );
    const api = new HttpShopeeApi(cfg);
    await expect(api.getReturnDetail("R1")).rejects.toMatchObject({ name: "Error", error: "error_auth", detail: "Invalid access_token" });
    await expect(api.shipOrder("A1")).rejects.toBeInstanceOf(ShopeeApiError);
  });

  it("R3.1 get_order_list pages by cursor and cancellation/ship calls use the documented bodies", async () => {
    const calls: { path: string; body?: unknown }[] = [];
    server.use(
      http.get(`${cfg.baseUrl}/api/v2/order/get_order_list`, ({ request }) => {
        const q = new URL(request.url).searchParams;
        expect(q.get("time_range_field")).toBe("update_time");
        expect(q.get("page_size")).toBe("100");
        const first = !q.get("cursor");
        return HttpResponse.json({ error: "", message: "", response: { more: first, next_cursor: first ? "c2" : "", order_list: [{ order_sn: first ? "A" : "B" }] } });
      }),
      http.post(/\/api\/v2\/(order\/cancel_order|order\/handle_buyer_cancellation|logistics\/ship_order)$/, async ({ request }) => {
        calls.push({ path: new URL(request.url).pathname, body: await request.json() });
        return HttpResponse.json({ error: "", message: "", response: {} });
      }),
      http.get(`${cfg.baseUrl}/api/v2/logistics/get_shipping_parameter`, () => HttpResponse.json({ error: "", message: "", response: { info_needed: { dropoff: ["branch_id"] } } })),
    );
    const api = new HttpShopeeApi(cfg);
    const p1 = await api.getOrderList({ from: new Date(0), to: new Date(1000) });
    expect(p1).toEqual({ orderSns: ["A"], nextCursor: "c2" });
    expect(await api.getOrderList({ from: new Date(0), to: new Date(1000), cursor: "c2" })).toEqual({ orderSns: ["B"], nextCursor: undefined });
    await api.cancelOrderLines("A1", [{ itemId: "111", modelId: "222", quantity: 3 }]);
    await api.handleBuyerCancellation("A1", true);
    await api.handleBuyerCancellation("A1", false);
    await api.shipOrder("A1");
    expect(calls).toEqual([
      { path: "/api/v2/order/cancel_order", body: { order_sn: "A1", cancel_reason: "OUT_OF_STOCK", partial_cancel_item_list: [{ item_id: 111, model_id: 222, model_quantity: 3 }] } },
      { path: "/api/v2/order/handle_buyer_cancellation", body: { order_sn: "A1", operation: "ACCEPT" } },
      { path: "/api/v2/order/handle_buyer_cancellation", body: { order_sn: "A1", operation: "REJECT" } },
      { path: "/api/v2/logistics/ship_order", body: { order_sn: "A1", dropoff: {} } },
    ]);
  });
});

describe("Shopee mapping", () => {
  it("R3.1 maps a READY_TO_SHIP order with one line of quantity 3 to one item of quantity 3", () => {
    const d = detailFrom("order_detail_ready", "SKU-A");
    const o = mapShopeeOrder(d)!;
    expect(o).toMatchObject({ channel: "SHOPEE", externalOrderId: d.order_sn, paidAt: new Date(1796000050 * 1000), buyer: { name: "buyer_one", ref: "90001" } });
    expect(o.totalPaidMyr.toFixed(2)).toBe("75.00");
    expect(o.items).toHaveLength(1);
    expect(o.items[0]).toMatchObject({ externalLineId: "333:222", productCode: "SKU-A", quantity: 3 });
    expect(o.items[0]!.unitPriceMyr.toFixed(2)).toBe("25.00");
  });

  it("R3.1 maps nothing unless READY_TO_SHIP with a pay_time", () => {
    expect(mapShopeeOrder(detailFrom("order_detail_unpaid", "SKU-A"))).toBeNull();
    expect(mapShopeeOrder(detailFrom("order_detail_ready", "SKU-A", { order_status: "SHIPPED" }))).toBeNull();
    expect(mapShopeeOrder(detailFrom("order_detail_ready", "SKU-A", { pay_time: undefined }))).toBeNull();
  });

  it("R4.1 a return of 1 unit of a quantity-3 line maps to a 1-unit refund", () => {
    const detail = fixture("return_detail_partial").response;
    const r = mapShopeeReturn(detail, new Map([["222", "333:222"]]));
    expect(r).toMatchObject({ channel: "SHOPEE", externalRefundId: "2612120RET001", externalOrderId: "2612120RDY001", status: "COMPLETED" });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ externalLineId: "333:222", quantity: 1 });
    expect(r.lines[0]!.buyerAmountMyr.toFixed(2)).toBe("25.00");
  });

  it("R4.1 a return of several items without per-item amounts splits the refund by item price × quantity, the last line taking the cents", () => {
    const base = fixture("return_detail_partial").response;
    const amounts = (refund_amount: number, item: object[]) => mapShopeeReturn({ ...base, refund_amount, item } as never).lines.map((l) => l.buyerAmountMyr.toFixed(2));
    const item = (model_id: number, amount: number, item_price?: number) => ({ item_id: 111, model_id, amount, ...(item_price === undefined ? {} : { item_price }) });
    expect(amounts(50, [item(1, 1, 10), item(2, 2, 20)])).toEqual(["10.00", "40.00"]);
    expect(amounts(10, [item(1, 1, 5), item(2, 1, 5), item(3, 1, 5)])).toEqual(["3.33", "3.33", "3.34"]);
    expect(amounts(30, [item(1, 1), item(2, 2)])).toEqual(["10.00", "20.00"]); // no item_price: by quantity
    // per-item amounts win; what they leave of the total goes to the items without one
    expect(amounts(50, [{ ...item(1, 1, 10), refund_amount: 12 }, item(2, 1, 20)])).toEqual(["12.00", "38.00"]);
  });

  it("R4.1 a tiny multi-item return split never produces a negative share", () => {
    const base = fixture("return_detail_partial").response;
    const item = (model_id: number) => ({ item_id: 111, model_id, amount: 1, item_price: 5 });
    const shares = mapShopeeReturn({ ...base, refund_amount: 0.02, item: [item(1), item(2), item(3), item(4)] } as never).lines.map((l) => l.buyerAmountMyr);
    expect(shares.map((s) => s.toFixed(2))).toEqual(["0.00", "0.00", "0.00", "0.02"]);
    expect(shares.every((s) => s.gte(0))).toBe(true);
    expect(shares.reduce((a, b) => a.plus(b)).toFixed(2)).toBe("0.02");
  });

  it("R4.1 a proportional return split rounds each share down and still sums exactly to the refund", () => {
    const base = fixture("return_detail_partial").response;
    const item = (model_id: number, item_price: number) => ({ item_id: 111, model_id, amount: 1, item_price });
    const shares = mapShopeeReturn({ ...base, refund_amount: 10, item: [item(1, 2), item(2, 1)] } as never).lines.map((l) => l.buyerAmountMyr);
    expect(shares.map((s) => s.toFixed(2))).toEqual(["6.66", "3.34"]); // 6.666… rounds down; the last line takes the cent
    expect(shares.reduce((a, b) => a.plus(b)).toFixed(2)).toBe("10.00");
  });

  it("R4.1 return statuses map to COMPLETED, REQUESTED or REJECTED", () => {
    const status = (s: string, refund = 25) => mapShopeeReturn({ ...fixture("return_detail_partial").response, status: s, refund_amount: refund }).status;
    expect(["ACCEPTED", "CLOSED"].map((s) => status(s))).toEqual(["COMPLETED", "COMPLETED"]);
    expect(["REQUESTED", "PROCESSING", "JUDGING", "SELLER_DISPUTE"].map((s) => status(s))).toEqual(["REQUESTED", "REQUESTED", "REQUESTED", "REQUESTED"]);
    expect([status("CANCELLED"), status("CLOSED", 0)]).toEqual(["REJECTED", "REJECTED"]);
  });

  it("R5.1 escrow becomes a settlement line, final only when COMPLETED", () => {
    const escrow = fixture("escrow_completed").response;
    const done = mapShopeeEscrow(escrow, "2612120RDY001", "COMPLETED");
    expect(done).toMatchObject({ channel: "SHOPEE", externalOrderId: "2612120RDY001", source: "SHOPEE_ESCROW", final: true });
    expect(done.amountMyr.toFixed(2)).toBe("64.25"); // escrow_amount_after_adjustment, not escrow_amount (66.50)
    expect(mapShopeeEscrow(escrow, "2612120RDY001", "SHIPPED").final).toBe(false);
  });
});

describe("Shopee intake, returns, cancellation, escrow and prices", () => {
  let t: TestApp;
  let api: FakeShopeeApi;
  let fake: FakeProvider;
  let codes: string[];

  beforeEach(async () => {
    await t?.close();
    api = new FakeShopeeApi();
    fake = new FakeProvider();
    t = await createTestApp({ shopeeApi: api, provider: fake, clock: () => NOW });
    await resetDb(t.db);
    await runSeed(t.db);
    codes = await mappedCodes(t.db, "SHOPEE", 3);
  });
  afterAll(() => t?.close());

  const config = () => t.app.get<AppConfig>(APP_CONFIG);
  const events = () => t.app.get(ShopeeEventsService);
  const authFor = (raw: string) => createHmac("sha256", config().shopee.partnerKey).update(`${config().shopee.pushUrl}|`).update(raw).digest("hex");
  /** POSTs the exact bytes with a correct signature. */
  const push = (raw: string, auth = authFor(raw)) => t.http.post("/webhooks/shopee").set("content-type", "application/json").set("authorization", auth).send(raw);
  const stored = () => t.db.inboundEvent.findMany({ where: { source: "SHOPEE" } });
  const orderRow = (sn: string) => t.db.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel: "SHOPEE", externalOrderId: sn } }, include: { items: { include: { units: true } } } });
  /** A seeded READY_TO_SHIP order of quantity 3 known to the API and ingested through a push. */
  async function ingested() {
    const d = detailFrom("order_detail_ready", codes[0]!);
    api.set(d);
    await push(JSON.stringify(pushBody("push_order", d.order_sn))).expect(200);
    await events().processPending();
    return d;
  }
  const deliverAll = async (sn: string) => {
    await drain(t.app.get(PurchaseService));
    const units = (await orderRow(sn)).items.flatMap((i) => i.units);
    for (const u of units) {
      const key = (await t.db.purchaseAttempt.findFirstOrThrow({ where: { unitId: u.id }, orderBy: { attemptNo: "desc" } })).idempotencyKey;
      await t.http.post("/webhooks/provider").send(fake.issueWebhook(key).body).expect(200);
    }
    await t.app.get(ProviderEventsService).processPending();
  };

  it("R3.1 replies 200 with an empty body to a valid push, and stores it once", async () => {
    const raw = JSON.stringify(pushBody("push_order", "2612120RDY001"));
    const res = await push(raw);
    expect(res.status).toBe(200);
    expect(res.text).toBe("");
    await push(raw).expect(200);
    const rows = await stored();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "3", signatureValid: true, processedAt: null });
  });

  it("R3.1 a push with a bad or re-serialized signature is 401 and stored only as invalid", async () => {
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const raw = '{"code":3,"data":{"ordersn":"X1","status":"READY_TO_SHIP"},  "shop_id":1}';
    const reserialized = JSON.stringify(JSON.parse(raw));
    await push(reserialized, authFor(raw)).expect(401);
    await t.http.post("/webhooks/shopee").set("content-type", "application/json").send(raw).expect(401); // no Authorization header
    const rows = await stored();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => !r.signatureValid && r.dedupeKey.startsWith("invalid:"))).toBe(true);
    expect(await events().processPending()).toBe(0);
    expect(await t.db.order.count()).toBe(0);
    expect(alert).toHaveBeenCalledTimes(2);
    alert.mockRestore();
  });

  it("R3.1 a READY_TO_SHIP push ingests the order: one line of quantity 3 makes 3 units", async () => {
    const d = await ingested();
    const o = await orderRow(d.order_sn);
    expect(o.items).toHaveLength(1);
    expect(o.items[0]).toMatchObject({ externalLineId: "333:222", productCode: codes[0], quantity: 3 });
    expect(o.items[0]!.units).toHaveLength(3);
    expect((await stored())[0]!.processedAt).not.toBeNull();
  });

  it("R3.1 ignores UNPAID orders", async () => {
    const d = detailFrom("order_detail_unpaid", codes[0]!);
    api.set(d);
    await push(JSON.stringify(pushBody("push_order", d.order_sn))).expect(200);
    expect(await events().processPending()).toBe(1);
    expect(await t.db.order.count()).toBe(0);
  });

  it("R3.3 the same order via push and via poll is ingested once", async () => {
    const d = await ingested();
    const result = await t.app.get(ShopeePollService).poll(new Date(d.update_time! * 1000 - 3600_000), new Date(d.update_time! * 1000 + 3600_000));
    expect(result).toEqual({ seen: 1, failed: 0 });
    expect(await t.db.order.count()).toBe(1);
    expect(await t.db.esimUnit.count()).toBe(3);
    // and a poll alone finds an order whose push was lost
    const lost = detailFrom("order_detail_ready", codes[1]!);
    api.set(lost);
    await t.app.get(ShopeePollService).poll(new Date(lost.update_time! * 1000 - 1000), new Date(lost.update_time! * 1000 + 1000));
    expect(await t.db.order.count()).toBe(2);
  });

  it("R3.3 poll splits a long range into windows of at most 15 days, pages by cursor and fetches details in batches of ≤50", async () => {
    api.pageSize = 2;
    const base = 1796000000;
    for (let i = 0; i < 120; i++) api.set({ ...detailFrom("order_detail_unpaid", codes[0]!), update_time: base + i });
    const from = new Date(base * 1000 - 1000);
    const to = new Date(from.getTime() + 40 * 86_400_000);
    const res = await t.app.get(ShopeePollService).poll(from, to);
    expect(res).toEqual({ seen: 120, failed: 0 });
    const windows = new Set(api.listCalls.map((c) => `${c.from.getTime()}-${c.to.getTime()}`));
    expect(windows.size).toBe(3);
    for (const w of windows) {
      const [a, b] = w.split("-").map(Number);
      expect(b! - a!).toBeLessThanOrEqual(15 * 86_400_000);
    }
    expect(Math.min(...[...windows].map((w) => Number(w.split("-")[0])))).toBe(from.getTime());
    expect(Math.max(...[...windows].map((w) => Number(w.split("-")[1])))).toBe(to.getTime());
    expect(api.listCalls.filter((c) => c.cursor).length).toBeGreaterThan(0);
    expect(api.detailCalls.map((c) => c.length)).toEqual([50, 50, 20]);
  });

  it("R3.1 parses both ordersn (push) and order_sn (API)", async () => {
    const d = detailFrom("order_detail_ready", codes[0]!);
    api.set(d);
    expect(pushBody("push_order", d.order_sn).data).toHaveProperty("ordersn");
    expect(fixture("push_return").data).toHaveProperty("order_sn");
    const viaOrdersn = { code: 3, data: { ordersn: d.order_sn, status: "READY_TO_SHIP" } };
    await push(JSON.stringify(viaOrdersn)).expect(200);
    await events().processPending();
    expect(await t.db.order.count()).toBe(1);
    expect(await t.db.esimUnit.count()).toBe(3);
    // the API-style name on an order push (as code 29 uses) is accepted too, so a field rename cannot lose orders
    const d2 = detailFrom("order_detail_ready", codes[1]!);
    api.set(d2);
    await push(JSON.stringify({ code: 3, data: { order_sn: d2.order_sn, status: "READY_TO_SHIP" } })).expect(200);
    await events().processPending();
    expect(await t.db.order.count()).toBe(2);
    // and the API response's order_sn is what the order is stored under
    expect((await orderRow(d.order_sn)).externalOrderId).toBe(d.order_sn);
  });

  it("R4.1 a return push of 1 unit of a quantity-3 line refunds exactly 1 unit", async () => {
    const d = await ingested();
    const ret = fixture("return_detail_partial").response;
    ret.order_sn = d.order_sn;
    api.returns.set(ret.return_sn, ret);
    await push(JSON.stringify(pushBody("push_return", d.order_sn))).expect(200);
    await events().processPending();
    const refunds = await t.db.refund.findMany({ where: { order: { externalOrderId: d.order_sn } }, include: { units: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ externalRefundId: ret.return_sn, status: "COMPLETED" });
    expect(refunds[0]!.units).toHaveLength(1);
    const units = (await orderRow(d.order_sn)).items[0]!.units;
    expect(units.filter((u) => u.status === "REFUNDED")).toHaveLength(1);
    expect(units.filter((u) => u.status !== "REFUNDED")).toHaveLength(2);
  });

  it("R4.1 IN_CANCEL with nothing delivered is accepted and refunds every unit (BEFORE_ACTIVATION)", async () => {
    const d = await ingested();
    api.set({ ...fixture("order_detail_in_cancel").response.order_list[0], order_sn: d.order_sn, item_list: d.item_list });
    await push(JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "IN_CANCEL" } })).expect(200);
    await events().processPending();
    expect(api.cancellations).toEqual([{ orderSn: d.order_sn, accept: true }]);
    const o = await orderRow(d.order_sn);
    expect(o.status).toBe("CANCELLED");
    expect(o.items[0]!.units.map((u) => u.status)).toEqual(["REFUNDED", "REFUNDED", "REFUNDED"]);
    const refunds = await t.db.refund.findMany({ where: { orderId: o.id }, include: { units: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ externalRefundId: `cancel:${d.order_sn}`, status: "COMPLETED", refundCase: "BEFORE_ACTIVATION" });
    expect(refunds[0]!.units).toHaveLength(3);
    expect(refunds[0]!.buyerRefundMyr.toFixed(2)).toBe("75.00");
  });

  it("R4.1 an IN_CANCEL after a partial refund refunds only the remaining units and answers once", async () => {
    const d = await ingested();
    const ret = fixture("return_detail_partial").response;
    ret.order_sn = d.order_sn;
    api.returns.set(ret.return_sn, ret);
    await push(JSON.stringify(pushBody("push_return", d.order_sn))).expect(200);
    await events().processPending();
    api.set({ ...fixture("order_detail_in_cancel").response.order_list[0], order_sn: d.order_sn, item_list: d.item_list });
    const cancelPush = JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "IN_CANCEL" } });
    await push(cancelPush).expect(200);
    expect(await events().processPending()).toBeGreaterThan(0);
    const o = await orderRow(d.order_sn);
    expect(o.items[0]!.units.map((u) => u.status)).toEqual(["REFUNDED", "REFUNDED", "REFUNDED"]);
    const cancel = await t.db.refund.findFirstOrThrow({ where: { orderId: o.id, externalRefundId: `cancel:${d.order_sn}` }, include: { units: true } });
    expect(cancel.units).toHaveLength(2);
    expect(cancel.buyerRefundMyr.toFixed(2)).toBe("50.00");
    expect(api.cancellations).toEqual([{ orderSn: d.order_sn, accept: true }]);
    // nothing left to refund: a second cancellation push just answers again, without throwing
    await push(cancelPush.replace("IN_CANCEL", "IN_CANCEL ")).expect(200);
    expect(await events().processPending()).toBeGreaterThan(0);
    expect(await t.db.refund.count({ where: { orderId: o.id } })).toBe(2);
    expect((await t.db.inboundEvent.findMany({ where: { source: "SHOPEE", lastError: { not: null } } }))).toHaveLength(0);
  });

  /** Refunds all 3 units of an ingested order through the service with the given status, then pushes IN_CANCEL for it. */
  async function cancelAfterAllRefunded(status: "REQUESTED" | "COMPLETED") {
    const d = await ingested();
    const o = await orderRow(d.order_sn);
    const lineId = o.items[0]!.externalLineId;
    await t.app.get(RefundsService).requestRefund({ channel: "SHOPEE", externalRefundId: `PRE-${status}`, externalOrderId: d.order_sn, status, lines: [{ externalLineId: lineId, quantity: 3, buyerAmountMyr: dec("75.00") }], raw: {} });
    api.set({ ...fixture("order_detail_in_cancel").response.order_list[0], order_sn: d.order_sn, item_list: d.item_list });
    await push(JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "IN_CANCEL" } })).expect(200);
    await events().processPending();
    return { o, refunds: await t.db.refund.findMany({ where: { orderId: o.id } }), units: (await orderRow(d.order_sn)).items[0]!.units };
  }

  it("R4.1 an IN_CANCEL while a refund is pending is rejected and writes nothing", async () => {
    const { refunds, units } = await cancelAfterAllRefunded("REQUESTED");
    expect(api.cancellations).toEqual([{ orderSn: expect.any(String), accept: false }]);
    expect(refunds.map((r) => r.externalRefundId)).toEqual(["PRE-REQUESTED"]);
    expect(units.every((u) => u.status !== "REFUNDED")).toBe(true);
  });

  it("R4.1 an IN_CANCEL for an order already fully refunded before delivery is accepted", async () => {
    const { refunds, units } = await cancelAfterAllRefunded("COMPLETED");
    expect(api.cancellations).toEqual([{ orderSn: expect.any(String), accept: true }]);
    expect(refunds.map((r) => r.externalRefundId)).toEqual(["PRE-COMPLETED"]);
    expect(units.every((u) => u.status === "REFUNDED" && u.deliveredAt === null)).toBe(true);
  });

  it("R4.1 an IN_CANCEL racing a delivery never accepts the cancellation for a delivered eSIM", async () => {
    for (let round = 0; round < 20; round++) {
      api.cancellations = [];
      const d = await ingested();
      await drain(t.app.get(PurchaseService));
      for (const u of (await orderRow(d.order_sn)).items.flatMap((i) => i.units)) {
        const key = (await t.db.purchaseAttempt.findFirstOrThrow({ where: { unitId: u.id }, orderBy: { attemptNo: "desc" } })).idempotencyKey;
        await t.http.post("/webhooks/provider").send(fake.issueWebhook(key).body).expect(200); // stored, not yet processed
      }
      api.set({ ...fixture("order_detail_in_cancel").response.order_list[0], order_sn: d.order_sn, item_list: d.item_list });
      await push(JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "IN_CANCEL", round } })).expect(200);
      await Promise.all([events().processPending(), t.app.get(ProviderEventsService).processPending()]);

      const o = await orderRow(d.order_sn);
      const units = o.items.flatMap((i) => i.units);
      const cancelRefund = await t.db.refund.findFirst({ where: { orderId: o.id, externalRefundId: `cancel:${d.order_sn}` } });
      expect(api.cancellations).toHaveLength(1);
      if (api.cancellations[0]!.accept) {
        expect(cancelRefund).not.toBeNull();
        expect(units.every((u) => u.status === "REFUNDED" && u.deliveredAt === null)).toBe(true);
      } else {
        expect(cancelRefund).toBeNull();
        expect(units.some((u) => u.deliveredAt !== null)).toBe(true);
      }
    }
  });

  it("R4.3 an order Shopee cancelled itself refunds every remaining unit, delivered ones included: QR hidden, never shipped, recorded once", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const d = await ingested();
    await drain(t.app.get(PurchaseService));
    const units = (await orderRow(d.order_sn)).items[0]!.units;
    const issue = async (unitId: string) => {
      const key = (await t.db.purchaseAttempt.findFirstOrThrow({ where: { unitId }, orderBy: { attemptNo: "desc" } })).idempotencyKey;
      await t.http.post("/webhooks/provider").send(fake.issueWebhook(key).body).expect(200);
      await t.app.get(ProviderEventsService).processPending();
    };
    // 2 of 3 delivered; the third is still waiting when Shopee cancels the unshipped order (e.g. past its ship-by date)
    for (const u of units.slice(0, 2)) await issue(u.id);
    api.set({ ...d, order_status: "CANCELLED" });
    await push(JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "CANCELLED" } })).expect(200);
    await events().processPending();

    const o = await orderRow(d.order_sn);
    expect(o.status).toBe("CANCELLED");
    expect(o.items[0]!.units.map((u) => [u.status, u.refundHold])).toEqual([["REFUNDED", true], ["REFUNDED", true], ["REFUNDED", true]]);
    const refunds = await t.db.refund.findMany({ where: { orderId: o.id }, include: { units: true } });
    expect(refunds.map((r) => ({ id: r.externalRefundId, status: r.status, amount: r.buyerRefundMyr.toFixed(2), units: r.units.length }))).toEqual([
      { id: `cancel:${d.order_sn}`, status: "COMPLETED", amount: "75.00", units: 3 },
    ]);
    expect((await t.http.get(`/orders/by-token/${o.accessToken}`).expect(200)).body.units.filter((u: { qrCode?: string }) => u.qrCode)).toEqual([]);

    // the last eSIM arrives later: stored, not delivered; nothing is shipped or answered; a repeated push records nothing more
    await issue(units[2]!.id);
    expect((await t.db.esimUnit.findUniqueOrThrow({ where: { id: units[2]!.id } })).deliveredAt).toBeNull();
    await push(JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "CANCELLED", update_time: 2 } })).expect(200);
    // an order we never stored (e.g. cancelled while unpaid) is ignored
    api.set({ ...d, order_sn: "NEVERSTORED", order_status: "CANCELLED" });
    await push(JSON.stringify({ code: 3, data: { ordersn: "NEVERSTORED", status: "CANCELLED" } })).expect(200);
    expect(await events().processPending()).toBe(2);
    expect(await t.db.refund.count()).toBe(1);
    expect([api.shipped, api.cancelledLines, api.cancellations]).toEqual([[], [], []]);
    expect(await t.db.inboundEvent.count({ where: { source: "SHOPEE", lastError: { not: null } } })).toBe(0);
  });

  it("R4.3 a delivered order Shopee cancels while its failed ship is being retried is closed and never shipped again", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    api.shipError = new ShopeeApiError("logistics.error", "no logistics channel for virtual goods");
    const d = await ingested();
    await deliverAll(d.order_sn);
    const { id } = await orderRow(d.order_sn);
    expect((await orderRow(d.order_sn)).status).toBe("RECEIVED"); // the ship failed: handed back to the completion sweep
    const cancelled = (round: number) => JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "CANCELLED", round } });

    // Shopee cancels it (past the ship-by date) while a sweep retry holds the order (claimed COMPLETED), then that retry hands it back
    api.set({ ...d, order_status: "CANCELLED" });
    await t.db.order.update({ where: { id }, data: { status: "COMPLETED" } });
    await push(cancelled(1)).expect(200);
    await events().processPending();
    await t.db.order.update({ where: { id }, data: { status: "RECEIVED" } });
    expect((await t.db.refund.findMany({ where: { orderId: id }, include: { units: true } })).map((r) => r.units.length)).toEqual([3]);

    // the next push or poll of the cancelled order closes it, though nothing is left to refund
    await push(cancelled(2)).expect(200);
    await events().processPending();
    expect((await orderRow(d.order_sn)).status).toBe("CANCELLED");
    api.shipError = undefined;
    expect(await t.app.get(DeliveryService).completePending()).toBe(0);
    expect(api.shipped).toEqual([]);
  });

  it("R4.1 IN_CANCEL after a delivery is rejected and refunds nothing (D9)", async () => {
    const d = await ingested();
    await deliverAll(d.order_sn);
    api.set({ ...fixture("order_detail_in_cancel").response.order_list[0], order_sn: d.order_sn, item_list: d.item_list });
    await push(JSON.stringify({ code: 3, data: { ordersn: d.order_sn, status: "IN_CANCEL" } })).expect(200);
    await events().processPending();
    expect(api.cancellations).toEqual([{ orderSn: d.order_sn, accept: false }]);
    expect(await t.db.refund.count()).toBe(0);
  });

  it("R5.1 a COMPLETED order stores its escrow as a final settlement line, updated in place", async () => {
    const d = await ingested();
    const escrow = fixture("escrow_completed").response;
    escrow.order_sn = d.order_sn;
    api.escrows.set(d.order_sn, escrow);
    api.set({ ...d, order_status: "COMPLETED" });
    await push(JSON.stringify(pushBody("push_order", d.order_sn))).expect(200); // same bytes as the READY_TO_SHIP push: deduped, so poll instead
    const res = await t.app.get(ShopeePollService).poll(new Date(d.update_time! * 1000 - 1000), new Date(d.update_time! * 1000 + 1000));
    expect(res.failed).toBe(0);
    let lines = await t.db.settlementLine.findMany();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ source: "SHOPEE_ESCROW", externalRef: `escrow:${d.order_sn}`, final: true });
    expect(lines[0]!.amountMyr.toFixed(2)).toBe("64.25");

    // a later correction updates the same line
    escrow.order_income.escrow_amount_after_adjustment = 60.1;
    await t.app.get(ShopeePollService).poll(new Date(d.update_time! * 1000 - 1000), new Date(d.update_time! * 1000 + 1000));
    lines = await t.db.settlementLine.findMany();
    expect(lines).toHaveLength(1);
    expect(lines[0]!.amountMyr.toFixed(2)).toBe("60.10");
  });

  it("R5.1 settlement lines of an unknown order are skipped", async () => {
    const line = mapShopeeEscrow(fixture("escrow_completed").response, "NO-SUCH-ORDER", "COMPLETED");
    expect(await upsertSettlementLines(t.db, [line])).toBe(0);
    expect(await t.db.settlementLine.count()).toBe(0);
  });

  it("R2.3 update_price failure list leaves those SKUs pending", async () => {
    await publishAll(t);
    const victim = await t.db.variation.findFirstOrThrow({ where: { channel: "SHOPEE" }, orderBy: { id: "asc" } });
    api.priceFailures.set(victim.externalSkuId!, "price exceeds 7x of the lowest price");
    const { pushed, failed } = await t.app.get(PricePushService).pushPendingPrices();
    expect(failed).toBe(1);
    const total = await t.db.variation.count({ where: { channel: "SHOPEE" } });
    const lazada = await t.db.variation.count({ where: { channel: "LAZADA" } }); // pushed through the (fake) Lazada gateway in the same sweep
    expect(pushed).toBe(total - 1 + lazada);

    const after = await t.db.variation.findUniqueOrThrow({ where: { id: victim.id } });
    expect(after.pushError).toBe("price exceeds 7x of the lowest price");
    expect(after.pushedPriceMyr?.toFixed(2) ?? null).not.toBe(after.priceMyr.toFixed(2));
    const others = await t.db.variation.findMany({ where: { channel: "SHOPEE", id: { not: victim.id } } });
    expect(others.every((v) => v.pushedPriceMyr?.toFixed(2) === v.priceMyr.toFixed(2))).toBe(true);
    // one call per listing, ≤50 models, 2-dp strings keyed by model id
    const listings = await t.db.listing.count({ where: { channel: "SHOPEE" } });
    expect(api.priceCalls).toHaveLength(listings);
    for (const c of api.priceCalls) {
      expect(c.prices.length).toBeLessThanOrEqual(50);
      for (const p of c.prices) expect(p.price).toMatch(/^\d+\.\d{2}$/);
    }
    expect(api.priceCalls.flatMap((c) => c.prices.map((p) => p.modelId))).toContain(victim.externalSkuId);
  });

  describe("gateway", () => {
    const gateway = () => t.app.get(ShopeeGateway);
    const order3 = (sn: string) => ({ ...detailFrom("order_detail_ready", "SKU-A"), order_sn: sn });

    it("R3.1 ship ships the order without cancelling anything", async () => {
      await gateway().ship({ externalOrderId: "S1", fulfilledLineIds: ["333:222"] });
      expect(api.shipped).toEqual(["S1"]);
      expect(api.cancelledLines).toEqual([]);
    });

    it("R3.1 cancelLines cancels each line's quantity, with ids from a fresh order detail, and never ships", async () => {
      const d = order3("S2");
      d.item_list!.push({ item_id: 444, model_id: 555, model_sku: "SKU-B", model_quantity_purchased: 2, model_discounted_price: 10, order_item_id: 666 });
      api.set(d);
      await gateway().cancelLines({ externalOrderId: "S2", lines: [{ externalLineId: "666:555", quantity: 2 }] });
      expect(api.cancelledLines).toEqual([{ orderSn: "S2", lines: [{ itemId: "444", modelId: "555", quantity: 2 }] }]);
      expect(api.shipped).toEqual([]);
    });

    it("R3.1 cancelLines cancels only the given quantity of a partly delivered line", async () => {
      api.set(order3("S9"));
      await gateway().cancelLines({ externalOrderId: "S9", lines: [{ externalLineId: "333:222", quantity: 1 }] });
      expect(api.cancelledLines).toEqual([{ orderSn: "S9", lines: [{ itemId: "111", modelId: "222", quantity: 1 }] }]);
    });

    it("R3.1 cancelLines and ship are idempotent: already-cancelled and already-shipped count as done", async () => {
      api.set(order3("S4"));
      api.cancelOrderLines = async () => {
        throw new ShopeeApiError("order.order_status_error", "order already cancelled");
      };
      await gateway().cancelLines({ externalOrderId: "S4", lines: [{ externalLineId: "333:222", quantity: 3 }] });

      api.shipError = new ShopeeApiError("logistics.order_status_error", "order is not ready to ship");
      api.set({ ...order3("S5"), order_status: "SHIPPED" });
      await gateway().ship({ externalOrderId: "S5", fulfilledLineIds: ["333:222"] });

      // a ship error on an order that is not shipped stays an error, so the sweep retries
      api.set({ ...order3("S6"), order_status: "CANCELLED" });
      await expect(gateway().ship({ externalOrderId: "S6", fulfilledLineIds: ["333:222"] })).rejects.toBeInstanceOf(ShopeeApiError);
    });

    it("R3.1 answerCancellation maps to handle_buyer_cancellation", async () => {
      await gateway().answerCancellation({ externalOrderId: "S7" }, true);
      await gateway().answerCancellation({ externalOrderId: "S8" }, false);
      expect(api.cancellations).toEqual([{ orderSn: "S7", accept: true }, { orderSn: "S8", accept: false }]);
    });

    it("R2.3 pushPrices reports unpublished listings and SKUs without an external id as failed", async () => {
      const g = gateway();
      expect(await g.pushPrices({ id: "l", externalItemId: null }, [{ productCode: "A", externalSkuId: "1", priceMyr: dec("1") }])).toEqual({ ok: [], failed: [{ productCode: "A", reason: "LISTING_NOT_PUBLISHED" }] });
      expect(await g.pushPrices({ id: "l", externalItemId: "9" }, [{ productCode: "A", externalSkuId: null, priceMyr: dec("1") }])).toEqual({ ok: [], failed: [{ productCode: "A", reason: "NO_EXTERNAL_SKU_ID" }] });
      expect(api.priceCalls).toEqual([]);
    });

    it("R3.1 an order is marked fulfilled on Shopee when its last unit is delivered", async () => {
      const d = await ingested();
      await deliverAll(d.order_sn);
      expect((await orderRow(d.order_sn)).status).toBe("COMPLETED");
      expect(api.shipped).toEqual([d.order_sn]);
    });

    /** The ingested quantity-3 line with its first unit failed for good (4013) and the other two delivered. */
    async function twoDeliveredOneFailed() {
      const d = await ingested();
      fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
      await drain(t.app.get(PurchaseService));
      const units = (await orderRow(d.order_sn)).items.flatMap((i) => i.units);
      expect(units.map((u) => u.status).sort()).toEqual(["AWAITING_ISSUE", "AWAITING_ISSUE", "FAILED"]);
      for (const u of units.filter((x) => x.status !== "FAILED")) {
        const key = (await t.db.purchaseAttempt.findFirstOrThrow({ where: { unitId: u.id }, orderBy: { attemptNo: "desc" } })).idempotencyKey;
        await t.http.post("/webhooks/provider").send(fake.issueWebhook(key).body).expect(200);
      }
      await t.app.get(ProviderEventsService).processPending();
      return d;
    }
    const cancelledQuantity = async (sn: string) => (await orderRow(sn)).items[0]!.cancelledQuantity;

    it("R4.1 a Shopee partial cancel is sent once even if shipping keeps failing", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
      const ship = api.shipOrder.bind(api);
      let outages = 2;
      api.shipOrder = async (sn) => {
        if (outages-- > 0) throw new Error("shopee unavailable");
        return ship(sn);
      };

      // attempt 1 (the last delivery): the failed unit is cancelled, then the ship fails and the order is handed back
      const d = await twoDeliveredOneFailed();
      expect((await orderRow(d.order_sn)).status).toBe("RECEIVED");
      expect(api.cancelledLines).toHaveLength(1);

      // attempts 2 and 3 (completion sweeps) only re-ship: the recorded cancel is never sent again
      expect(await t.app.get(DeliveryService).completePending()).toBe(0);
      expect(await t.app.get(DeliveryService).completePending()).toBe(1);
      expect(api.cancelledLines).toEqual([{ orderSn: d.order_sn, lines: [{ itemId: "111", modelId: "222", quantity: 1 }] }]);
      expect(await cancelledQuantity(d.order_sn)).toBe(1);
      expect(api.shipped).toEqual([d.order_sn]);
      expect((await orderRow(d.order_sn)).status).toBe("PARTIALLY_FAILED");
      expect(await t.app.get(DeliveryService).completePending()).toBe(0); // done: nothing more is sent
      expect(api.cancelledLines).toHaveLength(1);
      expect(api.shipped).toHaveLength(1);
    });

    it("R4.1 a failed cancel is retried and nothing is recorded until it succeeds", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
      const cancel = api.cancelOrderLines.bind(api);
      let outages = 1;
      api.cancelOrderLines = async (sn, lines) => {
        if (outages-- > 0) throw new Error("shopee unavailable");
        return cancel(sn, lines);
      };

      // the cancel fails: nothing recorded, nothing shipped, the order is handed back
      const d = await twoDeliveredOneFailed();
      expect((await orderRow(d.order_sn)).status).toBe("RECEIVED");
      expect(await cancelledQuantity(d.order_sn)).toBe(0);
      expect([api.cancelledLines, api.shipped]).toEqual([[], []]);

      // the sweep retries: the failed quantity is cancelled and recorded, then the order is shipped
      expect(await t.app.get(DeliveryService).completePending()).toBe(1);
      expect(api.cancelledLines).toEqual([{ orderSn: d.order_sn, lines: [{ itemId: "111", modelId: "222", quantity: 1 }] }]);
      expect(await cancelledQuantity(d.order_sn)).toBe(1);
      expect(api.shipped).toEqual([d.order_sn]);
      expect((await orderRow(d.order_sn)).status).toBe("PARTIALLY_FAILED");
    });
  });
});

