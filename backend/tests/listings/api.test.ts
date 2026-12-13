import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { createTestApp, TEST_ADMIN_KEY, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";

let t: TestApp;

describe("listing endpoints", () => {
  beforeEach(async () => {
    t ??= await createTestApp();
    await resetDb(t.db);
    await runSeed(t.db);
  });
  afterAll(() => t?.close());

  it("R1.6 GET /shop/listings returns 10 website listings without admin key", async () => {
    const res = await t.http.get("/shop/listings").expect(200);
    expect(res.body).toHaveLength(10);
    const l = res.body[0];
    expect(Object.keys(l).sort()).toEqual(
      ["destinationKey", "destinationName", "id", "priceMax", "priceMin", "productType", "tier1", "tier2", "title", "variations"].sort(),
    );
    expect(l.priceMin).toMatch(/^\d+\.\d{2}$/);
    expect(l.tier1.options.length * l.tier2.options.length).toBe(l.variations.length);
    expect(typeof l.variations[0].priceMyr).toBe("string");
  });

  it("R1.6 GET /shop/listings hides off-sale products", async () => {
    const before = (await t.http.get("/shop/listings")).body.reduce((n: number, l: { variations: unknown[] }) => n + l.variations.length, 0);
    await t.db.providerProduct.updateMany({ where: { productCode: (await t.db.variation.findFirstOrThrow({ where: { channel: "WEBSITE" } })).productCode }, data: { onSale: false } });
    const after = (await t.http.get("/shop/listings")).body.reduce((n: number, l: { variations: unknown[] }) => n + l.variations.length, 0);
    expect(before).toBe(570);
    expect(after).toBe(569);
  });

  it("R1.6 GET /shop/listings excludes website listings that are not LIVE", async () => {
    expect(await t.db.listing.count({ where: { channel: "WEBSITE", status: "LIVE" } })).toBe(10);
    expect(await t.db.listing.count({ where: { channel: { not: "WEBSITE" }, status: "DRAFT", externalItemId: null } })).toBe(46);
    const one = await t.db.listing.findFirstOrThrow({ where: { channel: "WEBSITE" } });
    await t.db.listing.update({ where: { id: one.id }, data: { status: "DRAFT" } });
    const res = await t.http.get("/shop/listings").expect(200);
    expect(res.body).toHaveLength(9);
    expect(res.body.map((l: { id: string }) => l.id)).not.toContain(one.id);
  });

  it("R1.3 GET /admin/listings?channel=SHOPEE needs the admin key and reports every listing within limits", async () => {
    await t.http.get("/admin/listings?channel=SHOPEE").expect(401);
    await t.http.get("/admin/listings?channel=SHOPEE").set("x-admin-key", "wrong-key").expect(401);
    const res = await t.http.get("/admin/listings?channel=SHOPEE").set("x-admin-key", TEST_ADMIN_KEY).expect(200);
    expect(res.body).toHaveLength(35);
    for (const l of res.body) {
      expect(l.limitCheck).toEqual({ ok: true, violations: [] });
      expect(l.skuCount).toBeLessThanOrEqual(50);
      expect(Number(l.ratio)).toBeLessThanOrEqual(7);
      expect(l.variations[0].id).toEqual(expect.any(String)); // the admin console needs it for PUT /admin/variations/:id/price
      expect(l.variations[0]).toHaveProperty("priceOverrideMyr", null);
      expect(l.variations[0]).toHaveProperty("pushedPriceMyr", null);
      expect(l.variations[0]).toHaveProperty("pushError", null);
    }
  });

  it("R1.2 GET /admin/listings lists each listing's variations by allowance, then days, with the provider cost (USD) of each", async () => {
    const products = new Map((await t.db.providerProduct.findMany()).map((p) => [p.productCode, p]));
    for (const channel of ["SHOPEE", "LAZADA", "WEBSITE"]) {
      const res = await t.http.get(`/admin/listings?channel=${channel}`).set("x-admin-key", TEST_ADMIN_KEY).expect(200);
      for (const l of res.body as { variations: { productCode: string; tier2Value: string; netPriceUsd: string }[] }[]) {
        const order = l.variations.map((v) => [products.get(v.productCode)!.allowanceRank, Number(v.tier2Value)]);
        expect(order).toEqual([...order].sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!));
        for (const v of l.variations) expect(v.netPriceUsd).toBe(products.get(v.productCode)!.netPriceUsd.toFixed(2));
      }
    }
  });

  it("R1.5 GET /admin/listings/coverage reports per channel 570 placed, none dropped and none unassigned", async () => {
    await t.http.get("/admin/listings/coverage?channel=SHOPEE").expect(401);
    await t.http.get("/admin/listings/coverage?channel=EBAY").set("x-admin-key", TEST_ADMIN_KEY).expect(400);
    for (const channel of ["SHOPEE", "LAZADA", "WEBSITE"]) {
      const res = await t.http.get(`/admin/listings/coverage?channel=${channel}`).set("x-admin-key", TEST_ADMIN_KEY).expect(200);
      expect(res.body).toEqual({ channel, placed: 570, dropped: [], unassigned: [] });
    }
  });

  it("R1.5 a new on-sale product is unassigned on every channel, a duplicate one is dropped with its reason, an off-sale one is neither", async () => {
    const base = await t.db.providerProduct.findFirstOrThrow({ orderBy: { productCode: "asc" } });
    const raw = base.raw as Record<string, unknown>;
    const add = (productCode: string, usagePeriod: number) =>
      t.db.providerProduct.create({ data: { ...base, productCode, usageDays: usagePeriod, raw: { ...raw, productCode, usagePeriod }, syncedAt: new Date() } });
    await add("ZZ-NEW-999D", 999); // a days value no listing has
    await add("ZZ-DUPLICATE", base.usageDays); // same destination, type, allowance and days as `base`
    for (const channel of ["SHOPEE", "LAZADA", "WEBSITE"]) {
      const res = await t.http.get(`/admin/listings/coverage?channel=${channel}`).set("x-admin-key", TEST_ADMIN_KEY).expect(200);
      expect(res.body).toEqual({
        channel,
        placed: 570,
        dropped: [{ productCode: "ZZ-DUPLICATE", reason: `duplicates ${base.productCode} (same destination, type, allowance and days)` }],
        unassigned: ["ZZ-NEW-999D"],
      });
    }
    await t.db.providerProduct.updateMany({ where: { productCode: { startsWith: "ZZ-" } }, data: { onSale: false } });
    const res = await t.http.get("/admin/listings/coverage?channel=LAZADA").set("x-admin-key", TEST_ADMIN_KEY).expect(200);
    expect(res.body).toMatchObject({ dropped: [], unassigned: [] });
  });

  it("R1.6 GET /admin/listings marks variations whose product the provider stopped selling as off sale", async () => {
    const v = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA" } });
    await t.db.providerProduct.update({ where: { productCode: v.productCode }, data: { onSale: false } });
    const res = await t.http.get("/admin/listings?channel=LAZADA").set("x-admin-key", TEST_ADMIN_KEY).expect(200);
    const vars = (res.body as { variations: { id: string; onSale: boolean }[] }[]).flatMap((l) => l.variations);
    expect(vars).toHaveLength(570);
    expect(vars.filter((x) => !x.onSale).map((x) => x.id)).toEqual([v.id]);
  });

  it("R1.3 admin limit check flags an override that breaks the Shopee price ratio", async () => {
    const l = await t.db.listing.findFirstOrThrow({ where: { channel: "SHOPEE" }, include: { variations: true } });
    await t.db.variation.update({ where: { id: l.variations[0].id }, data: { priceOverrideMyr: "100000.00" } });
    const res = await t.http.get("/admin/listings?channel=SHOPEE").set("x-admin-key", TEST_ADMIN_KEY).expect(200);
    const row = res.body.find((r: { id: string }) => r.id === l.id);
    expect(row.limitCheck.ok).toBe(false);
    expect(row.limitCheck.violations[0]).toContain("ratio");
  });
});
