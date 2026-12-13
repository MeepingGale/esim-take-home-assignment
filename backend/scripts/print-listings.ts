import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { normalizeProduct, type RawProduct } from "../src/catalogue/normalize.js";
import { dec } from "../src/common/money.js";
import { groupCatalogue, validateGrouping } from "../src/listings/group.js";
import { renderListingsMarkdown } from "../src/listings/print.js";
import { RULES } from "../src/listings/rules.js";
import { defaultPriceMyr } from "../src/pricing/price.js";
import { writeReadmeBlock } from "./lib/readme-block.js";

const raw: RawProduct[] = JSON.parse(readFileSync(new URL("../data/provider-products.json", import.meta.url), "utf8")).data.list;
const products = raw.map(normalizeProduct);
const cfg = { markup: dec("1.5"), fxUsdMyr: dec("4.00") };
const prices = new Map(products.map((p) => [p.productCode, defaultPriceMyr(p.netPriceUsd, cfg)]));
const priceOf = (code: string) => prices.get(code)!;

const results = (["SHOPEE", "LAZADA", "WEBSITE"] as const).map((c) => {
  const r = groupCatalogue(products, RULES[c], priceOf);
  const v = validateGrouping(r, products, RULES[c], priceOf);
  if (v.length > 0) throw new Error(`invalid ${c} grouping:\n${v.join("\n")}`);
  return r;
});

const md = renderListingsMarkdown(results);
const out = new URL("../../docs/listings.md", import.meta.url);
mkdirSync(new URL("./", out), { recursive: true });
writeFileSync(out, md);

// The README carries the same tables between two marker comments (backend/tests/readme.test.ts checks they match).
writeReadmeBlock("listings", md);
console.log(`wrote docs/listings.md and the README tables (${results.map((r) => `${r.channel} ${r.listings.length}`).join(", ")})`);
