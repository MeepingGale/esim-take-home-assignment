import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { FakeGateway } from "../support/fake-gateway.js";
import { resetDb } from "../support/db.js";
import { markAllPushed, pricing, publishAll, push, str } from "./helpers.js";

let t: TestApp;
let shopee: FakeGateway;
let lazada: FakeGateway;

describe("price push", () => {
  beforeEach(async () => {
    shopee = new FakeGateway("SHOPEE");
    lazada = new FakeGateway("LAZADA");
    await t?.close();
    t = await createTestApp({ gateways: { SHOPEE: shopee, LAZADA: lazada } });
    await resetDb(t.db);
    await runSeed(t.db);
    await publishAll(t);
  });
  afterAll(() => t?.close());

  async function threeChanges() {
    await markAllPushed(t);
    const l = await t.db.listing.findFirstOrThrow({ where: { channel: "SHOPEE" }, include: { variations: { orderBy: { priceMyr: "asc" } } } });
    const [a, b] = l.variations;
    for (const v of [a!, b!]) await pricing(t).setPriceOverride(v.id, str(v.priceMyr.plus("0.10")));
    const lz = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA" } });
    await pricing(t).setPriceOverride(lz.id, str(lz.priceMyr.plus("1")));
    return { listing: l, changed: [a!, b!], lz };
  }

  it("R2.3 push sends only changed variations, one call per listing", async () => {
    const { listing, changed, lz } = await threeChanges();
    expect(await push(t).pushPendingPrices()).toEqual({ pushed: 3, failed: 0 });
    expect(shopee.calls).toHaveLength(1);
    expect(shopee.calls[0]![0].id).toBe(listing.id);
    expect(shopee.calls[0]![1].map((p) => p.productCode).sort()).toEqual(changed.map((v) => v.productCode).sort());
    expect(lazada.calls).toHaveLength(1);
    expect(lazada.calls[0]![1].map((p) => p.productCode)).toEqual([lz.productCode]);
    const sent = shopee.calls[0]![1].find((p) => p.productCode === changed[0]!.productCode)!;
    expect(str(sent.priceMyr)).toBe(str(changed[0]!.priceMyr.plus("0.10")));
    const row = await t.db.variation.findUniqueOrThrow({ where: { id: changed[0]!.id } });
    expect(row.pushedPriceMyr!.eq(row.priceMyr)).toBe(true);
    // nothing pending any more
    expect(await push(t).pushPendingPrices()).toEqual({ pushed: 0, failed: 0 });
    expect(shopee.calls).toHaveLength(1);
  });

  it("R2.3 a failed SKU stays pending with its error and is retried next run", async () => {
    const { changed } = await threeChanges();
    const bad = changed[0]!;
    shopee.failing.set(bad.productCode, "SKU locked");
    expect(await push(t).pushPendingPrices()).toEqual({ pushed: 2, failed: 1 });
    const row = await t.db.variation.findUniqueOrThrow({ where: { id: bad.id } });
    expect(row.pushError).toBe("SKU locked");
    expect(row.pushedPriceMyr!.eq(row.priceMyr)).toBe(false);

    shopee.failing.clear();
    shopee.pushCalls = [];
    lazada.pushCalls = [];
    expect(await push(t).pushPendingPrices()).toEqual({ pushed: 1, failed: 0 });
    expect(shopee.calls).toHaveLength(1);
    expect(shopee.calls[0]![1].map((p) => p.productCode)).toEqual([bad.productCode]);
    expect(lazada.calls).toHaveLength(0);
    const after = await t.db.variation.findUniqueOrThrow({ where: { id: bad.id } });
    expect(after.pushError).toBeNull();
    expect(after.pushedPriceMyr!.eq(after.priceMyr)).toBe(true);
  });

  it("R2.3 website prices are never pushed", async () => {
    const marketVars = await t.db.variation.count({ where: { channel: { in: ["SHOPEE", "LAZADA"] } } });
    expect((await push(t).pushPendingPrices()).pushed).toBe(marketVars);
    const calledCodes = [...shopee.calls, ...lazada.calls].reduce((n, c) => n + c[1].length, 0);
    expect(calledCodes).toBe(marketVars);
    expect(await t.db.variation.count({ where: { channel: "WEBSITE", pushedPriceMyr: { not: null } } })).toBe(0);
    const web = await t.db.variation.findFirstOrThrow({ where: { channel: "WEBSITE" } });
    await pricing(t).setPriceOverride(web.id, "777.00");
    expect(await push(t).pushPendingPrices()).toEqual({ pushed: 0, failed: 0 });
  });

  it("R2.3 unpublished marketplace listings are not pushed", async () => {
    const l = await t.db.listing.findFirstOrThrow({ where: { channel: "SHOPEE" }, include: { variations: true } });
    await t.db.listing.update({ where: { id: l.id }, data: { externalItemId: null } });
    const before = await t.db.variation.findMany({ where: { listingId: l.id } });
    const marketVars = await t.db.variation.count({ where: { channel: { in: ["SHOPEE", "LAZADA"] } } });
    expect(await push(t).pushPendingPrices()).toEqual({ pushed: marketVars - before.length, failed: 0 });
    expect(shopee.calls.some((c) => c[0].id === l.id)).toBe(false);
    const after = await t.db.variation.findMany({ where: { listingId: l.id } });
    expect(after.every((v) => v.pushedPriceMyr === null && v.pushError === null)).toBe(true);
  });
});
