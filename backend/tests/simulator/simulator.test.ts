import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { LazadaEventsService } from "../../src/channels/lazada/lazada-events.service.js";
import { ShopeeEventsService } from "../../src/channels/shopee/shopee-events.service.js";
import { ProviderEventsService } from "../../src/issuance/provider-events.service.js";
import { dec, round2 } from "../../src/common/money.js";
import { ProfitService } from "../../src/profit/profit.service.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import { PricePushService } from "../../src/pricing/price-push.service.js";
import { PricingService } from "../../src/pricing/pricing.service.js";
import { MockProviderClient } from "../../src/provider/mock-provider.client.js";
import { MockMarketplaceStore } from "../../src/simulator/mock-marketplace.store.js";
import { createTestApp, TEST_ADMIN_KEY, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { drain, mappedCodes } from "../support/factories.js";
import { FakeProvider, FAKE_PROVIDER_SECRET } from "../support/fake-provider.js";
import { RecordingNotifier } from "../support/recording-notifier.js";

let t: TestApp;
afterEach(() => vi.restoreAllMocks());
afterAll(() => t?.close());

const sim = (path: string, body: object = {}) => t.http.post(`/admin/simulate/${path}`).set("x-admin-key", TEST_ADMIN_KEY).send(body);
const shopeeEvents = () => t.app.get(ShopeeEventsService);
const orderRow = (channel: "SHOPEE" | "LAZADA", id: string) =>
  t.db.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel, externalOrderId: id } }, include: { items: { include: { units: true } } } });

async function boot(over: Parameters<typeof createTestApp>[0] = {}) {
  await t?.close();
  t = await createTestApp({ simulator: true, provider: new FakeProvider(), ...over });
  await resetDb(t.db);
  await runSeed(t.db);
}

describe("simulator", () => {
  beforeEach(() => boot());

  it("R3.3 simulated Shopee order pushed twice creates one order", async () => {
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const res = await sim("shopee/order", { productCode: code, quantity: 2 }).expect(201);
    const { orderSn } = res.body as { orderSn: string };
    expect(orderSn).toBeTruthy();
    await sim("shopee/push-again", { orderSn }).expect(201);

    const pushes = await t.db.inboundEvent.findMany({ where: { source: "SHOPEE" } });
    expect(pushes).toHaveLength(1); // the retry is byte-identical, so the inbox dedupes it
    expect(pushes[0]!.signatureValid).toBe(true);
    expect(await shopeeEvents().processPending()).toBe(1);
    expect(await t.db.order.count({ where: { channel: "SHOPEE", externalOrderId: orderSn } })).toBe(1);
    const o = await orderRow("SHOPEE", orderSn);
    expect(o.items).toHaveLength(1);
    expect(o.items[0]!.units).toHaveLength(2);
    // the listing got mock marketplace ids so the order line resolves
    const v = await t.db.variation.findFirstOrThrow({ where: { channel: "SHOPEE", productCode: code }, include: { listing: true } });
    expect(v.externalSkuId).toBeTruthy();
    expect(v.listing.externalItemId).toBeTruthy();
    expect(o.items[0]!.externalLineId.endsWith(`:${v.externalSkuId}`)).toBe(true);
  });

  it("R5.1 a simulated Shopee completion yields final escrow revenue", async () => {
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const { orderSn } = (await sim("shopee/order", { productCode: code, quantity: 2 }).expect(201)).body as { orderSn: string };
    await shopeeEvents().processPending();
    const o = await orderRow("SHOPEE", orderSn);
    const { escrowAmount } = (await sim("shopee/complete", { orderSn }).expect(201)).body as { escrowAmount: string };
    await shopeeEvents().processPending();
    const paid = o.items[0]!.unitPriceMyr.times(2);
    const fee = (r: string) => round2(paid.times(r));
    expect(escrowAmount).toBe(paid.minus(fee("0.03")).minus(fee("0.02")).minus(fee("0.01")).toFixed(2));
    const line = await t.db.settlementLine.findFirstOrThrow({ where: { orderId: o.id } });
    expect(line).toMatchObject({ source: "SHOPEE_ESCROW", final: true });
    expect(line.amountMyr.toFixed(2)).toBe(escrowAmount);
    const profit = await t.app.get(ProfitService).computeOrderProfit(o.id);
    expect(profit.revenueFinal).toBe(true);
    expect(profit).toMatchObject({ revenueMyr: escrowAmount, revenueSource: "shopee.escrow_amount_after_adjustment" });
  });

  it("R5.1 a simulated Lazada settlement yields final finance revenue", async () => {
    const [code] = await mappedCodes(t.db, "LAZADA", 1);
    const { orderId } = (await sim("lazada/order", { productCode: code, quantity: 3 }).expect(201)).body as { orderId: string };
    await t.app.get(LazadaEventsService).processPending();
    const o = await orderRow("LAZADA", orderId);
    const res = (await sim("lazada/settle", { orderId }).expect(201)).body as { financeRows: number; stored: number };
    expect(res).toMatchObject({ financeRows: 9, stored: 9 });
    const lines = await t.db.settlementLine.findMany({ where: { orderId: o.id } });
    expect(lines).toHaveLength(9);
    expect(lines.every((l) => l.source === "LAZADA_FINANCE" && l.final)).toBe(true);
    const unit = o.items[0]!.unitPriceMyr;
    const expected = unit.minus(round2(unit.times("0.04"))).minus(round2(unit.times("0.02"))).times(3).toFixed(2); // per item: price − 4% commission − 2% payment fee
    const sum = lines.reduce((acc, l) => acc.plus(l.amountMyr), dec(0));
    expect(sum.toFixed(2)).toBe(expected);
    const profit = await t.app.get(ProfitService).computeOrderProfit(o.id);
    expect(profit).toMatchObject({ revenueFinal: true, revenueMyr: expected, revenueSource: "lazada.finance.transaction_details" });
    await sim("lazada/settle", { orderId }).expect(201); // twice: still 9 rows
    expect(await t.db.settlementLine.count({ where: { orderId: o.id } })).toBe(9);
  });

  it("R5.1 a simulated Shopee escrow nets out an earlier return, so a returned order's revenue is not overstated", async () => {
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const { orderSn } = (await sim("shopee/order", { productCode: code, quantity: 2 }).expect(201)).body as { orderSn: string };
    await shopeeEvents().processPending();
    await sim("shopee/return", { orderSn, quantity: 1 }).expect(201);
    await shopeeEvents().processPending();
    const o = await orderRow("SHOPEE", orderSn);
    const unit = o.items[0]!.unitPriceMyr;
    const res = (await sim("shopee/complete", { orderSn }).expect(201)).body as { escrowAmount: string; refundedMyr: string };
    await shopeeEvents().processPending();
    const fee = (r: string) => round2(unit.times(r)); // paid 2 units, 1 refunded: fees on the one Shopee keeps
    const expected = unit.minus(fee("0.03")).minus(fee("0.02")).minus(fee("0.01")).toFixed(2);
    expect(res).toMatchObject({ refundedMyr: unit.toFixed(2), escrowAmount: expected });
    const profit = await t.app.get(ProfitService).computeOrderProfit(o.id);
    expect(profit).toMatchObject({ revenueFinal: true, revenueMyr: expected, buyerRefundsMyr: unit.toFixed(2) });
  });

  it("R5.1 simulated Lazada finance reverses refunded items: a completed reverse and a requested return the admin completed", async () => {
    const [code] = await mappedCodes(t.db, "LAZADA", 1);
    const { orderId } = (await sim("lazada/order", { productCode: code, quantity: 3 }).expect(201)).body as { orderId: string };
    const lazada = t.app.get(LazadaEventsService);
    await lazada.processPending();
    const o = await orderRow("LAZADA", orderId);
    const [a, b] = o.items.map((i) => i.externalLineId);
    await sim("lazada/reverse", { orderId, orderItemIds: [a] }).expect(201); // Lazada already refunded it
    const requested = (await sim("lazada/reverse", { orderId, orderItemIds: [b], completed: false }).expect(201)).body as { reverseOrderId: string };
    await lazada.processPending();
    const refund = await t.db.refund.findUniqueOrThrow({ where: { channel_externalRefundId: { channel: "LAZADA", externalRefundId: requested.reverseOrderId } } });
    expect(refund.status).toBe("REQUESTED");
    await t.http.post(`/admin/refunds/${refund.id}/complete`).set("x-admin-key", TEST_ADMIN_KEY).send({}).expect(200);

    expect(((await sim("lazada/settle", { orderId }).expect(201)).body as { financeRows: number }).financeRows).toBe(15); // 3 × 3 + 2 refunded × 3 reversal rows
    await sim("lazada/settle", { orderId }).expect(201);
    const lines = await t.db.settlementLine.findMany({ where: { orderId: o.id } });
    expect(lines).toHaveLength(15);
    const unit = o.items[0]!.unitPriceMyr;
    const kept = unit.minus(round2(unit.times("0.04"))).minus(round2(unit.times("0.02"))).toFixed(2); // only the third item is paid out
    expect(lines.reduce((acc, l) => acc.plus(l.amountMyr), dec(0)).toFixed(2)).toBe(kept);
    const profit = await t.app.get(ProfitService).computeOrderProfit(o.id);
    expect(profit).toMatchObject({ revenueFinal: true, revenueMyr: kept, buyerRefundsMyr: unit.times(2).toFixed(2) });
  });

  it("R3.1 simulated Lazada qty-3 order creates 3 items and 3 purchases", async () => {
    const [code] = await mappedCodes(t.db, "LAZADA", 1);
    const { orderId } = (await sim("lazada/order", { productCode: code, quantity: 3 }).expect(201)).body as { orderId: string };
    expect(await t.app.get(LazadaEventsService).processPending()).toBe(1);
    const o = await orderRow("LAZADA", orderId);
    expect(o.items).toHaveLength(3);
    expect(o.items.every((i) => i.quantity === 1 && i.units.length === 1)).toBe(true);
    await drain(t.app.get(PurchaseService));
    expect(await t.db.purchaseAttempt.count({ where: { unit: { orderItem: { orderId: o.id } } } })).toBe(3);
  });

  it("R4.1 simulated Shopee return of 1 unit refunds 1 unit", async () => {
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const { orderSn } = (await sim("shopee/order", { productCode: code, quantity: 2 }).expect(201)).body as { orderSn: string };
    await shopeeEvents().processPending();
    await sim("shopee/return", { orderSn, quantity: 1 }).expect(201);
    await shopeeEvents().processPending();
    const o = await orderRow("SHOPEE", orderSn);
    const refunds = await t.db.refund.findMany({ where: { orderId: o.id }, include: { units: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ status: "COMPLETED" });
    expect(refunds[0]!.units).toHaveLength(1);
    expect(o.items[0]!.units.filter((u) => u.status === "REFUNDED")).toHaveLength(1);
  });

  it("R4.1 simulated Lazada reverse of 1 of 3 items refunds 1 unit", async () => {
    const [code] = await mappedCodes(t.db, "LAZADA", 1);
    const { orderId } = (await sim("lazada/order", { productCode: code, quantity: 3 }).expect(201)).body as { orderId: string };
    await t.app.get(LazadaEventsService).processPending();
    const o = await orderRow("LAZADA", orderId);
    await sim("lazada/reverse", { orderId, orderItemIds: [o.items[0]!.externalLineId] }).expect(201);
    await t.app.get(LazadaEventsService).processPending();
    const refunds = await t.db.refund.findMany({ where: { orderId: o.id }, include: { units: true } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.units).toHaveLength(1);
  });

  it("R3.1 simulated Shopee cancellation of an undelivered order is accepted and refunds every unit", async () => {
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const { orderSn } = (await sim("shopee/order", { productCode: code, quantity: 2 }).expect(201)).body as { orderSn: string };
    await shopeeEvents().processPending();
    await sim("shopee/cancel", { orderSn }).expect(201);
    await shopeeEvents().processPending();
    const o = await orderRow("SHOPEE", orderSn);
    expect(o.items[0]!.units.every((u) => u.status === "REFUNDED")).toBe(true);
    expect(t.app.get(MockMarketplaceStore).shopeeOrders.get(orderSn)!.order_status).toBe("CANCELLED");
  });

  it("R2.3 publish assigns mock ids, sets listings LIVE, and an override is pushed through the mock API", async () => {
    for (const channel of ["SHOPEE", "LAZADA"] as const) {
      await sim("publish", { channel }).expect(201);
      expect(await t.db.listing.count({ where: { channel, status: { not: "LIVE" } } })).toBe(0);
      expect(await t.db.listing.count({ where: { channel, externalItemId: null } })).toBe(0);
      expect(await t.db.variation.count({ where: { channel, externalSkuId: null } })).toBe(0);
    }
    const l = await t.db.listing.findFirstOrThrow({ where: { channel: "SHOPEE" }, include: { variations: { orderBy: { priceMyr: "asc" } } } });
    const v = l.variations[0]!;
    await t.app.get(PricingService).setPriceOverride(v.id, v.priceMyr.plus("0.10").toFixed(2));
    const lz = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA" } });
    await t.app.get(PricingService).setPriceOverride(lz.id, lz.priceMyr.plus("1").toFixed(2));

    const total = await t.db.variation.count({ where: { channel: { in: ["SHOPEE", "LAZADA"] } } });
    expect(await t.app.get(PricePushService).pushPendingPrices()).toEqual({ pushed: total, failed: 0 });
    const store = t.app.get(MockMarketplaceStore);
    expect(store.shopeePrices.get(`${l.externalItemId}:${v.externalSkuId}`)).toBe(v.priceMyr.plus("0.10").toFixed(2));
    expect(store.lazadaPrices.get(lz.productCode)).toBe(lz.priceMyr.plus("1").toFixed(2));
  });

  it("R3.1 simulator routes are 404 when SIMULATOR_ENABLED=false and 401 without the admin key", async () => {
    await t.http.post("/admin/simulate/shopee/order").send({}).expect(401);
    await t.http.post("/admin/simulate/shopee/order").set("x-admin-key", "wrong-key-0123456789").send({}).expect(401);
    await sim("shopee/order", { productCode: "NOPE-NOT-A-CODE", quantity: 1 }).expect(404); // enabled: unknown product code

    await t.close();
    t = await createTestApp(); // SIMULATOR_ENABLED=false
    await sim("shopee/order", { productCode: "X", quantity: 1 }).expect(404);
    await sim("provider/fail-next", { code: null }).expect(404);
    await t.http.post("/admin/simulate/publish").send({ channel: "SHOPEE" }).expect(404);
  });
});

describe("simulator with the mock provider", () => {
  it("R3.4 replaying the last provider webhook delivers nothing new", async () => {
    const notifier = new RecordingNotifier();
    const mock = new MockProviderClient({ webhookSecret: FAKE_PROVIDER_SECRET, webhookTarget: "http://unused.invalid/webhooks/provider", mockDelayMs: 0 }, undefined, async (_url, body) => {
      await t.http.post("/webhooks/provider").set("content-type", "application/json").send(body);
    });
    await boot({ provider: mock, notifier });
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const { orderSn } = (await sim("shopee/order", { productCode: code, quantity: 1 }).expect(201)).body as { orderSn: string };
    await shopeeEvents().processPending();
    await drain(t.app.get(PurchaseService));
    await vi.waitFor(async () => expect(await t.db.inboundEvent.count({ where: { source: "PROVIDER" } })).toBe(1));
    await t.app.get(ProviderEventsService).processPending();
    const o = await orderRow("SHOPEE", orderSn);
    expect((await orderRow("SHOPEE", orderSn)).items[0]!.units.map((u) => u.status)).toEqual(["DELIVERED"]);
    expect(notifier.sent).toHaveLength(1);

    const replay = await sim("provider/replay-last-webhook").expect(201);
    expect(await t.db.inboundEvent.count({ where: { source: "PROVIDER" } })).toBe(1);
    expect(await t.app.get(ProviderEventsService).processPending()).toBe(0);
    expect(notifier.sent).toHaveLength(1);
    const [unit] = await t.db.esimUnit.findMany({ where: { orderItem: { orderId: o.id } }, include: { attempts: true } });
    expect(unit!.status).toBe("DELIVERED");
    // which webhook was replayed: its type, the key's last 8 characters and the provider order number; never the eSIM or the full key
    expect(replay.body).toEqual({ status: 200, eventType: 1, idempotencyKeyTail: unit!.attempts[0]!.idempotencyKey.slice(-8), orderNo: unit!.providerOrderNo });
    for (const secret of [unit!.qrCode!, unit!.iccid!, unit!.attempts[0]!.idempotencyKey]) expect(replay.text).not.toContain(secret);

    // the last webhook is now a usage event (eventType 5): no key, the order number from its entry
    await sim("provider/usage", { unitId: unit!.id, orderStatus: "INUSE" }).expect(201);
    expect((await sim("provider/replay-last-webhook").expect(201)).body).toEqual({ status: 200, eventType: 5, idempotencyKeyTail: null, orderNo: unit!.providerOrderNo });
  });

  it("R3.2 fail-next makes the next provider order fail with the given code", async () => {
    const mock = new MockProviderClient({ webhookSecret: FAKE_PROVIDER_SECRET, webhookTarget: "http://unused.invalid/webhooks/provider", mockDelayMs: 0 }, undefined, async (_url, body) => {
      await t.http.post("/webhooks/provider").set("content-type", "application/json").send(body);
    });
    await boot({ provider: mock });
    await sim("provider/fail-next", { code: "4013" }).expect(201);
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    await sim("shopee/order", { productCode: code, quantity: 1 }).expect(201);
    await shopeeEvents().processPending();
    await drain(t.app.get(PurchaseService));
    await vi.waitFor(async () => expect(await t.db.inboundEvent.count({ where: { source: "PROVIDER" } })).toBe(1));
    const ev = await t.db.inboundEvent.findFirstOrThrow({ where: { source: "PROVIDER" } });
    expect((ev.payload as { code: string }).code).toBe("4013");
  });

  it("R3.4 fail-next with count 3 exhausts the retries and the unit fails", async () => {
    const mock = new MockProviderClient({ webhookSecret: FAKE_PROVIDER_SECRET, webhookTarget: "http://unused.invalid/webhooks/provider", mockDelayMs: 0 }, undefined, async (_url, body) => {
      await t.http.post("/webhooks/provider").set("content-type", "application/json").send(body);
    });
    await boot({ provider: mock });
    expect((await sim("provider/fail-next", { code: "5044", count: 3 }).expect(201)).body).toEqual({ failNext: "5044", count: 3 });
    await sim("provider/fail-next", { code: "5044", count: 0 }).expect(400);
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const { orderSn } = (await sim("shopee/order", { productCode: code, quantity: 1 }).expect(201)).body as { orderSn: string };
    await shopeeEvents().processPending();
    await drain(t.app.get(PurchaseService));
    const events = t.app.get(ProviderEventsService);
    await vi.waitFor(async () => {
      await events.processPending();
      await drain(t.app.get(PurchaseService));
      const o = await orderRow("SHOPEE", orderSn);
      expect(o.items[0]!.units[0]!.status).toBe("FAILED");
    }, { timeout: 8000 });
    const attempts = await t.db.purchaseAttempt.findMany({ where: { unit: { orderItem: { order: { externalOrderId: orderSn } } } }, orderBy: { attemptNo: "asc" } });
    expect(attempts.map((a) => [a.status, a.errorCode])).toEqual([["FAILED", "5044"], ["FAILED", "5044"], ["FAILED", "5044"]]);
  });

  it("R3.4 replay and fail-next answer 409 when the provider is not the mock", async () => {
    await boot();
    await sim("provider/replay-last-webhook").expect(409);
    await sim("provider/fail-next", { code: "4013" }).expect(409);
  });
});
