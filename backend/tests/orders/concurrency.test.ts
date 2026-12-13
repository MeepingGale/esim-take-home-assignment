import { describe, expect, it } from "vitest";
import { line, order } from "../support/factories.js";
import { ordersHarness, type CreateRequest } from "./helpers.js";

describe("intake and purchase under concurrency (real Postgres)", () => {
  const h = ordersHarness();

  it("R3.3 five concurrent ingests of the same order create one order and 3 calls", async () => {
    const o = order({ items: [line(h.A, 2), line(h.B, 1)] });
    const results = await Promise.all(Array.from({ length: 5 }, () => h.orders.ingestOrder(o)));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.orderId)).size).toBe(1);
    expect(new Set(results.map((r) => r.accessToken)).size).toBe(1);
    await h.drain();

    expect(await h.db.order.count()).toBe(1);
    expect(await h.db.esimUnit.count()).toBe(3);
    expect(await h.db.purchaseAttempt.count()).toBe(3);
    const keys = h.createCalls().map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
  });

  it("R3.3 two concurrent sweeps never send the same unit twice", async () => {
    await h.orders.ingestOrder(order({ items: [line(h.A, 4), line(h.B, 3), line(h.C, 5)] }));
    // a slow provider keeps calls in flight while the other sweep tries to claim
    const real = h.fake.createOrder.bind(h.fake);
    h.fake.createOrder = async (r: CreateRequest) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return real(r);
    };
    const [a, b] = await Promise.all([h.purchase.runPurchaseSweep(), h.purchase.runPurchaseSweep()]);

    expect(a + b).toBe(12);
    const keys = h.createCalls().map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(12);
    expect(new Set(keys).size).toBe(12);
    const attempts = await h.db.purchaseAttempt.findMany();
    expect(attempts).toHaveLength(12);
    expect(attempts.map((x) => x.sendCount)).toEqual(Array(12).fill(1));
    expect(await h.db.esimUnit.count({ where: { status: "AWAITING_ISSUE" } })).toBe(12);
  });
});
