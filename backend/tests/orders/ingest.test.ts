import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { dec } from "../../src/common/money.js";
import { OrdersService } from "../../src/orders/orders.service.js";
import { createTestApp } from "../support/app.js";
import { line, order } from "../support/factories.js";
import { FakeProvider } from "../support/fake-provider.js";
import { ordersHarness, type CreateRequest } from "./helpers.js";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("order intake", () => {
  const h = ordersHarness();

  it("R3.2 an order with A×2 and B×1 makes 3 create calls with 3 distinct keys", async () => {
    const { orderId } = await h.orders.ingestOrder(order({ items: [line(h.A, 2), line(h.B, 1)] }));
    await h.drain();
    const calls = h.createCalls();
    const keys = calls.map((c) => c.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    for (const k of keys) expect(k).toMatch(UUID_V4);
    expect(calls.map((c) => c.productCode).sort()).toEqual([h.A, h.A, h.B].sort());
    // each key was committed on its unit's attempt row before the call
    const attempts = await h.db.purchaseAttempt.findMany();
    expect(attempts.map((a) => a.idempotencyKey).sort()).toEqual([...keys].sort());
    const units = await h.unitsOf(orderId);
    expect(units).toHaveLength(3);
    for (const u of units) {
      expect(u.status).toBe("AWAITING_ISSUE");
      expect(u.providerOrderNo).toMatch(/^PVFAKE/);
    }
  });

  it("R3.2 channelOrderNo follows SHP-<order>-<line>-<unit>-<attempt> and is ≤100 chars", async () => {
    await h.orders.ingestOrder(order({ externalOrderId: "240601ABC", items: [line(h.A, 2), line(h.B, 1)] }));
    const exactly100 = "Y".repeat(90); // "SHP-" + 90 + "-0-0-1" = 100 chars
    await h.orders.ingestOrder(order({ externalOrderId: exactly100, items: [line(h.A, 1)] }));
    const tooLong = "X".repeat(91);
    const long = await h.orders.ingestOrder(order({ externalOrderId: tooLong, items: [line(h.A, 1)] }));
    await h.orders.ingestOrder(order({ channel: "WEBSITE", externalOrderId: "W1", items: [line(h.A, 1)] }));
    await h.orders.ingestOrder(order({ channel: "LAZADA", externalOrderId: "L1", items: [line(h.A, 1)] }));
    await h.drain();

    const [longUnit] = await h.unitsOf(long.orderId);
    const sent = h.createCalls().map((c) => c.channelOrderNo);
    expect(sent.sort()).toEqual(
      [
        "SHP-240601ABC-0-0-1",
        "SHP-240601ABC-0-1-1",
        "SHP-240601ABC-1-0-1",
        `SHP-${exactly100}-0-0-1`,
        `SHP-${longUnit!.id}-1`,
        "WEB-W1-0-0-1",
        "LZD-L1-0-0-1",
      ].sort(),
    );
    for (const s of sent) expect(s.length).toBeLessThanOrEqual(100);
    expect(`SHP-${exactly100}-0-0-1`).toHaveLength(100);
  });

  it("R3.3 the same order ingested twice creates one order and 3 calls", async () => {
    const o = order({ items: [line(h.A, 2), line(h.B, 1)] });
    const first = await h.orders.ingestOrder(o);
    const second = await h.orders.ingestOrder(o);
    expect(first.created).toBe(true);
    expect(first.accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
    expect(second).toEqual({ orderId: first.orderId, accessToken: first.accessToken, created: false });
    await h.drain();
    // redelivered after the purchase went out
    expect((await h.orders.ingestOrder(o)).created).toBe(false);
    await h.drain();

    expect(await h.db.order.count()).toBe(1);
    expect(await h.db.orderItem.count()).toBe(2);
    expect(await h.db.esimUnit.count()).toBe(3);
    expect(await h.db.purchaseAttempt.count()).toBe(3);
    expect(h.createCalls()).toHaveLength(3);
  });

  it("R3.1 an unmapped SKU is stored with variationId null and buys nothing; other lines proceed", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { orderId } = await h.orders.ingestOrder(order({ items: [line("NO-SUCH-SKU", 2), line(h.A, 1)] }));
    await h.drain();

    const items = await h.db.orderItem.findMany({ where: { orderId }, include: { units: true, variation: true } });
    expect(items).toHaveLength(2);
    const unmapped = items.find((i) => i.productCode === "NO-SUCH-SKU")!;
    expect(unmapped.variationId).toBeNull();
    expect(unmapped.quantity).toBe(2);
    expect(unmapped.units).toHaveLength(0);
    const mapped = items.find((i) => i.productCode === h.A)!;
    expect(mapped.variation).toMatchObject({ channel: "SHOPEE", productCode: h.A });
    expect(mapped.units).toHaveLength(1);
    expect(h.createCalls().map((c) => c.productCode)).toEqual([h.A]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("NO-SUCH-SKU"));
  });

  it("R5.1 each unit snapshots costUsd and fxUsdMyr at purchase", async () => {
    const product = await h.db.providerProduct.findUniqueOrThrow({ where: { productCode: h.A } });
    const first = await h.orders.ingestOrder(order({ items: [line(h.A, 2)] }));
    // catalogue and FX move after the order was taken
    await h.db.pricingConfig.update({ where: { id: 1 }, data: { fxUsdMyr: dec("4.50") } });
    await h.db.providerProduct.update({ where: { productCode: h.A }, data: { netPriceUsd: product.netPriceUsd.plus(1) } });
    await h.drain();

    const units = await h.unitsOf(first.orderId);
    expect(units).toHaveLength(2);
    for (const u of units) {
      expect(u.costUsd.toFixed(2)).toBe(product.netPriceUsd.toFixed(2));
      expect(u.fxUsdMyr.toFixed(2)).toBe("4.00");
    }
    const later = await h.orders.ingestOrder(order({ items: [line(h.A, 1)] }));
    const [u2] = await h.unitsOf(later.orderId);
    expect(u2!.costUsd.toFixed(2)).toBe(product.netPriceUsd.plus(1).toFixed(2));
    expect(u2!.fxUsdMyr.toFixed(2)).toBe("4.50");
  });

  it("R3.2 with background kicks on, ingest buys each new unit without a sweep", async () => {
    const kicked = new FakeProvider();
    const t = await createTestApp({ provider: kicked, clock: () => h.now, backgroundKicks: true });
    try {
      const { orderId } = await t.app.get(OrdersService).ingestOrder(order({ items: [line(h.A, 2), line(h.B, 1)] }));
      // wait until every kicked purchase has recorded its result, so nothing is still writing when the app closes
      await vi.waitFor(async () => expect((await h.unitsOf(orderId)).map((u) => u.status)).toEqual(Array(3).fill("AWAITING_ISSUE")), { timeout: 5000 });
      const keys = kicked.callsTo("createOrder").map((c) => (c.args[0] as CreateRequest).idempotencyKey);
      expect(keys).toHaveLength(3);
      expect(new Set(keys).size).toBe(3);
      expect(h.createCalls()).toHaveLength(0); // no sweep ran
    } finally {
      await t.close();
    }
  });
});
