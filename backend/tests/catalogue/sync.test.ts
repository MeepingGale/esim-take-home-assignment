import { afterAll, describe, expect, it } from "vitest";
import { runSeed } from "../../prisma/seed.js";
import { dec } from "../../src/common/money.js";
import { PricePushService } from "../../src/pricing/price-push.service.js";
import { PricingService } from "../../src/pricing/pricing.service.js";
import { defaultPriceMyr } from "../../src/pricing/price.js";
import { MockProviderClient } from "../../src/provider/mock-provider.client.js";
import { MockMarketplaceStore } from "../../src/simulator/mock-marketplace.store.js";
import { createTestApp, TEST_ADMIN_KEY, type TestApp, type TestOverrides } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { FAKE_PROVIDER_SECRET, FakeProvider } from "../support/fake-provider.js";
import { str, tightestListing } from "../pricing/helpers.js";

let t: TestApp;
afterAll(() => t?.close());

const sim = (path: string, body: object = {}) => t.http.post(`/admin/simulate/${path}`).set("x-admin-key", TEST_ADMIN_KEY).send(body);
const sync = () => t.http.post("/admin/catalogue/sync").set("x-admin-key", TEST_ADMIN_KEY).send({});
const DEFAULTS = { markup: dec("1.5"), fxUsdMyr: dec("4.00") };

/** Seeded app with the simulator and the mock provider (whose catalogue is the seed file until the simulator changes a cost). */
async function boot(provider: TestOverrides["provider"] = new MockProviderClient({ webhookSecret: FAKE_PROVIDER_SECRET, webhookTarget: "http://unused.invalid/webhooks/provider", mockDelayMs: 0 })) {
  await t?.close();
  t = await createTestApp({ simulator: true, provider });
  await resetDb(t.db);
  await runSeed(t.db);
}

describe("catalogue re-sync from the provider", () => {
  it("R1.7 a re-sync of an unchanged catalogue imports nothing new and reprices nothing", async () => {
    await boot();
    await t.http.post("/admin/catalogue/sync").send({}).expect(401);
    expect((await sync().expect(200)).body).toEqual({ fetched: 570, created: 0, updated: 0, offSale: 0, repriced: 0, violations: [], violationTitles: [] });
    expect(await t.db.providerProduct.count({ where: { onSale: true } })).toBe(570);
  });

  it("R2.3 a provider cost change, once synced, reprices non-overridden variations on every channel and queues one push per marketplace SKU", async () => {
    await boot();
    for (const channel of ["SHOPEE", "LAZADA"]) await sim("publish", { channel }).expect(201);
    const push = t.app.get(PricePushService);
    await push.pushPendingPrices(); // everything published is now in sync with the platforms
    expect(await push.pushPendingPrices()).toEqual({ pushed: 0, failed: 0 });

    const lz = await t.db.variation.findFirstOrThrow({ where: { channel: "LAZADA" } });
    const code = lz.productCode;
    const website = await t.db.variation.findFirstOrThrow({ where: { channel: "WEBSITE", productCode: code } });
    await t.app.get(PricingService).setPriceOverride(website.id, "123.45"); // an override is never repriced
    const product = await t.db.providerProduct.findUniqueOrThrow({ where: { productCode: code } });
    const newCost = product.netPriceUsd.plus("0.50");

    expect((await sim("provider/cost-change", { productCode: code, netPriceUsd: newCost.toFixed(2) }).expect(201)).body).toEqual({
      productCode: code,
      netPriceUsd: newCost.toFixed(2),
      previousNetPriceUsd: product.netPriceUsd.toFixed(2),
    });
    expect((await t.db.providerProduct.findUniqueOrThrow({ where: { productCode: code } })).netPriceUsd.eq(product.netPriceUsd)).toBe(true); // nothing until the sync

    expect((await sync().expect(200)).body).toEqual({ fetched: 570, created: 0, updated: 1, offSale: 0, repriced: 2, violations: [], violationTitles: [] });
    expect((await t.db.providerProduct.findUniqueOrThrow({ where: { productCode: code } })).netPriceUsd.toFixed(2)).toBe(newCost.toFixed(2));
    const expected = str(defaultPriceMyr(newCost, DEFAULTS));
    const vars = await t.db.variation.findMany({ where: { productCode: code } });
    expect(Object.fromEntries(vars.map((v) => [v.channel, str(v.priceMyr)]))).toEqual({ SHOPEE: expected, LAZADA: expected, WEBSITE: "123.45" });

    expect(await push.pushPendingPrices()).toEqual({ pushed: 2, failed: 0 });
    const store = t.app.get(MockMarketplaceStore);
    const shopee = await t.db.variation.findFirstOrThrow({ where: { channel: "SHOPEE", productCode: code }, include: { listing: true } });
    expect(store.shopeePrices.get(`${shopee.listing.externalItemId}:${shopee.externalSkuId}`)).toBe(expected);
    expect(store.lazadaPrices.get(code)).toBe(expected);
    expect(await sync().expect(200).then((r) => r.body.updated)).toBe(0); // a second sync finds nothing new
  });

  it("R1.3 a synced cost change that would break Shopee 7× is reported and leaves that Shopee listing unchanged", async () => {
    await boot();
    const { listing, max } = await tightestListing(t, "SHOPEE");
    const newCost = max.priceMyr.times(10);
    await sim("provider/cost-change", { productCode: max.productCode, netPriceUsd: newCost.toFixed(2) }).expect(201);

    expect((await sync().expect(200)).body).toEqual({ fetched: 570, created: 0, updated: 1, offSale: 0, repriced: 2, violations: [listing.id], violationTitles: [listing.title] }); // titles: for the admin console
    expect((await t.db.variation.findUniqueOrThrow({ where: { id: max.id } })).priceMyr.eq(max.priceMyr)).toBe(true);
    const others = await t.db.variation.findMany({ where: { productCode: max.productCode, channel: { not: "SHOPEE" } } });
    expect(others.map((v) => str(v.priceMyr))).toEqual([str(defaultPriceMyr(newCost, DEFAULTS)), str(defaultPriceMyr(newCost, DEFAULTS))]);
  });

  it("R1.7 a sync that fetches fewer products than the provider reports imports nothing", async () => {
    await boot(new FakeProvider().script("listProducts", [{ total: 570, list: [] }]));
    const res = await sync().expect(422);
    expect(res.body).toMatchObject({ error: "CATALOGUE_INCOMPLETE", details: { fetched: 0, total: 570 } });
    expect(await t.db.providerProduct.count({ where: { onSale: true } })).toBe(570);
  });

  it("R1.7 the cost-change route validates the price and the product code", async () => {
    await boot();
    const { productCode } = await t.db.providerProduct.findFirstOrThrow();
    for (const bad of ["abc", "-1", "0", "0.00", "1.234", "", 5]) await sim("provider/cost-change", { productCode, netPriceUsd: bad }).expect(400);
    await sim("provider/cost-change", { productCode: "NOT-A-PRODUCT", netPriceUsd: "1.00" }).expect(404);
  });
});
