import { Logger } from "@nestjs/common";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { LazadaEventsService } from "../../src/channels/lazada/lazada-events.service.js";
import { ShopeeEventsService } from "../../src/channels/shopee/shopee-events.service.js";
import { APP_CONFIG, BUYER_NOTIFIER } from "../../src/common/tokens.js";
import type { AppConfig } from "../../src/config/app-config.js";
import { ConsoleNotifier } from "../../src/delivery/notifier.js";
import { ProviderEventsService } from "../../src/issuance/provider-events.service.js";
import { ReconcileService } from "../../src/issuance/reconcile.service.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import { MockProviderClient } from "../../src/provider/mock-provider.client.js";
import { MockMarketplaceStore } from "../../src/simulator/mock-marketplace.store.js";
import { createTestApp, TEST_ADMIN_KEY, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { drain, mappedCodes } from "../support/factories.js";
import { FAKE_PROVIDER_SECRET, FakeProvider } from "../support/fake-provider.js";

let t: TestApp;
let mock: MockProviderClient;
let now: Date;
afterEach(() => vi.restoreAllMocks());
afterAll(() => t?.close());

const sim = (path: string, body: object = {}) => t.http.post(`/admin/simulate/${path}`).set("x-admin-key", TEST_ADMIN_KEY).send(body);
const adminGet = (path: string) => t.http.get(path).set("x-admin-key", TEST_ADMIN_KEY);
const adminPost = (path: string, body: object = {}) => t.http.post(path).set("x-admin-key", TEST_ADMIN_KEY).send(body);
const shopeeEvents = () => t.app.get(ShopeeEventsService).processPending();
const lazadaEvents = () => t.app.get(LazadaEventsService).processPending();
const providerEvents = () => t.app.get(ProviderEventsService).processPending();
const unitsOf = (orderId: string) => t.db.esimUnit.findMany({ where: { orderItem: { orderId } }, orderBy: [{ orderItem: { externalLineId: "asc" } }, { unitIndex: "asc" }] });
const orderOf = (channel: "SHOPEE" | "LAZADA" | "WEBSITE", externalOrderId: string) =>
  t.db.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel, externalOrderId } } });

/**
 * A seeded app with the simulator on and the in-process mock provider (its signed webhooks are posted into this app, at once).
 * No notifier override: the demo buyer inbox is the one bound. `now` is the app clock.
 */
async function boot(over: Parameters<typeof createTestApp>[0] = {}) {
  await t?.close();
  now = new Date();
  mock = new MockProviderClient({ webhookSecret: FAKE_PROVIDER_SECRET, webhookTarget: "http://unused.invalid/webhooks/provider", mockDelayMs: 0 }, undefined, async (_url, body) => {
    await t.http.post("/webhooks/provider").set("content-type", "application/json").send(body);
  });
  t = await createTestApp({ simulator: true, provider: mock, clock: () => now, ...over });
  await resetDb(t.db);
  await runSeed(t.db);
}

/** A simulated Shopee order, pushed and ingested. */
async function shopeeOrder(quantity = 1) {
  const [code] = await mappedCodes(t.db, "SHOPEE", 1);
  const { orderSn } = (await sim("shopee/order", { productCode: code, quantity }).expect(201)).body as { orderSn: string };
  await shopeeEvents();
  return { orderSn, orderId: (await orderOf("SHOPEE", orderSn)).id };
}

/** A simulated Lazada order, pushed and ingested (Lazada: one order item per unit). */
async function lazadaOrder(quantity = 1) {
  const [code] = await mappedCodes(t.db, "LAZADA", 1);
  const res = (await sim("lazada/order", { productCode: code, quantity }).expect(201)).body as { orderId: string; orderItemIds: string[] };
  await lazadaEvents();
  return { ...res, dbOrderId: (await orderOf("LAZADA", res.orderId)).id };
}

/** Buys every unit of the order and waits until the mock provider's webhooks delivered them all. */
async function deliver(orderId: string) {
  await drain(t.app.get(PurchaseService));
  await vi.waitFor(
    async () => {
      await providerEvents();
      expect((await unitsOf(orderId)).map((u) => u.status).every((s) => s === "DELIVERED")).toBe(true);
    },
    { timeout: 5000 },
  );
  return unitsOf(orderId);
}

/** Marks the unit's eSIM used through the simulator (signed eventType 4/5 through the real webhook route), then processes it. */
async function usage(unitId: string, orderStatus: string, profileState?: string) {
  const res = await sim("provider/usage", { unitId, orderStatus, ...(profileState ? { profileState } : {}) }).expect(201);
  await providerEvents();
  return res.body as { status: number; profileEventStatus?: number };
}

/** Case 2 on any channel: the refund of `unitId` is COMPLETED as AFTER_USE with live usage, the plan was terminated, and the admin view shows both. */
async function expectAfterUse(unitId: string, orderStatus: string, profileStatus: string) {
  const ru = await t.db.refundUnit.findUniqueOrThrow({ where: { unitId }, include: { refund: true } });
  expect(ru.refund).toMatchObject({ status: "COMPLETED", refundCase: "AFTER_USE" });
  expect(ru.terminateResult).toBe("TERMINATED");
  expect(JSON.parse(ru.usageAtRefund!)).toEqual({ unitStatus: "DELIVERED", orderStatus, profileStatus, source: "live" });
  expect((await t.db.esimUnit.findUniqueOrThrow({ where: { id: unitId } })).status).toBe("REFUNDED");
  const unit = await t.db.esimUnit.findUniqueOrThrow({ where: { id: unitId } });
  expect((await mock.findOrders({ orderNo: unit.providerOrderNo! }))[0]!.orderStatus).toBe("TERMINATION");
  const views = (await adminGet("/admin/refunds").expect(200)).body as { id: string; refundCase: string; units: { unitId: string; terminateResult: string; usageAtRefund: unknown }[] }[];
  const view = views.find((r) => r.id === ru.refundId)!;
  expect(view.refundCase).toBe("AFTER_USE");
  expect(view.units.find((u) => u.unitId === unitId)).toMatchObject({ terminateResult: "TERMINATED", usageAtRefund: { orderStatus, source: "live" } });
}

describe("demo buyer inbox", () => {
  it("R3.4 the demo buyer inbox keeps every delivery with its order link, newest first; the log never carries the token", async () => {
    await boot();
    const log = vi.spyOn(Logger.prototype, "log").mockImplementation(() => {});
    const { orderId } = await shopeeOrder(2);
    const units = await deliver(orderId);
    const { accessToken } = await t.db.order.findUniqueOrThrow({ where: { id: orderId } });

    const res = await adminGet(`/admin/simulate/outbox?orderId=${orderId}`).expect(200);
    const messages = res.body as { at: string; channel: string; orderId: string; unitId: string; iccid: string; orderLink: string }[];
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.unitId).sort()).toEqual(units.map((u) => u.id).sort());
    for (const m of messages) {
      expect(Object.keys(m).sort()).toEqual(["at", "channel", "iccid", "orderId", "orderLink", "unitId"]);
      expect(m).toMatchObject({ channel: "SHOPEE", orderId, orderLink: `${t.app.get<AppConfig>(APP_CONFIG).publicBaseUrl}/?order=${accessToken}` });
      expect(m.iccid).toBe(units.find((u) => u.id === m.unitId)!.iccid);
    }
    expect(new Date(messages[0]!.at).getTime()).toBeGreaterThanOrEqual(new Date(messages[1]!.at).getTime());

    // a second order: newest first across orders, and the filter keeps only the asked order
    const second = await shopeeOrder(1);
    await deliver(second.orderId);
    const all = (await adminGet("/admin/simulate/outbox").expect(200)).body as { orderId: string }[];
    expect(all.map((m) => m.orderId)).toEqual([second.orderId, orderId, orderId]);
    expect((await adminGet(`/admin/simulate/outbox?orderId=${second.orderId}`).expect(200)).body).toHaveLength(1);

    expect(log.mock.calls.some((c) => String(c[0]).includes("ready"))).toBe(true); // logs like the console notifier
    expect(log.mock.calls.every((c) => !String(c[0]).includes(accessToken))).toBe(true);
  });
});

describe("after-use refunds through the real intake paths", () => {
  it("R4.1 the usage route signs eventType 4 and 5 for the unit; the unit and the mock provider's lookup show the new state", async () => {
    await boot();
    const { orderId } = await shopeeOrder(1);
    const pending = (await unitsOf(orderId))[0]!;
    await sim("provider/usage", { unitId: pending.id, orderStatus: "INUSE" }).expect(409); // no provider order yet
    await sim("provider/usage", { unitId: "00000000-0000-4000-8000-000000000000", orderStatus: "INUSE" }).expect(404);
    await sim("provider/usage", { unitId: pending.id, orderStatus: "EXPIRED" }).expect(400);
    await sim("provider/usage", { unitId: pending.id, orderStatus: "INUSE", profileState: "Deleted" }).expect(400);

    const [u] = await deliver(orderId);
    const before = await t.db.inboundEvent.count({ where: { source: "PROVIDER" } });
    expect(await usage(u!.id, "INUSE", "Enabled")).toEqual({ status: 200, profileEventStatus: 200 });
    const events = await t.db.inboundEvent.findMany({ where: { source: "PROVIDER" }, orderBy: { receivedAt: "asc" }, skip: before });
    expect(events.map((e) => [e.kind, e.signatureValid, e.processedAt !== null])).toEqual([
      ["eventType:4", true, true],
      ["eventType:5", true, true],
    ]);
    expect(await t.db.esimUnit.findUniqueOrThrow({ where: { id: u!.id } })).toMatchObject({ providerOrderStatus: "INUSE", profileState: "Enabled" });
    expect(await mock.findOrders({ orderNo: u!.providerOrderNo! })).toMatchObject([{ orderStatus: "INUSE", profileStatus: "activated" }]);

    // without a profile state only eventType 5 is sent; a later status is applied (millisecond timestamps)
    expect(await usage(u!.id, "USED")).toEqual({ status: 200 });
    expect(await t.db.esimUnit.findUniqueOrThrow({ where: { id: u!.id } })).toMatchObject({ providerOrderStatus: "USED", profileState: "Enabled" });
  });

  it("R4.1 after use on Shopee: a signed return push refunds the unit AFTER_USE and its plan is terminated", async () => {
    await boot();
    const { orderSn, orderId } = await shopeeOrder(1);
    const [u] = await deliver(orderId);
    await usage(u!.id, "INUSE", "Enabled");
    await sim("shopee/return", { orderSn, quantity: 1 }).expect(201);
    await shopeeEvents();
    await expectAfterUse(u!.id, "INUSE", "activated");
  });

  it("R4.1 after use on Lazada: a signed reverse push refunds the item AFTER_USE and its plan is terminated", async () => {
    await boot();
    const { orderId, orderItemIds, dbOrderId } = await lazadaOrder(1);
    const [u] = await deliver(dbOrderId);
    await usage(u!.id, "USED", "Installed");
    await sim("lazada/reverse", { orderId, orderItemIds }).expect(201);
    await lazadaEvents();
    await expectAfterUse(u!.id, "USED", "downloaded");
  });

  it("R4.1 after use on the website: the buyer's request, completed by an admin, refunds AFTER_USE and the plan is terminated", async () => {
    await boot();
    const [code] = await mappedCodes(t.db, "WEBSITE", 1);
    const placed = (await t.http.post("/shop/checkout").send({ externalOrderId: "WEB-AFTER-USE-1", buyer: { email: "buyer@example.com" }, items: [{ productCode: code, quantity: 1 }] }).expect(201)).body as { orderId: string; accessToken: string };
    const [u] = await deliver(placed.orderId);
    await usage(u!.id, "INUSE", "Enabled");
    const { refundId } = (await t.http.post(`/orders/by-token/${placed.accessToken}/refund-requests`).send({ externalRefundId: "WR-AFTER-USE-1", unitIds: [u!.id] }).expect(201)).body as { refundId: string };
    expect(await t.db.refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "REQUESTED", refundCase: "AFTER_USE" });
    await adminPost(`/admin/refunds/${refundId}/complete`).expect(200);
    await expectAfterUse(u!.id, "INUSE", "activated");
  });

  it("R4.1 a website refund completed after the eSIM went into use is classified AFTER_USE", async () => {
    await boot();
    const [code] = await mappedCodes(t.db, "WEBSITE", 1);
    const placed = (await t.http.post("/shop/checkout").send({ externalOrderId: "WEB-RECOMPUTE-1", buyer: { email: "buyer@example.com" }, items: [{ productCode: code, quantity: 1 }] }).expect(201)).body as { orderId: string; accessToken: string };
    const [u] = await deliver(placed.orderId);
    const { refundId } = (await t.http.post(`/orders/by-token/${placed.accessToken}/refund-requests`).send({ externalRefundId: "WR-RECOMPUTE-1", unitIds: [u!.id] }).expect(201)).body as { refundId: string };
    const requested = await t.db.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
    expect(requested).toMatchObject({ status: "REQUESTED", refundCase: "BEFORE_ACTIVATION" }); // NOTACTIVE, never installed
    expect(JSON.parse(requested.units[0]!.usageAtRefund!)).toMatchObject({ orderStatus: "NOTACTIVE", profileStatus: "nodownload" });

    await usage(u!.id, "INUSE", "Enabled"); // the buyer starts using it while the request waits
    const done = (await adminPost(`/admin/refunds/${refundId}/complete`).expect(200)).body as { refundCase: string };
    expect(done.refundCase).toBe("AFTER_USE");
    await expectAfterUse(u!.id, "INUSE", "activated");
  });
});

describe("lost webhook and bad signature", () => {
  it("R3.4 a dropped issuance webhook is recovered by reconciliation once RECONCILE_AFTER_MS has passed", async () => {
    await boot();
    expect((await sim("provider/drop-next-webhook").expect(201)).body).toEqual({ dropNextWebhook: true });
    const { orderId } = await shopeeOrder(1);
    await drain(t.app.get(PurchaseService));
    await new Promise((r) => setTimeout(r, 100)); // the mock's (dropped) webhook would have arrived by now
    expect(await t.db.inboundEvent.count({ where: { source: "PROVIDER" } })).toBe(0);
    expect((await unitsOf(orderId))[0]!.status).toBe("AWAITING_ISSUE");

    const reconcile = t.app.get(ReconcileService);
    expect(await reconcile.reconcileStaleUnits()).toBe(0); // too early
    now = new Date(now.getTime() + t.app.get<AppConfig>(APP_CONFIG).reconcileAfterMs + 1000);
    expect(await reconcile.reconcileStaleUnits()).toBe(1);
    const [u] = await unitsOf(orderId);
    expect(u).toMatchObject({ status: "DELIVERED" });
    expect(u!.qrCode).toMatch(/^LPA:1\$/);
    expect((await adminGet(`/admin/simulate/outbox?orderId=${orderId}`).expect(200)).body).toHaveLength(1);

    // only the next webhook was dropped
    const second = await shopeeOrder(1);
    await deliver(second.orderId);
    expect(await t.db.inboundEvent.count({ where: { source: "PROVIDER" } })).toBe(1);
  });

  it("P2 send-bad-signature re-posts the last provider, Shopee and Lazada payload with a corrupted signature: 401, stored as invalid, nothing processed", async () => {
    await boot();
    for (const target of ["provider", "shopee", "lazada"]) await sim("send-bad-signature", { target }).expect(409); // nothing sent yet
    await sim("send-bad-signature", { target: "email" }).expect(400);

    const { orderId } = await shopeeOrder(1);
    await deliver(orderId);
    await lazadaOrder(1);
    const orders = await t.db.order.count();
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    for (const target of ["provider", "shopee", "lazada"]) {
      expect((await sim("send-bad-signature", { target }).expect(201)).body).toEqual({ target, status: 401 });
    }
    const invalid = await t.db.inboundEvent.findMany({ where: { signatureValid: false } });
    expect(invalid.map((e) => [e.source, e.kind, e.processedAt]).sort()).toEqual([
      ["LAZADA", "invalid", null],
      ["PROVIDER", "invalid", null],
      ["SHOPEE", "invalid", null],
    ]);
    expect(await shopeeEvents()).toBe(0);
    expect(await lazadaEvents()).toBe(0);
    expect(await providerEvents()).toBe(0);
    expect(await t.db.order.count()).toBe(orders);

    // the same corrupted body again is answered 401 and deduped (one invalid row per body)
    expect((await sim("send-bad-signature", { target: "shopee" }).expect(201)).body.status).toBe(401);
    expect(await t.db.inboundEvent.count({ where: { signatureValid: false } })).toBe(3);
    expect(alert).toHaveBeenCalledTimes(4);
    expect(alert.mock.calls.every((c) => String(c[0]).startsWith("ALERT") && String(c[0]).includes("invalid signature"))).toBe(true);
  });
});

describe("cancellation variants", () => {
  it("R4.1 a Shopee order the platform cancelled is refunded in full and closed, so it is never shipped", async () => {
    await boot();
    const { orderSn, orderId } = await shopeeOrder(2);
    expect((await sim("shopee/cancelled", { orderSn }).expect(201)).body).toEqual({ orderSn, orderStatus: "CANCELLED" });
    await shopeeEvents();
    expect((await unitsOf(orderId)).map((u) => [u.status, u.refundHold])).toEqual([
      ["REFUNDED", true],
      ["REFUNDED", true],
    ]);
    const refunds = await t.db.refund.findMany({ where: { orderId }, include: { units: true } });
    expect(refunds.map((r) => [r.externalRefundId, r.status, r.units.length])).toEqual([[`cancel:${orderSn}`, "COMPLETED", 2]]);
    expect((await t.db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe("CANCELLED");
    expect(await drain(t.app.get(PurchaseService))).toBe(0); // nothing is bought for a cancelled order
  });

  it("R4.1 a Lazada buyer cancelling one of three items gets the D9 decision: accepted before delivery, that item only", async () => {
    await boot();
    const { orderId, orderItemIds, dbOrderId } = await lazadaOrder(3);
    const res = (await sim("lazada/cancel-item", { orderId, orderItemIds: [orderItemIds[1]] }).expect(201)).body as { reverseOrderId: string; requestType: string; reverseStatus: string };
    expect(res).toMatchObject({ orderId, requestType: "CANCEL", reverseStatus: "REQUEST_INITIATE" });
    await lazadaEvents();

    const store = t.app.get(MockMarketplaceStore);
    expect(store.lazadaReverses.get(res.reverseOrderId)!.reverse_status).toBe("REFUND_SUCCESS"); // our answer: accept
    expect(store.lazadaItems.get(orderId)!.map((i) => [i.status, i.need_cancel_confirm])).toEqual([
      ["pending", false],
      ["canceled", false],
      ["pending", false],
    ]);
    const units = await unitsOf(dbOrderId);
    expect(units.map((u) => u.status)).toEqual(["PENDING", "REFUNDED", "PENDING"]);
    const refunds = await t.db.refund.findMany({ where: { orderId: dbOrderId }, include: { units: true } });
    expect(refunds.map((r) => [r.externalRefundId, r.status, r.units.map((x) => x.unitId)])).toEqual([[`cancel:${res.reverseOrderId}`, "COMPLETED", [units[1]!.id]]]);
  });

  it("R4.1 a Lazada CANCEL the platform completed is recorded at once; a RETURN still requested waits for the admin", async () => {
    await boot();
    const { orderId, orderItemIds, dbOrderId } = await lazadaOrder(2);
    const cancel = (await sim("lazada/reverse", { orderId, orderItemIds: [orderItemIds[0]], requestType: "CANCEL", completed: true }).expect(201)).body as { reverseOrderId: string; reverseStatus: string };
    expect(cancel.reverseStatus).toBe("REFUND_SUCCESS");
    const ret = (await sim("lazada/reverse", { orderId, orderItemIds: [orderItemIds[1]], requestType: "RETURN", completed: false }).expect(201)).body as { reverseOrderId: string; reverseStatus: string };
    expect(ret.reverseStatus).toBe("REQUEST_INITIATE");
    await sim("lazada/reverse", { orderId, orderItemIds, requestType: "ONLY_REFUND" }).expect(400);
    await lazadaEvents();

    const refunds = await t.db.refund.findMany({ where: { orderId: dbOrderId }, orderBy: { externalRefundId: "asc" }, select: { externalRefundId: true, status: true } });
    expect(refunds).toEqual([
      { externalRefundId: ret.reverseOrderId, status: "REQUESTED" },
      { externalRefundId: `cancel:${cancel.reverseOrderId}`, status: "COMPLETED" },
    ]);
    expect(t.app.get(MockMarketplaceStore).lazadaReverses.get(ret.reverseOrderId)!.reverse_status).toBe("REQUEST_INITIATE"); // a RETURN gets no cancel answer
    expect((await unitsOf(dbOrderId)).map((u) => [u.status, u.refundHold])).toEqual([
      ["REFUNDED", true],
      ["PENDING", true],
    ]);
  });

  it("R4.3 a platform cancellation after delivery marks the fully refunded order CANCELLED", async () => {
    await boot();
    const status = async (orderId: string) => (await t.db.order.findUniqueOrThrow({ where: { id: orderId } })).status;
    const shownQrs = async (orderId: string) => {
      const { accessToken } = await t.db.order.findUniqueOrThrow({ where: { id: orderId } });
      return ((await t.http.get(`/orders/by-token/${accessToken}`).expect(200)).body.units as { qrCode?: string }[]).filter((u) => u.qrCode);
    };

    // Shopee: a delivered, shipped order that Shopee then cancels
    const s = await shopeeOrder(1);
    await deliver(s.orderId);
    expect(await status(s.orderId)).toBe("COMPLETED");
    await sim("shopee/cancelled", { orderSn: s.orderSn }).expect(201);
    await shopeeEvents();
    expect(await status(s.orderId)).toBe("CANCELLED");
    expect((await unitsOf(s.orderId)).map((u) => [u.status, u.refundHold])).toEqual([["REFUNDED", true]]);
    expect(await shownQrs(s.orderId)).toEqual([]);

    // Lazada: a completed CANCEL of one of two delivered items leaves the order COMPLETED; cancelling the other one closes it
    const l = await lazadaOrder(2);
    await deliver(l.dbOrderId);
    expect(await status(l.dbOrderId)).toBe("COMPLETED");
    await sim("lazada/reverse", { orderId: l.orderId, orderItemIds: [l.orderItemIds[0]], requestType: "CANCEL", completed: true }).expect(201);
    await lazadaEvents();
    expect(await status(l.dbOrderId)).toBe("COMPLETED");
    expect(await shownQrs(l.dbOrderId)).toHaveLength(1);
    await sim("lazada/reverse", { orderId: l.orderId, orderItemIds: [l.orderItemIds[1]], requestType: "CANCEL", completed: true }).expect(201);
    await lazadaEvents();
    expect(await status(l.dbOrderId)).toBe("CANCELLED");
    expect((await unitsOf(l.dbOrderId)).map((u) => u.status)).toEqual(["REFUNDED", "REFUNDED"]);
    expect(await shownQrs(l.dbOrderId)).toEqual([]);

    // PARTIALLY_FAILED: one unit failed for good (refunded as a provider failure, D6), the other delivered; Shopee cancels the order
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    await sim("provider/fail-next", { code: "4013", count: 1 }).expect(201);
    const p = await shopeeOrder(2);
    await drain(t.app.get(PurchaseService));
    await vi.waitFor(
      async () => {
        await providerEvents();
        expect(await status(p.orderId)).toBe("PARTIALLY_FAILED");
      },
      { timeout: 5000 },
    );
    expect(warn.mock.calls.some((c) => String(c[0]).includes("issue failed (4013)"))).toBe(true);
    await sim("shopee/cancelled", { orderSn: p.orderSn }).expect(201);
    await shopeeEvents();
    expect(await status(p.orderId)).toBe("CANCELLED");
    expect((await unitsOf(p.orderId)).map((u) => u.status).sort()).toEqual(["FAILED", "REFUNDED"]);
    const refunds = await t.db.refund.findMany({ where: { orderId: p.orderId }, select: { externalRefundId: true, status: true } });
    expect(refunds.map((r) => [r.externalRefundId.split(":")[0], r.status]).sort()).toEqual([
      ["cancel", "COMPLETED"],
      ["provider-failure", "COMPLETED"],
    ]);
    expect(await shownQrs(p.orderId)).toEqual([]);
  });
});

describe("simulator status, poll, inbound events and order detail", () => {
  it("R3.1 the simulator status reports the modes, the reconcile delay and which marketplace secrets are set", async () => {
    await boot();
    expect((await adminGet("/admin/simulate/status").expect(200)).body).toEqual({
      enabled: true,
      providerMode: "mock",
      marketplaceMode: "mock",
      reconcileAfterMs: 1_800_000,
      mockCheckoutEnabled: true,
      secretsConfigured: { shopee: true, lazada: true },
    });
    await t.http.get("/admin/simulate/status").expect(401);
  });

  it("R3.3 a Shopee order stored without a push is ingested by the poll, and polling again (or push + poll) adds nothing", async () => {
    await boot();
    const [code] = await mappedCodes(t.db, "SHOPEE", 1);
    const { orderSn, pushed } = (await sim("shopee/order", { productCode: code, quantity: 2, skipPush: true }).expect(201)).body as { orderSn: string; pushed: boolean };
    expect(pushed).toBe(false);
    expect(await t.db.inboundEvent.count({ where: { source: "SHOPEE" } })).toBe(0);
    expect(await t.db.order.count({ where: { externalOrderId: orderSn } })).toBe(0);

    expect((await sim("poll", { channel: "SHOPEE" }).expect(201)).body).toEqual({ channel: "SHOPEE", seen: 1, failed: 0 });
    const o = await t.db.order.findUniqueOrThrow({ where: { channel_externalOrderId: { channel: "SHOPEE", externalOrderId: orderSn } }, include: { items: { include: { units: true } } } });
    expect(o.items[0]!.units).toHaveLength(2);
    await sim("poll", { channel: "SHOPEE" }).expect(201);
    expect(await t.db.esimUnit.count({ where: { orderItem: { orderId: o.id } } })).toBe(2);

    const { orderId } = await lazadaOrder(2);
    expect((await sim("poll", { channel: "LAZADA" }).expect(201)).body).toMatchObject({ channel: "LAZADA", failed: 0 });
    expect(await t.db.order.count({ where: { channel: "LAZADA", externalOrderId: orderId } })).toBe(1);
    expect(await t.db.esimUnit.count({ where: { orderItem: { order: { externalOrderId: orderId } } } })).toBe(2);
    await sim("poll", { channel: "WEBSITE" }).expect(400);
  });

  it("R3.3 the inbound-event inbox lists each stored event once, newest first, without payloads; a duplicate push adds no row", async () => {
    await boot();
    const { orderSn } = await shopeeOrder(1);
    await sim("shopee/push-again", { orderSn }).expect(201);
    const { orderId } = await lazadaOrder(1);

    const res = await adminGet("/admin/inbound-events?source=SHOPEE").expect(200);
    const rows = res.body as { dedupeKeyShort: string; source: string; kind: string; signatureValid: boolean; processedAt: string | null; attempts: number }[];
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!).sort()).toEqual(["attempts", "dedupeKeyShort", "id", "kind", "kindLabel", "lastError", "processedAt", "receivedAt", "ref", "signatureValid", "source"]);
    expect(rows[0]).toMatchObject({ source: "SHOPEE", kind: "3", kindLabel: "order status", ref: orderSn, signatureValid: true, attempts: 1, lastError: null });
    expect(rows[0]!.processedAt).not.toBeNull();
    const stored = await t.db.inboundEvent.findFirstOrThrow({ where: { source: "SHOPEE" } });
    expect(rows[0]!.dedupeKeyShort).toBe(`${stored.dedupeKey.slice(0, 24)}…`);
    for (const field of ["payload", "shop_id", "update_time", "READY_TO_SHIP"]) expect(res.text).not.toContain(field); // no payload, only the order reference
    expect(res.text).not.toContain(stored.dedupeKey);

    const all = (await adminGet("/admin/inbound-events").expect(200)).body as { source: string }[];
    expect(all.map((r) => r.source)).toEqual(["LAZADA", "SHOPEE"]);
    expect((await adminGet("/admin/inbound-events?limit=1").expect(200)).body).toHaveLength(1);
    const lazada = await adminGet("/admin/inbound-events?source=LAZADA").expect(200);
    expect(lazada.body).toMatchObject([{ kind: "0", kindLabel: "order status", ref: orderId }]);
    for (const field of ["seller_id", "seller-1", "trade_order_line_id", "pending"]) expect(lazada.text).not.toContain(field);
    await adminGet("/admin/inbound-events?source=EMAIL").expect(400);
    for (const bad of ["0", "201", "x"]) await adminGet(`/admin/inbound-events?limit=${bad}`).expect(400);
    await t.http.get("/admin/inbound-events").expect(401);
  });

  it("R3.3 each inbound event shows a kind label and the business reference read from its stored payload; never the payload, the eSIM or a full key", async () => {
    await boot();
    await sim("provider/fail-next", { code: "5044", count: 1 }).expect(201);
    const { orderSn, orderId } = await shopeeOrder(1);
    await drain(t.app.get(PurchaseService));
    await vi.waitFor(
      async () => {
        await providerEvents();
        await drain(t.app.get(PurchaseService));
        expect((await unitsOf(orderId))[0]!.status).toBe("DELIVERED");
      },
      { timeout: 5000 },
    );
    await sim("shopee/return", { orderSn, quantity: 1 }).expect(201);
    const lz = await lazadaOrder(1);
    await sim("lazada/reverse", { orderId: lz.orderId, orderItemIds: lz.orderItemIds }).expect(201);
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    await sim("send-bad-signature", { target: "provider" }).expect(201);

    const res = await adminGet("/admin/inbound-events").expect(200);
    const unit = (await unitsOf(orderId))[0]!;
    const [failed, ok] = await t.db.purchaseAttempt.findMany({ where: { unitId: unit.id }, orderBy: { attemptNo: "asc" } });
    expect((res.body as { source: string; kind: string; kindLabel: string; ref: string | null }[]).map((r) => [r.source, r.kind, r.kindLabel, r.ref])).toEqual([
      ["PROVIDER", "invalid", "invalid signature", null], // an unverified payload is not read
      ["LAZADA", "10", "reverse order", lz.orderId],
      ["LAZADA", "0", "order status", lz.orderId],
      ["SHOPEE", "29", "return", orderSn],
      ["PROVIDER", "eventType:1", "eSIM issued/failed", unit.providerOrderNo],
      ["PROVIDER", "eventType:1", "eSIM issued/failed", `key …${failed!.idempotencyKey.slice(-8)}`], // a failure has no order number
      ["SHOPEE", "3", "order status", orderSn],
    ]);
    for (const secret of [unit.qrCode!, unit.iccid!, failed!.idempotencyKey, ok!.idempotencyKey, '"sign"', '"payload"']) expect(res.text).not.toContain(secret);
  });

  it("R3.2 order detail lists each unit's purchase attempts with only the key's last 8 characters, and the unit's hold reason", async () => {
    await boot();
    await sim("provider/fail-next", { code: "5044", count: 1 }).expect(201);
    const { orderId } = await shopeeOrder(1);
    await drain(t.app.get(PurchaseService));
    await vi.waitFor(
      async () => {
        await providerEvents();
        await drain(t.app.get(PurchaseService));
        expect((await unitsOf(orderId))[0]!.status).toBe("DELIVERED");
      },
      { timeout: 5000 },
    );
    const attempts = await t.db.purchaseAttempt.findMany({ where: { unit: { orderItem: { orderId } } }, orderBy: { attemptNo: "asc" } });
    expect(attempts).toHaveLength(2);

    const res = await adminGet(`/admin/orders/${orderId}`).expect(200);
    const unit = (res.body as { units: { holdReason: string | null; attempts: Record<string, unknown>[] }[] }).units[0]!;
    expect(unit).toHaveProperty("holdReason", null);
    expect(unit.attempts).toEqual(
      attempts.map((a) => ({
        attemptNo: a.attemptNo,
        idempotencyKeyTail: a.idempotencyKey.slice(-8),
        channelOrderNo: a.channelOrderNo,
        status: a.status,
        errorCode: a.errorCode,
        sendCount: a.sendCount,
        createdAt: a.createdAt.toISOString(),
      })),
    );
    expect(unit.attempts.map((a) => [a.status, a.errorCode])).toEqual([
      ["FAILED", "5044"],
      ["ACCEPTED", null],
    ]);
    const list = await adminGet("/admin/orders").expect(200);
    for (const a of attempts) {
      expect(res.text).not.toContain(a.idempotencyKey);
      expect(list.text).not.toContain(a.idempotencyKey);
    }
  });
});

describe("simulator guards", () => {
  it("R3.4 the new provider routes answer 409 when the provider is not the mock, and the outbox when another notifier is bound", async () => {
    await boot({ provider: new FakeProvider(), notifier: { sendEsim: async () => {} } });
    const { orderId } = await shopeeOrder(1);
    const [u] = await unitsOf(orderId);
    await sim("provider/usage", { unitId: u!.id, orderStatus: "INUSE" }).expect(409);
    await sim("provider/drop-next-webhook").expect(409);
    await sim("provider/cost-change", { productCode: u!.productCode, netPriceUsd: "1.00" }).expect(409);
    await sim("send-bad-signature", { target: "provider" }).expect(409);
    await adminGet("/admin/simulate/outbox").expect(409);
  });

  it("R3.1 the new simulator routes need the admin key, and the marketplace ones answer 409 unless MARKETPLACE_MODE=mock", async () => {
    await boot();
    for (const path of ["status", "outbox"]) await t.http.get(`/admin/simulate/${path}`).expect(401);
    const posts = ["provider/usage", "provider/drop-next-webhook", "provider/cost-change", "send-bad-signature", "shopee/cancelled", "lazada/cancel-item", "lazada/reverse", "poll"];
    for (const path of posts) await t.http.post(`/admin/simulate/${path}`).send({}).expect(401);

    const { orderSn } = await shopeeOrder(1);
    const { orderId, orderItemIds } = await lazadaOrder(1);
    t.app.get<AppConfig>(APP_CONFIG).marketplaceMode = "http"; // the controller reads the injected config object
    const conflicts: [string, object][] = [
      ["poll", { channel: "SHOPEE" }],
      ["send-bad-signature", { target: "shopee" }],
      ["send-bad-signature", { target: "lazada" }],
      ["shopee/cancelled", { orderSn }],
      ["lazada/cancel-item", { orderId, orderItemIds }],
      ["lazada/reverse", { orderId, orderItemIds, requestType: "CANCEL", completed: true }],
    ];
    for (const [path, body] of conflicts) expect((await sim(path, body).expect(409)).body.message).toContain("MARKETPLACE_MODE is not mock");
    expect(await t.db.inboundEvent.count({ where: { source: { in: ["SHOPEE", "LAZADA"] } } })).toBe(2); // nothing more was pushed
  });

  it("R3.1 every new simulator route is 404 when SIMULATOR_ENABLED=false, and the production notifier is the console one", async () => {
    await t?.close();
    t = await createTestApp(); // SIMULATOR_ENABLED=false
    expect(t.app.get(BUYER_NOTIFIER)).toBeInstanceOf(ConsoleNotifier);
    for (const path of ["status", "outbox"]) await adminGet(`/admin/simulate/${path}`).expect(404);
    for (const path of ["provider/usage", "provider/drop-next-webhook", "provider/cost-change", "send-bad-signature", "shopee/cancelled", "lazada/cancel-item", "poll"]) {
      await sim(path, {}).expect(404);
      await t.http.post(`/admin/simulate/${path}`).send({}).expect(404); // not even the admin-key check reveals it
    }
  });
});
