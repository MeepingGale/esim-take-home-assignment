import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fetchAllProducts } from "../../src/catalogue/import.js";
import type { RawProduct } from "../../src/catalogue/normalize.js";
import { CatalogueService } from "../../src/catalogue/catalogue.service.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { all } from "./helpers.js";

describe("catalogue import", () => {
  let t: TestApp;
  let svc: CatalogueService;
  const t0 = new Date("2026-01-01T00:00:00Z");
  const t1 = new Date("2026-01-02T00:00:00Z");

  beforeAll(async () => {
    t = await createTestApp();
    svc = t.app.get(CatalogueService);
  });
  afterAll(() => t.close());
  beforeEach(() => resetDb(t.db));

  it("R1.1 import is idempotent", async () => {
    expect((await svc.importCatalogue(all, t0)).created).toBe(570);
    expect(await svc.importCatalogue(all, t1)).toMatchObject({ created: 0, updated: 0, unchanged: 570, offSale: 0, changedPriceCodes: [] });
    expect(await t.db.providerProduct.count()).toBe(570);
    expect(await t.db.destination.count()).toBe(5);
    expect(await t.db.destination.findUnique({ where: { key: "HK-MO" } })).toEqual({ key: "HK-MO", name: "Hong Kong & Macau", countryCodes: ["HK", "MO"] });
  });

  it("R1.7 a product missing from the feed is marked off-sale, not deleted", async () => {
    await svc.importCatalogue(all, t0);
    const gone = all[0]!.productCode;
    const r = await svc.importCatalogue(all.slice(1), t1);
    expect(r).toMatchObject({ created: 0, updated: 0, unchanged: 569, offSale: 1 });
    expect((await t.db.providerProduct.findUniqueOrThrow({ where: { productCode: gone } })).onSale).toBe(false);
    expect(await t.db.providerProduct.count()).toBe(570);
    // a second run does not re-count it; reappearing puts it back on sale as an update
    expect((await svc.importCatalogue(all.slice(1), t1)).offSale).toBe(0);
    expect(await svc.importCatalogue(all, t1)).toMatchObject({ updated: 1, unchanged: 569, changedPriceCodes: [] });
    expect((await t.db.providerProduct.findUniqueOrThrow({ where: { productCode: gone } })).onSale).toBe(true);
  });

  it("R1.7 a netPrice change is reported in changedPriceCodes", async () => {
    await svc.importCatalogue(all, t0);
    const changed = all.map((p, i) => (i === 3 ? { ...p, netPrice: p.netPrice + 1 } : p));
    const r = await svc.importCatalogue(changed, t1);
    expect(r).toMatchObject({ updated: 1, unchanged: 569, changedPriceCodes: [all[3]!.productCode] });
    expect((await t.db.providerProduct.findUniqueOrThrow({ where: { productCode: all[3]!.productCode } })).netPriceUsd.toString()).toBe(String(Number((all[3]!.netPrice + 1).toFixed(2))));
  });

  it("R1.7 fetches 570 products in 6 pages of ≤100", async () => {
    const calls: [number, number][] = [];
    const out = await fetchAllProducts(async (pageNum, pageSize) => {
      calls.push([pageNum, pageSize]);
      return { total: all.length, list: all.slice((pageNum - 1) * pageSize, pageNum * pageSize) as RawProduct[] };
    });
    expect(out).toHaveLength(570);
    expect(calls).toEqual([1, 2, 3, 4, 5, 6].map((n) => [n, 100]));
  });
});
