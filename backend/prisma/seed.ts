import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { importCatalogue } from "../src/catalogue/import.js";
import { normalizeProduct, type RawProduct } from "../src/catalogue/normalize.js";
import { pricingDefaults, type PricingDefaults } from "../src/config/app-config.js";
import type { PrismaClient } from "../src/generated/prisma/client.js";
import { groupCatalogue, validateGrouping } from "../src/listings/group.js";
import { persistGrouping } from "../src/listings/persist.js";
import { RULES } from "../src/listings/rules.js";
import { createPrismaClient } from "../src/prisma/create-prisma.js";
import { defaultPriceMyr } from "../src/pricing/price.js";

const CHANNELS = ["SHOPEE", "LAZADA", "WEBSITE"] as const;

/**
 * Idempotent: pricing config (created from `pricing` only when there is none; an existing row is never overwritten), provider
 * catalogue, then listings for every channel that has none. Writes no files.
 */
export async function runSeed(db: PrismaClient, pricing: PricingDefaults = pricingDefaults({})): Promise<void> {
  const cfg = await db.pricingConfig.upsert({
    where: { id: 1 },
    create: { id: 1, markup: pricing.markup, fxUsdMyr: pricing.fxUsdMyr },
    update: {},
  });
  const raw: RawProduct[] = JSON.parse(readFileSync(new URL("../data/provider-products.json", import.meta.url), "utf8")).data.list;
  await importCatalogue(db, raw, new Date());

  const products = raw.map(normalizeProduct);
  const prices = new Map(products.map((p) => [p.productCode, defaultPriceMyr(p.netPriceUsd, cfg)]));
  const priceOf = (code: string) => prices.get(code)!;
  const results = CHANNELS.map((c) => groupCatalogue(products, RULES[c], priceOf));
  for (const r of results) {
    const violations = validateGrouping(r, products, RULES[r.channel], priceOf);
    if (violations.length > 0) throw new Error(`invalid ${r.channel} grouping, nothing persisted:\n${violations.join("\n")}`);
  }
  for (const r of results) await persistGrouping(db, r);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = createPrismaClient(process.env.DATABASE_URL ?? "");
  // DEFAULT_MARKUP / DEFAULT_FX_USD_MYR (defaults 1.5 / 4.00) apply only to a database without a pricing config
  runSeed(db, pricingDefaults(process.env))
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => db.$disconnect());
}
