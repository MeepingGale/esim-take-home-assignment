import { normalizeProduct, type NormalizedProduct } from "../../src/catalogue/normalize.js";
import { dec, type Decimal, round2 } from "../../src/common/money.js";
import type { GroupingResult, ListingPlan } from "../../src/listings/group.js";
import { defaultPriceMyr } from "../../src/pricing/price.js";
import { all } from "../catalogue/helpers.js";

export const products: NormalizedProduct[] = all.map(normalizeProduct);
export const byCode = new Map(products.map((p) => [p.productCode, p]));

const lookup = (prices: Map<string, Decimal>) => (code: string): Decimal => {
  const v = prices.get(code);
  if (!v) throw new Error(`no price for ${code}`);
  return v;
};

/** priceOf by productCode under a markup × FX rule (defaults are the brief's 1.5 × 4.00). */
export const priceWith = (markup: string, fx: string, list: NormalizedProduct[] = products) =>
  lookup(new Map(list.map((p) => [p.productCode, defaultPriceMyr(p.netPriceUsd, { markup: dec(markup), fxUsdMyr: dec(fx) })])));
export const price = priceWith("1.5", "4.00");

/** Default prices, each moved by a seeded uniform random factor in [-3%, +3%], rounded to 2 dp. */
export function perturbed(seed: number): (code: string) => Decimal {
  let s = seed;
  const rnd = () => {
    // mulberry32
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return lookup(new Map(products.map((p) => [p.productCode, round2(price(p.productCode).mul(dec(1 + (rnd() * 2 - 1) * 0.03)))])));
}

export const groupKey = (l: { destinationKey: string; productType: string }) => `${l.destinationKey}|${l.productType}`;
export const countPerGroup = (r: GroupingResult) =>
  r.listings.reduce<Record<string, number>>((m, l) => ({ ...m, [groupKey(l)]: (m[groupKey(l)] ?? 0) + 1 }), {});
export const dayRange = (l: ListingPlan) => `${l.tier2.options[0]}–${l.tier2.options.at(-1)}`;
export const mixesTopTier = (l: ListingPlan) =>
  l.tier1.options.length > 1 && l.tier1.options.some((o) => o === "Unlimited" || o === "100GB/Day");
