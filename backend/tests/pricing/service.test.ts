import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { dec } from "../../src/common/money.js";
import { defaultPriceMyr } from "../../src/pricing/price.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { KEY, markAllPushed, pricing, publishAll, push, str, tightestListing } from "./helpers.js";
import { FakeGateway } from "../support/fake-gateway.js";

let t: TestApp;
const shopee = new FakeGateway("SHOPEE");
const lazada = new FakeGateway("LAZADA");

const put = (path: string, body: unknown) => t.http.put(path).set("x-admin-key", KEY).send(body as object);

describe("pricing service", () => {
  beforeEach(async () => {
    t ??= await createTestApp({ gateways: { SHOPEE: shopee, LAZADA: lazada } });
    await resetDb(t.db);
    await runSeed(t.db);
  });
  afterAll(() => t?.close());

  it("R2.2 an override on Shopee leaves Lazada and website prices unchanged", async () => {
    const { max } = await tightestListing(t, "SHOPEE");
    const siblings = await t.db.variation.findMany({ where: { productCode: max.productCode, channel: { not: "SHOPEE" } } });
    const target = max.priceMyr.minus("0.50");
    const res = await put(`/admin/variations/${max.id}/price`, { priceMyr: str(target) }).expect(200);
    expect(res.body.priceMyr).toBe(str(target));
    expect(res.body.priceOverrideMyr).toBe(str(target));
    const after = await t.db.variation.findMany({ where: { productCode: max.productCode, channel: { not: "SHOPEE" } } });
    expect(siblings).toHaveLength(2);
    expect(after.map((v) => str(v.priceMyr)).sort()).toEqual(siblings.map((v) => str(v.priceMyr)).sort());
    expect(after.every((v) => v.priceOverrideMyr === null)).toBe(true);
  });

  it("R2.2 an override on Lazada leaves Shopee and website prices unchanged", async () => {
    const lz = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA" }, orderBy: { productCode: "asc" } });
    const siblings = await t.db.variation.findMany({ where: { productCode: lz.productCode, channel: { not: "LAZADA" } } });
    const target = lz.priceMyr.plus("3.10");
    const res = await put(`/admin/variations/${lz.id}/price`, { priceMyr: str(target) }).expect(200);
    expect(res.body).toMatchObject({ priceMyr: str(target), priceOverrideMyr: str(target) });
    const after = await t.db.variation.findMany({ where: { productCode: lz.productCode, channel: { not: "LAZADA" } } });
    expect(siblings.map((v) => v.channel).sort()).toEqual(["SHOPEE", "WEBSITE"]);
    expect(after.map((v) => [v.channel, str(v.priceMyr)]).sort()).toEqual(siblings.map((v) => [v.channel, str(v.priceMyr)]).sort());
    expect(after.every((v) => v.priceOverrideMyr === null)).toBe(true);
  });

  it("R2.1 GET /admin/pricing-config shows the current markup and FX", async () => {
    await t.http.get("/admin/pricing-config").expect(401);
    const before = (await t.http.get("/admin/pricing-config").set("x-admin-key", KEY).expect(200)).body as Record<string, string>;
    expect(Object.keys(before).sort()).toEqual(["fxUsdMyr", "markup", "updatedAt"]);
    expect(before).toMatchObject({ markup: "1.50", fxUsdMyr: "4.00" });
    await put("/admin/pricing-config", { markup: "1.6", fxUsdMyr: "4.37125" }).expect(200);
    const after = (await t.http.get("/admin/pricing-config").set("x-admin-key", KEY).expect(200)).body as Record<string, string>;
    expect(after).toMatchObject({ markup: "1.60", fxUsdMyr: "4.37125" });
    expect(new Date(after.updatedAt!).getTime()).toBeGreaterThanOrEqual(new Date(before.updatedAt!).getTime());
  });

  it("R2.2 clearing an override restores the default price", async () => {
    const { max } = await tightestListing(t, "SHOPEE");
    await pricing(t).setPriceOverride(max.id, str(max.priceMyr.minus("0.50")));
    const res = await put(`/admin/variations/${max.id}/price`, { priceMyr: null }).expect(200);
    expect(res.body.priceOverrideMyr).toBeNull();
    expect(res.body.priceMyr).toBe(str(max.priceMyr));
  });

  it("R1.3 an override that pushes a Shopee listing past 7× is rejected with 422 SHOPEE_PRICE_RATIO", async () => {
    const { listing, min, max } = await tightestListing(t, "SHOPEE");
    const tooHigh = min.priceMyr.mul(7).plus("0.01");
    const res = await put(`/admin/variations/${max.id}/price`, { priceMyr: str(tooHigh) }).expect(422);
    expect(res.body.error).toBe("SHOPEE_PRICE_RATIO");
    expect(res.body.details).toMatchObject({ listingId: listing.id, min: str(min.priceMyr), max: str(tooHigh) });
    expect((await t.db.variation.findUniqueOrThrow({ where: { id: max.id } })).priceMyr.eq(max.priceMyr)).toBe(true);
    // also rejected when lowering the minimum instead
    const tooLow = max.priceMyr.div(7).minus("0.01");
    await put(`/admin/variations/${min.id}/price`, { priceMyr: str(tooLow) }).expect(422);
  });

  it("R1.3 an override at exactly 7× is accepted", async () => {
    const { min, max } = await tightestListing(t, "SHOPEE");
    const exactly = min.priceMyr.mul(7);
    const res = await put(`/admin/variations/${max.id}/price`, { priceMyr: str(exactly) }).expect(200);
    expect(res.body.priceMyr).toBe(str(exactly));
  });

  it("R2.2 the same out-of-ratio value is accepted on Lazada", async () => {
    const { listing, min, max } = await tightestListing(t, "SHOPEE");
    const tooHigh = min.priceMyr.mul(7).plus("0.01");
    const lazMax = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA", productCode: max.productCode } });
    // Lazada has no ratio limit: the value rejected for Shopee is fine here
    await put(`/admin/variations/${listing.variations.find((v) => v.id === max.id)!.id}/price`, { priceMyr: str(tooHigh) }).expect(422);
    await put(`/admin/variations/${lazMax.id}/price`, { priceMyr: str(tooHigh.mul(10)) }).expect(200);
  });

  it("R2.2 rejects 3-decimal, zero and negative prices with 422 INVALID_PRICE", async () => {
    const v = await t.db.variation.findFirstOrThrow({ where: { channel: "WEBSITE" } });
    for (const bad of ["10.123", "0", "0.00", "-5"]) {
      const res = await put(`/admin/variations/${v.id}/price`, { priceMyr: bad }).expect(422);
      expect(res.body.error).toBe("INVALID_PRICE");
    }
    await t.http.put(`/admin/variations/${v.id}/price`).send({ priceMyr: "5.00" }).expect(401);
  });

  it("R2.1 a config change reprices only non-overridden variations", async () => {
    const cfg = { markup: dec("1.5"), fxUsdMyr: dec("4.10") };
    const ov = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA" } });
    await pricing(t).setPriceOverride(ov.id, "999.00");
    const res = await put("/admin/pricing-config", { markup: "1.5", fxUsdMyr: "4.10" }).expect(200);
    const vars = await t.db.variation.findMany({ include: { product: true } });
    expect(res.body.repriced).toBeGreaterThan(0);
    expect(res.body.repriced).toBeLessThan(vars.length);
    for (const v of vars) {
      const expected = v.priceOverrideMyr ?? defaultPriceMyr(v.product.netPriceUsd, cfg);
      expect(str(v.priceMyr)).toBe(str(expected));
    }
    expect(str(vars.find((v) => v.id === ov.id)!.priceMyr)).toBe("999.00");
    const stored = await t.db.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
    expect(stored.fxUsdMyr.toString()).toBe("4.1");
  });

  it("R2.1 a config change that would break 7× via an override is rejected and lists the listing", async () => {
    const { listing, min } = await tightestListing(t, "SHOPEE");
    await pricing(t).setPriceOverride(min.id, str(min.priceMyr)); // pin the minimum
    const before = await t.db.variation.findMany({ select: { id: true, priceMyr: true }, orderBy: { id: "asc" } });
    const res = await put("/admin/pricing-config", { markup: "1.5", fxUsdMyr: "8.00" }).expect(422);
    expect(res.body.error).toBe("SHOPEE_PRICE_RATIO");
    expect(res.body.details.listingIds).toContain(listing.id);
    const after = await t.db.variation.findMany({ select: { id: true, priceMyr: true }, orderBy: { id: "asc" } });
    expect(after.map((v) => str(v.priceMyr))).toEqual(before.map((v) => str(v.priceMyr)));
    expect((await t.db.pricingConfig.findUniqueOrThrow({ where: { id: 1 } })).fxUsdMyr.toString()).toBe("4");
  });

  it("R1.3 a config change waits for an override in progress on a Shopee listing (the same per-listing lock), so 7× sees committed prices", async () => {
    const { listing } = await tightestListing(t, "SHOPEE");
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // stands in for setPriceOverride holding the listing's lock
    const override = t.db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ${listing.id} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 10_000 },
    );
    await isLocked;
    let done = false;
    // the current values: nothing to reprice, so without the lock this would finish at once
    const update = pricing(t).updatePricingConfig({ markup: "1.5", fxUsdMyr: "4.00" }).then(() => (done = true));
    await new Promise((r) => setTimeout(r, 500));
    expect(done).toBe(false);
    release();
    await override;
    await update;
    expect(done).toBe(true);
  });

  it("R2.1 rejects a non-positive or over-precise config", async () => {
    for (const body of [{ markup: "0", fxUsdMyr: "4" }, { markup: "1.5", fxUsdMyr: "-1" }, { markup: "1.23456", fxUsdMyr: "4" }]) {
      expect((await put("/admin/pricing-config", body).expect(422)).body.error).toBe("INVALID_CONFIG");
    }
  });

  it("R1.7 a provider cost change reprices non-overridden variations and queues a push", async () => {
    const lz = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA" } });
    const code = lz.productCode;
    const lzOverride = await t.db.variation.findFirstOrThrow({ where: { channel: "WEBSITE", productCode: code } });
    await pricing(t).setPriceOverride(lzOverride.id, "123.45"); // website override stays
    await publishAll(t);
    await markAllPushed(t);
    const product = await t.db.providerProduct.findUniqueOrThrow({ where: { productCode: code } });
    const newCost = product.netPriceUsd.plus("0.50");
    await t.db.providerProduct.update({ where: { productCode: code }, data: { netPriceUsd: newCost } });

    const r = await pricing(t).repriceProducts([code]);
    const expected = defaultPriceMyr(newCost, { markup: dec("1.5"), fxUsdMyr: dec("4") });
    const vars = await t.db.variation.findMany({ where: { productCode: code } });
    expect(vars).toHaveLength(3);
    for (const v of vars) expect(str(v.priceMyr)).toBe(v.id === lzOverride.id ? "123.45" : str(expected));
    expect(r).toEqual({ repriced: 2, violations: [] });

    shopee.pushCalls = [];
    lazada.pushCalls = [];
    expect(await push(t).pushPendingPrices()).toEqual({ pushed: 2, failed: 0 });
    expect(shopee.pushCalls[0]![1].map((p) => p.productCode)).toEqual([code]);
    expect(lazada.pushCalls[0]![1].map((p) => p.productCode)).toEqual([code]);
  });

  it("R1.7 a cost change that would break Shopee 7× leaves that listing unchanged and reports it", async () => {
    const { listing, max } = await tightestListing(t, "SHOPEE");
    await t.db.providerProduct.update({ where: { productCode: max.productCode }, data: { netPriceUsd: max.priceMyr.mul(10) } });
    const r = await pricing(t).repriceProducts([max.productCode]);
    expect(r.violations).toEqual([listing.id]);
    expect((await t.db.variation.findUniqueOrThrow({ where: { id: max.id } })).priceMyr.eq(max.priceMyr)).toBe(true);
    const others = await t.db.variation.findMany({ where: { productCode: max.productCode, channel: { not: "SHOPEE" } } });
    expect(others.every((v) => v.priceMyr.gt(max.priceMyr))).toBe(true);
    expect(r.repriced).toBe(2);
  });
});
