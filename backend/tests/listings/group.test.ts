import { describe, expect, it } from "vitest";
import { dec, type Decimal } from "../../src/common/money.js";
import { groupCatalogue, type GroupingResult, type ListingPlan, validateGrouping } from "../../src/listings/group.js";
import { RULES } from "../../src/listings/rules.js";
import { countPerGroup, dayRange, groupKey, mixesTopTier, price, priceWith, products } from "./helpers.js";

const shopee = groupCatalogue(products, RULES.SHOPEE, price);
const lazada = groupCatalogue(products, RULES.LAZADA, price);

const inGroup = (r: GroupingResult, key: string) => r.listings.filter((l) => groupKey(l) === key);
const shape = (l: ListingPlan) => [l.tier1.options, dayRange(l), l.variations.length, l.priceMin.toFixed(2), l.priceMax.toFixed(2)];
const worst = (ls: ListingPlan[]) => ls.reduce<Decimal>((m, l) => (l.ratio.gt(m) ? l.ratio : m), dec(0));
const codeSets = (r: GroupingResult) => r.listings.map((l) => l.variations.map((v) => v.productCode).sort());

describe("groupCatalogue", () => {
  it("R1.3 Shopee needs 35 listings, drops nothing, never mixes Unlimited/100GB with lower tiers", () => {
    expect(shopee.listings).toHaveLength(35);
    expect(shopee.dropped).toEqual([]);
    expect(countPerGroup(shopee)).toEqual({
      "CN|DAILY_PACK": 5, "CN|DATA_PACK": 2, "HK-MO|DAILY_PACK": 5, "HK-MO|DATA_PACK": 2, "SG|DAILY_PACK": 5,
      "SG|DATA_PACK": 2, "TH|DAILY_PACK": 5, "TH|DATA_PACK": 2, "VN|DAILY_PACK": 5, "VN|DATA_PACK": 2,
    });
    expect(shopee.listings.filter(mixesTopTier)).toEqual([]);
  });

  it("R1.3 HK Shopee day passes: 1/2/3GB × 1–5, 6–14, 15–30 and 100GB/Day × 1–5, 6–30; worst ratio 5.96", () => {
    const hk = inGroup(shopee, "HK-MO|DAILY_PACK");
    const low = ["1GB/Day", "2GB/Day", "3GB/Day"];
    expect(hk.map(shape)).toEqual([
      [low, "1–5", 15, "6.72", "40.08"],
      [low, "6–14", 27, "20.16", "108.60"],
      [low, "15–30", 48, "46.56", "225.00"],
      [["100GB/Day"], "1–5", 5, "16.08", "64.68"],
      [["100GB/Day"], "6–30", 25, "77.64", "372.36"],
    ]);
    expect(hk.map((l) => l.title)).toEqual([
      "Hong Kong & Macau Daily 1GB/2GB/3GB, 1–5 Days",
      "Hong Kong & Macau Daily 1GB/2GB/3GB, 6–14 Days",
      "Hong Kong & Macau Daily 1GB/2GB/3GB, 15–30 Days",
      "Hong Kong & Macau Daily 100GB, 1–5 Days",
      "Hong Kong & Macau Daily 100GB, 6–30 Days",
    ]);
    expect(worst(hk).toFixed(2)).toBe("5.96");
    expect(worst(shopee.listings).toFixed(2)).toBe("5.96");
  });

  it("R1.3 China data plans match the brief's example exactly", () => {
    const cn = shopee.listings.filter((l) => l.destinationKey === "CN" && l.productType === "DATA_PACK");
    expect(cn.map((l) => [l.tier1.options, l.priceMin.toFixed(2), l.priceMax.toFixed(2)])).toEqual([
      [["1GB", "3GB", "5GB"], "7.32", "31.44"],
      [["10GB", "20GB", "30GB", "50GB"], "43.92", "230.40"],
    ]);
    expect(cn.map((l) => l.title)).toEqual(["China Data Plan 1–5GB, 3–30 Days", "China Data Plan 10–50GB, 3–30 Days"]);
    expect(cn.map((l) => l.tier2.options)).toEqual([["3", "5", "7", "10", "15", "30"], ["3", "5", "7", "10", "15", "30"]]);
  });

  it("R1.3 sensitivity: prefer-separate gives 34; separate + 20 options/tier gives 36", () => {
    const preferRules = { ...RULES.SHOPEE, topTier: "prefer-separate" as const };
    const prefer = groupCatalogue(products, preferRules, price);
    expect(prefer.listings).toHaveLength(34);
    expect(inGroup(prefer, "HK-MO|DAILY_PACK").map(shape)).toEqual([
      [["1GB/Day", "2GB/Day", "3GB/Day", "100GB/Day"], "1–3", 12, "6.72", "40.32"],
      [["1GB/Day", "2GB/Day", "3GB/Day", "100GB/Day"], "4–7", 16, "14.88", "89.76"],
      [["1GB/Day", "2GB/Day"], "8–30", 46, "25.68", "162.96"],
      [["3GB/Day", "100GB/Day"], "8–30", 46, "62.04", "372.36"],
    ]);
    expect(validateGrouping(prefer, products, preferRules, price)).toEqual([]);

    const cappedRules = { ...RULES.SHOPEE, maxOptionsPerTier: 20 };
    const capped = groupCatalogue(products, cappedRules, price);
    expect(capped.listings).toHaveLength(36);
    expect(validateGrouping(capped, products, cappedRules, price)).toEqual([]);
  });

  it("R1.4 Lazada needs 11; HK day passes split 1GB/2GB × 1–30 and 3GB/100GB/Day × 1–30 (60 SKUs each)", () => {
    expect(lazada.listings).toHaveLength(11);
    expect(lazada.dropped).toEqual([]);
    expect(inGroup(lazada, "HK-MO|DAILY_PACK").map(shape)).toEqual([
      [["1GB/Day", "2GB/Day"], "1–30", 60, "6.72", "162.96"],
      [["3GB/Day", "100GB/Day"], "1–30", 60, "9.84", "372.36"],
    ]);
    expect(Object.values(countPerGroup(lazada)).filter((n) => n !== 1)).toEqual([2]);
  });

  it("R1.6 website has one listing per destination × type (10)", () => {
    const web = groupCatalogue(products, RULES.WEBSITE, price);
    expect(web.listings).toHaveLength(10);
    expect(Object.values(countPerGroup(web))).toEqual(Array(10).fill(1));
    expect(inGroup(web, "HK-MO|DAILY_PACK")[0]!.variations).toHaveLength(120);
  });

  it("R1.3 grouping is deterministic", () => {
    expect(groupCatalogue(products, RULES.SHOPEE, price)).toEqual(shopee);
    expect(groupCatalogue([...products].reverse(), RULES.SHOPEE, price)).toEqual(shopee);
  });

  it("R1.3 markup/FX changes do not change the Shopee partition", () => {
    const other = groupCatalogue(products, RULES.SHOPEE, priceWith("1.3", "4.7"));
    expect(codeSets(other)).toEqual(codeSets(shopee));
  });

  it("R1.5 a product duplicating another's destination, type, allowance and days is dropped with a reason", () => {
    const orig = products.find((p) => p.productCode === "A-0047-ES-AU-MQ-T-K7-3D/60D-5GB")!;
    const withDup = [...products, { ...orig, productCode: `${orig.productCode}-DUP` }];
    const r = groupCatalogue(withDup, RULES.SHOPEE, priceWith("1.5", "4.00", withDup));
    expect(r.listings).toHaveLength(35);
    expect(r.dropped).toEqual([{ productCode: `${orig.productCode}-DUP`, reason: expect.stringContaining(orig.productCode) }]);
    expect(validateGrouping(r, withDup, RULES.SHOPEE, priceWith("1.5", "4.00", withDup))).toEqual([]);
  });

  it("R1.2 a missing product leaves a hole that no listing spans", () => {
    const without = products.filter((p) => p.productCode !== "A-0136-ES-AU-ab2-D-13D/60D-1GB");
    const r = groupCatalogue(without, RULES.SHOPEE, price);
    expect(r.dropped).toEqual([]);
    expect(r.listings.flatMap((l) => l.variations)).toHaveLength(569);
    expect(validateGrouping(r, without, RULES.SHOPEE, price)).toEqual([]);
  });
});

describe("validateGrouping", () => {
  it("R1.3 checks the Shopee ratio on unrounded Decimals: exactly 7× passes, one sen more fails", () => {
    const hk = shopee.listings.find((l) => l.title === "Hong Kong & Macau Daily 1GB/2GB/3GB, 1–5 Days")!;
    const top = hk.variations.find((v) => v.priceMyr.eq(hk.priceMax))!.productCode;
    const raise = (to: string) => (code: string) => (code === top ? dec(to) : price(code)); // min is 6.72, 7 × 6.72 = 47.04
    expect(validateGrouping(shopee, products, RULES.SHOPEE, raise("47.04"))).toEqual([]);
    expect(validateGrouping(shopee, products, RULES.SHOPEE, raise("47.05"))).toEqual([expect.stringContaining("ratio")]);
  });

  it("R1.3 rejects Lazada's grouping under Shopee rules (SKUs, ratio, Unlimited/100GB mixed with lower tiers)", () => {
    const asShopee = { ...lazada, channel: "SHOPEE" as const, listings: lazada.listings.map((l) => ({ ...l, channel: "SHOPEE" as const })) };
    const v = validateGrouping(asShopee, products, RULES.SHOPEE, price).join("\n");
    expect(v).toContain("Hong Kong & Macau Daily 3GB/100GB, 1–30 Days: 60 SKUs > 50");
    expect(v).toMatch(/Hong Kong & Macau Daily 3GB\/100GB, 1–30 Days: ratio .* > 7/);
    expect(v).toContain("Hong Kong & Macau Daily 3GB/100GB, 1–30 Days: mixes Unlimited/100GB/Day with lower tiers");
    expect(validateGrouping(lazada, products, RULES.LAZADA, price)).toEqual([]);
  });

  it("R1.2 rejects non-rectangles, foreign, unknown or mislabelled products, the wrong channel and too many options per tier", () => {
    const [first, ...rest] = shopee.listings; // China Daily 1GB/2GB/3GB, 1–3 Days; variations tier-major
    const at = first!.title;
    const [v0, v1, ...vs] = first!.variations;
    const check = (variations: ListingPlan["variations"]) =>
      validateGrouping({ ...shopee, listings: [{ ...first!, variations }, ...rest] }, products, RULES.SHOPEE, price).join("\n");
    expect(check([v1!, ...vs])).toContain(`${at}: 8 of 3 × 3 combinations (not a full grid)`);
    const sg = shopee.listings.find((l) => l.destinationKey === "SG" && l.productType === "DAILY_PACK")!.variations[0]!;
    expect(check([sg, v1!, ...vs])).toContain(`${at}: ${sg.productCode} belongs to SG DAILY_PACK`);
    expect(check([{ ...v0!, productCode: "NOT-A-PRODUCT" }, v1!, ...vs])).toContain(`${at}: unknown product NOT-A-PRODUCT`);
    expect(check([{ ...v0!, tier2Value: "2" }, { ...v1!, tier2Value: "1" }, ...vs])).toContain(`${at}: ${v0!.productCode} is not 1GB/Day × 2`);
    expect(validateGrouping(shopee, products, RULES.LAZADA, price)).toContain("grouping is for SHOPEE, rules are for LAZADA");
    expect(validateGrouping(lazada, products, { ...RULES.LAZADA, maxOptionsPerTier: 20 }, price)).toContain(
      "Hong Kong & Macau Daily 1GB/2GB, 1–30 Days: more than 20 options in a tier",
    );
  });

  it("R1.5 reports products listed twice or not at all", () => {
    const [first, ...rest] = shopee.listings;
    expect(validateGrouping({ ...shopee, listings: rest }, products, RULES.SHOPEE, price)).toHaveLength(first!.variations.length);
    expect(validateGrouping({ ...shopee, listings: [first!, ...shopee.listings] }, products, RULES.SHOPEE, price)).toEqual(
      first!.variations.map((v) => expect.stringContaining(`${v.productCode} appears twice`)),
    );
  });
});
