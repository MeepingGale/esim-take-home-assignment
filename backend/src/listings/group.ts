import type { NormalizedProduct } from "../catalogue/normalize.js";
import type { Decimal } from "../common/money.js";
import type { Channel, ProductType } from "../generated/prisma/enums.js";
import { withinRatio } from "../pricing/price.js";
import { type ChannelRules, isTopTier, mixesTopTier } from "./rules.js";
import { type Rect, solveGrid } from "./solver.js";

export type ListingPlan = {
  channel: Channel;
  destinationKey: string;
  productType: ProductType;
  title: string;
  tier1: { name: "Data"; options: string[] };
  tier2: { name: "Days"; options: string[] };
  variations: { productCode: string; tier1Value: string; tier2Value: string; priceMyr: Decimal }[];
  priceMin: Decimal;
  priceMax: Decimal;
  ratio: Decimal;
};

export type GroupingResult = { channel: Channel; listings: ListingPlan[]; dropped: { productCode: string; reason: string }[] };

/** One destination × type: tiers in allowance order, days ascending, cells[t][d] (null = no product). */
type Group = {
  destinationKey: string;
  destinationName: string;
  productType: ProductType;
  tiers: string[];
  days: number[];
  cells: (NormalizedProduct | null)[][];
};

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Groups the catalogue into the minimum number of listings per destination × type that satisfy the
 * channel's rules (see solver.ts). Deterministic: independent of input order.
 */
export function groupCatalogue(
  products: NormalizedProduct[],
  rules: ChannelRules,
  priceOf: (code: string) => Decimal,
): GroupingResult {
  const { groups, dropped } = toGroups(products);
  const listings = groups.flatMap((g) => {
    const prices = g.cells.map((row) => row.map((p) => p && priceOf(p.productCode)));
    return solveGrid({ price: prices, topTier: g.tiers.map(isTopTier) }, rules).map((r) => toListing(g, r, prices, rules.channel));
  });
  return { channel: rules.channel, listings, dropped };
}

/** Violations of the channel's rules (empty = valid). Prices come from `priceOf`, not the stored plan. */
export function validateGrouping(
  result: GroupingResult,
  products: NormalizedProduct[],
  rules: ChannelRules,
  priceOf: (code: string) => Decimal,
): string[] {
  const byCode = new Map(products.map((p) => [p.productCode, p]));
  const seen = new Set<string>();
  const out: string[] = [];
  const place = (code: string, where: string) => {
    if (!byCode.has(code)) out.push(`${where}: unknown product ${code}`);
    else if (seen.has(code)) out.push(`${where}: ${code} appears twice`);
    seen.add(code);
  };
  if (result.channel !== rules.channel) out.push(`grouping is for ${result.channel}, rules are for ${rules.channel}`);

  for (const l of result.listings) {
    const at = l.title;
    const t1 = l.tier1.options;
    const t2 = l.tier2.options;
    const pairs = new Set<string>();
    if (l.channel !== rules.channel) out.push(`${at}: channel ${l.channel}, expected ${rules.channel}`);
    for (const v of l.variations) {
      place(v.productCode, at);
      const p = byCode.get(v.productCode);
      const pair = `${v.tier1Value} × ${v.tier2Value}`;
      if (p && (p.destinationKey !== l.destinationKey || p.productType !== l.productType))
        out.push(`${at}: ${v.productCode} belongs to ${p.destinationKey} ${p.productType}`);
      if (p && (v.tier1Value !== p.allowanceLabel || v.tier2Value !== String(p.usageDays)))
        out.push(`${at}: ${v.productCode} is not ${pair}`);
      if (!t1.includes(v.tier1Value) || !t2.includes(v.tier2Value)) out.push(`${at}: ${pair} is not among the tier options`);
      if (pairs.has(pair)) out.push(`${at}: ${pair} appears twice`);
      pairs.add(pair);
    }
    if (l.variations.length === 0) out.push(`${at}: no variations`);
    if (new Set(t1).size !== t1.length || new Set(t2).size !== t2.length) out.push(`${at}: repeated tier option`);
    if (rules.fullGrid && pairs.size !== t1.length * t2.length)
      out.push(`${at}: ${pairs.size} of ${t1.length} × ${t2.length} combinations (not a full grid)`);
    if (rules.maxOptionsPerTier !== null && Math.max(t1.length, t2.length) > rules.maxOptionsPerTier)
      out.push(`${at}: more than ${rules.maxOptionsPerTier} options in a tier`);
    if (rules.maxSkus !== null && l.variations.length > rules.maxSkus) out.push(`${at}: ${l.variations.length} SKUs > ${rules.maxSkus}`);
    if (rules.maxRatio !== null) {
      const ps = l.variations.filter((v) => byCode.has(v.productCode)).map((v) => priceOf(v.productCode)); // unknown codes reported above
      if (!withinRatio(ps, rules.maxRatio)) {
        const min = ps.reduce((a, b) => (b.lt(a) ? b : a));
        const max = ps.reduce((a, b) => (b.gt(a) ? b : a));
        out.push(`${at}: ratio ${max.div(min).toFixed(4)} (${max.toFixed(2)} / ${min.toFixed(2)}) > ${rules.maxRatio.toString()}`);
      }
    }
    if (rules.topTier === "separate" && mixesTopTier(t1)) out.push(`${at}: mixes Unlimited/100GB/Day with lower tiers`);
  }

  for (const d of result.dropped) place(d.productCode, "dropped");
  for (const p of products) if (!seen.has(p.productCode)) out.push(`${p.productCode} is neither listed nor dropped`);
  return out;
}

/** Products the grouping cannot place (a duplicate cell: same destination, type, allowance and days), with the reason. */
export function droppedProducts(products: NormalizedProduct[]): GroupingResult["dropped"] {
  return toGroups(products).dropped;
}

/**
 * Destination × type grids, sorted by (destinationKey, productType). A product whose cell is taken
 * (same destination, type, allowance and days; first productCode wins) is dropped: a listing cannot
 * repeat a variation.
 */
function toGroups(products: NormalizedProduct[]): { groups: Group[]; dropped: GroupingResult["dropped"] } {
  const dropped: GroupingResult["dropped"] = [];
  const members = new Map<string, NormalizedProduct[]>();
  const taken = new Map<string, string>();
  for (const p of [...products].sort((a, b) => byString(a.productCode, b.productCode))) {
    const cell = `${p.destinationKey}|${p.productType}|${p.allowanceLabel}|${p.usageDays}`;
    const holder = taken.get(cell);
    if (holder !== undefined) {
      dropped.push({ productCode: p.productCode, reason: `duplicates ${holder} (same destination, type, allowance and days)` });
      continue;
    }
    taken.set(cell, p.productCode);
    const key = `${p.destinationKey}|${p.productType}`;
    const list = members.get(key);
    if (list) list.push(p);
    else members.set(key, [p]);
  }

  const groups = [...members.values()].map((ps): Group => {
    const ranks = new Map(ps.map((p) => [p.allowanceLabel, p.allowanceRank]));
    const tiers = [...ranks.keys()].sort((a, b) => ranks.get(a)! - ranks.get(b)! || byString(a, b));
    const days = [...new Set(ps.map((p) => p.usageDays))].sort((a, b) => a - b);
    const cells = tiers.map(() => days.map((): NormalizedProduct | null => null));
    for (const p of ps) cells[tiers.indexOf(p.allowanceLabel)][days.indexOf(p.usageDays)] = p;
    const { destinationKey, destinationName, productType } = ps[0];
    return { destinationKey, destinationName, productType, tiers, days, cells };
  });
  groups.sort((a, b) => byString(a.destinationKey, b.destinationKey) || byString(a.productType, b.productType));
  return { groups, dropped };
}

function toListing(g: Group, r: Rect, prices: (Decimal | null)[][], channel: Channel): ListingPlan {
  const variations: ListingPlan["variations"] = [];
  for (let t = r.t0; t <= r.t1; t++)
    for (let d = r.d0; d <= r.d1; d++)
      variations.push({ productCode: g.cells[t][d]!.productCode, tier1Value: g.tiers[t], tier2Value: String(g.days[d]), priceMyr: prices[t][d]! });
  const priceMin = variations.reduce((m, v) => (v.priceMyr.lt(m) ? v.priceMyr : m), variations[0].priceMyr);
  const priceMax = variations.reduce((m, v) => (v.priceMyr.gt(m) ? v.priceMyr : m), variations[0].priceMyr);
  const tiers = g.tiers.slice(r.t0, r.t1 + 1);
  const days = g.days.slice(r.d0, r.d1 + 1);
  return {
    channel,
    destinationKey: g.destinationKey,
    productType: g.productType,
    title: title(g, tiers, days),
    tier1: { name: "Data", options: tiers },
    tier2: { name: "Days", options: days.map(String) },
    variations,
    priceMin,
    priceMax,
    ratio: priceMax.div(priceMin),
  };
}

/** "China Daily 1GB/2GB/3GB, 4–12 Days", "China Daily Unlimited, 3–20 Days", "China Data Plan 1–5GB, 3–30 Days". */
function title(g: Group, tiers: string[], days: number[]): string {
  const first = days[0];
  const last = days[days.length - 1];
  const dayRange = first === last ? `${first} ${first === 1 ? "Day" : "Days"}` : `${first}–${last} Days`;
  if (g.productType === "DAILY_PACK") return `${g.destinationName} Daily ${tiers.map((t) => t.replace(/\/Day$/, "")).join("/")}, ${dayRange}`;
  const lo = tiers[0];
  const hi = tiers[tiers.length - 1];
  return `${g.destinationName} Data Plan ${lo === hi ? lo : `${lo.replace(/GB$/, "")}–${hi}`}, ${dayRange}`;
}
