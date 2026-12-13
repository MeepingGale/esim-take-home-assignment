import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { normalizeProduct } from "../../src/catalogue/normalize.js";
import { groupCatalogue } from "../../src/listings/group.js";
import { persistGrouping } from "../../src/listings/persist.js";
import { renderListingsMarkdown } from "../../src/listings/print.js";
import { RULES } from "../../src/listings/rules.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { all } from "../catalogue/helpers.js";
import { price } from "./helpers.js";
import { runSeed } from "../../prisma/seed.js";
import { dec } from "../../src/common/money.js";
import { defaultPriceMyr } from "../../src/pricing/price.js";

const CHANNELS = ["SHOPEE", "LAZADA", "WEBSITE"] as const;
let t: TestApp;
const db = () => t.db;

describe("listing persistence and seed", () => {
  beforeEach(async () => {
    t ??= await createTestApp();
    await resetDb(db());
  });
  afterAll(() => t?.close());

  it("H1 seed produces 35/11/10 listings and 570 variations per channel", async () => {
    await runSeed(db());
    const counts = Object.fromEntries(await Promise.all(CHANNELS.map(async (c) => [c, await db().listing.count({ where: { channel: c } })])));
    expect(counts).toEqual({ SHOPEE: 35, LAZADA: 11, WEBSITE: 10 });
    for (const c of CHANNELS) expect(await db().variation.count({ where: { channel: c } })).toBe(570);
    const v = await db().variation.findFirstOrThrow();
    expect(v.priceOverrideMyr).toBeNull();
    expect(v.pushedPriceMyr).toBeNull();
  });

  it("H1 re-running the seed does not flip an admin-changed listing status back", async () => {
    await runSeed(db());
    const l = await db().listing.findFirstOrThrow({ where: { channel: "WEBSITE" } });
    await db().listing.update({ where: { id: l.id }, data: { status: "DELISTED" } });
    await runSeed(db());
    expect((await db().listing.findUniqueOrThrow({ where: { id: l.id } })).status).toBe("DELISTED");
  });

  it("H1 re-running the seed changes nothing", async () => {
    await runSeed(db());
    const snapshot = async () => ({
      listings: (await db().listing.findMany({ orderBy: { id: "asc" } })).map((l) => l.id),
      variations: (await db().variation.findMany({ orderBy: { id: "asc" } })).map((v) => v.id),
      products: await db().providerProduct.count(),
    });
    const before = await snapshot();
    await runSeed(db());
    expect(await snapshot()).toEqual(before);
    expect(await db().pricingConfig.count()).toBe(1);
  });

  it("R2.1 the seed creates the pricing config from the given defaults and never overwrites an existing row", async () => {
    await runSeed(db(), { markup: dec("2"), fxUsdMyr: dec("4.5") });
    const cfg = await db().pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
    expect([cfg.markup.toString(), cfg.fxUsdMyr.toString()]).toEqual(["2", "4.5"]);
    const v = await db().variation.findFirstOrThrow({ include: { product: true } });
    expect(v.priceMyr.toFixed(2)).toBe(defaultPriceMyr(v.product.netPriceUsd, { markup: dec("2"), fxUsdMyr: dec("4.5") }).toFixed(2));
    await runSeed(db(), { markup: dec("3"), fxUsdMyr: dec("5") });
    const again = await db().pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
    expect([again.markup.toString(), again.fxUsdMyr.toString()]).toEqual(["2", "4.5"]);
  });

  it("R1.5 persistGrouping refuses a channel that already has listings", async () => {
    await runSeed(db());
    const products = all.map(normalizeProduct);
    const result = groupCatalogue(products, RULES.WEBSITE, price);
    expect(await persistGrouping(db(), result)).toEqual({ created: 0, skipped: "CHANNEL_ALREADY_HAS_LISTINGS" });
    expect(await db().listing.count({ where: { channel: "WEBSITE" } })).toBe(10);
  });

  it("R1.2 variation.channel always equals its listing's channel", async () => {
    await runSeed(db());
    const [{ n }] = await db().$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM "Variation" v JOIN "Listing" l ON l.id = v."listingId" WHERE v.channel <> l.channel`;
    expect(Number(n)).toBe(0);
  });

  it("H2 printed markdown contains every listing and the brief's China rows", () => {
    const products = all.map(normalizeProduct);
    const results = CHANNELS.map((c) => groupCatalogue(products, RULES[c], price));
    const md = renderListingsMarkdown(results);
    for (const r of results) for (const l of r.listings) expect(md).toContain(l.title);
    expect(md).toContain("7.32 – 31.44");
    expect(md).toContain("43.92 – 230.40");
  });
});
