import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { APP_CONFIG } from "../../src/common/tokens.js";
import type { AppConfig } from "../../src/config/app-config.js";
import { DeliveryService } from "../../src/delivery/delivery.service.js";
import { ProviderEventsService } from "../../src/issuance/provider-events.service.js";
import { ReconcileService } from "../../src/issuance/reconcile.service.js";
import { OrdersService } from "../../src/orders/orders.service.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import type { NormalizedOrder } from "../../src/orders/types.js";
import type { ProviderClient } from "../../src/provider/client.js";
import { signProvider } from "../../src/provider/signature.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { drain, mappedCodes } from "../support/factories.js";
import { FakeGateway } from "../support/fake-gateway.js";
import { FAKE_PROVIDER_SECRET, FakeProvider } from "../support/fake-provider.js";
import { RecordingNotifier } from "../support/recording-notifier.js";

export type CreateRequest = Parameters<ProviderClient["createOrder"]>[0];

export const START = new Date("2026-12-12T00:00:00Z");
export const SEC = 1000;
export const MIN = 60 * SEC;
/** The exact reply the provider requires (provider API §7.1). */
export const ACK = '{"code":"0000","msg":"success"}';

type OrderInfo = { orderNo: string; channelOrderNo: string; iccid: string; qrCode: string; latestActivationTime?: string };

/** `orderInfo` of an eventType-1 body. */
export const orderInfoOf = (body: Record<string, unknown>) => (body.data as { orderInfo: OrderInfo }).orderInfo;

/** Re-signs a (modified) provider body with the test webhook secret. */
export function resign(body: Record<string, unknown>): Record<string, unknown> {
  const { sign: _sign, ...rest } = body;
  return { ...rest, sign: signProvider(rest, FAKE_PROVIDER_SECRET) };
}

/**
 * Fresh seeded app per test: FakeProvider, RecordingNotifier, FakeGateways for Shopee and Lazada, and a frozen clock
 * that tests move with `advance`. Background kicks are off unless asked for, so tests drive sweeps explicitly and no work outlives a test.
 */
export function issuanceHarness(opts: { backgroundKicks?: boolean } = {}) {
  let t: TestApp;
  let fake: FakeProvider;
  let notifier: RecordingNotifier;
  let shopee: FakeGateway;
  let lazada: FakeGateway;
  let now: Date;
  let codes: string[] = [];

  beforeEach(async () => {
    await t?.close();
    fake = new FakeProvider();
    notifier = new RecordingNotifier();
    shopee = new FakeGateway("SHOPEE");
    lazada = new FakeGateway("LAZADA");
    now = new Date(START);
    t = await createTestApp({ provider: fake, notifier, gateways: { SHOPEE: shopee, LAZADA: lazada }, clock: () => now, backgroundKicks: opts.backgroundKicks });
    await resetDb(t.db);
    await runSeed(t.db);
    codes = await mappedCodes(t.db, "SHOPEE", 3);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => t?.close());

  const h = {
    get app() {
      return t.app;
    },
    get http() {
      return t.http;
    },
    get db() {
      return t.db;
    },
    get fake() {
      return fake;
    },
    get notifier() {
      return notifier;
    },
    get shopee() {
      return shopee;
    },
    get lazada() {
      return lazada;
    },
    get config() {
      return t.app.get<AppConfig>(APP_CONFIG);
    },
    get orders() {
      return t.app.get(OrdersService);
    },
    get purchase() {
      return t.app.get(PurchaseService);
    },
    get events() {
      return t.app.get(ProviderEventsService);
    },
    get reconcile() {
      return t.app.get(ReconcileService);
    },
    get delivery() {
      return t.app.get(DeliveryService);
    },
    get now() {
      return now;
    },
    /** Three product codes mapped on every channel. */
    get A() {
      return codes[0]!;
    },
    get B() {
      return codes[1]!;
    },
    get C() {
      return codes[2]!;
    },
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
    drain: () => drain(t.app.get(PurchaseService)),
    /** POSTs a provider webhook body as JSON. */
    post: (body: Record<string, unknown>) => t.http.post("/webhooks/provider").send(body),
    unit: (id: string) => t.db.esimUnit.findUniqueOrThrow({ where: { id } }),
    order: (id: string) => t.db.order.findUniqueOrThrow({ where: { id } }),
    /** Units of an order, each with its line's externalLineId. */
    unitsOf: (orderId: string) =>
      t.db.esimUnit.findMany({ where: { orderItem: { orderId } }, include: { orderItem: { select: { externalLineId: true } } }, orderBy: [{ orderItemId: "asc" }, { unitIndex: "asc" }] }),
    attemptsOf: (unitId: string) => t.db.purchaseAttempt.findMany({ where: { unitId }, orderBy: { attemptNo: "asc" } }),
    /** The idempotency key of the unit's current (highest) attempt. */
    async currentKey(unitId: string): Promise<string> {
      const a = await t.db.purchaseAttempt.findFirstOrThrow({ where: { unitId }, orderBy: { attemptNo: "desc" } });
      return a.idempotencyKey;
    },
    createCalls: () => fake.callsTo("createOrder").map((c) => c.args[0] as CreateRequest),
    /** Ingests the order and buys every unit (the fake accepts), leaving them AWAITING_ISSUE. */
    async buy(o: NormalizedOrder) {
      const { orderId, accessToken } = await h.orders.ingestOrder(o);
      await h.drain();
      return { orderId, accessToken, units: await h.unitsOf(orderId) };
    },
    /** POSTs the success webhook for the unit's current key and runs one event sweep. */
    async issue(unitId: string) {
      const body = fake.issueWebhook(await h.currentKey(unitId)).body;
      const res = await h.post(body);
      if (res.status !== 200) throw new Error(`webhook replied ${res.status}`);
      await h.events.processPending();
      return body;
    },
  };
  return h;
}
