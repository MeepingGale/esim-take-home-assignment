import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { OrdersService } from "../../src/orders/orders.service.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import type { ProviderClient } from "../../src/provider/client.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { drain, mappedCodes } from "../support/factories.js";
import { FakeGateway } from "../support/fake-gateway.js";
import { FakeProvider } from "../support/fake-provider.js";

export type CreateRequest = Parameters<ProviderClient["createOrder"]>[0];

export const START = new Date("2026-12-12T00:00:00Z");

/** Fresh seeded app per test with a FakeProvider and a frozen clock that tests move with `advance`. */
export function ordersHarness() {
  let t: TestApp;
  let fake: FakeProvider;
  let now: Date;
  let codes: string[] = [];

  beforeEach(async () => {
    await t?.close();
    fake = new FakeProvider();
    now = new Date(START);
    t = await createTestApp({ provider: fake, gateways: { SHOPEE: new FakeGateway("SHOPEE"), LAZADA: new FakeGateway("LAZADA") }, clock: () => now });
    await resetDb(t.db);
    await runSeed(t.db);
    codes = await mappedCodes(t.db, "SHOPEE", 3);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => t?.close());

  return {
    get db() {
      return t.db;
    },
    get http() {
      return t.http;
    },
    get fake() {
      return fake;
    },
    get orders() {
      return t.app.get(OrdersService);
    },
    get purchase() {
      return t.app.get(PurchaseService);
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
    createCalls: () => fake.callsTo("createOrder").map((c) => c.args[0] as CreateRequest),
    drain: () => drain(t.app.get(PurchaseService)),
    unitsOf: (orderId: string) => t.db.esimUnit.findMany({ where: { orderItem: { orderId } }, orderBy: [{ orderItemId: "asc" }, { unitIndex: "asc" }] }),
    attemptsOf: (unitId: string) => t.db.purchaseAttempt.findMany({ where: { unitId }, orderBy: { attemptNo: "asc" } }),
  };
}
