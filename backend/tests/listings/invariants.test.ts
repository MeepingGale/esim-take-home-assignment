import { describe, expect, it } from "vitest";
import { groupCatalogue, validateGrouping } from "../../src/listings/group.js";
import { RULES } from "../../src/listings/rules.js";
import { withinRatio } from "../../src/pricing/price.js";
import { byCode, perturbed, price, products } from "./helpers.js";

describe.each(["SHOPEE", "LAZADA", "WEBSITE"] as const)("%s grouping invariants", (channel) => {
  const rules = RULES[channel];
  const r = groupCatalogue(products, rules, price);

  it("R1.5 placed + dropped = 570 and no product appears twice", () => {
    const codes = [...r.listings.flatMap((l) => l.variations.map((v) => v.productCode)), ...r.dropped.map((d) => d.productCode)];
    expect(codes).toHaveLength(570);
    expect(new Set(codes)).toEqual(new Set(products.map((p) => p.productCode)));
  });

  it("R1.2 one destination, one type, ≤2 tiers, unique (tier1,tier2) pairs per listing", () => {
    for (const l of r.listings) {
      expect([l.channel, l.tier1.name, l.tier2.name]).toEqual([channel, "Data", "Days"]);
      const ps = l.variations.map((v) => byCode.get(v.productCode)!);
      expect(new Set(ps.map((p) => `${p.destinationKey}|${p.productType}`))).toEqual(new Set([`${l.destinationKey}|${l.productType}`]));
      expect(l.variations.map((v) => [v.tier1Value, v.tier2Value])).toEqual(ps.map((p) => [p.allowanceLabel, String(p.usageDays)]));
      const pairs = l.variations.map((v) => `${v.tier1Value}|${v.tier2Value}`);
      expect(new Set(pairs).size).toBe(pairs.length);
    }
  });

  it("R1.3/R1.4 SKU and ratio limits hold (Decimal, unrounded)", () => {
    expect(validateGrouping(r, products, rules, price)).toEqual([]);
    for (const l of r.listings) {
      if (rules.maxSkus !== null) expect(l.variations.length).toBeLessThanOrEqual(rules.maxSkus);
      if (rules.maxRatio !== null) expect(withinRatio(l.variations.map((v) => price(v.productCode)), rules.maxRatio)).toBe(true);
    }
  });

  it("R1.2 every listing is a full rectangle", () => {
    for (const l of r.listings) {
      const grid = l.tier1.options.flatMap((a) => l.tier2.options.map((b) => `${a}|${b}`));
      expect(l.variations.map((v) => `${v.tier1Value}|${v.tier2Value}`).sort()).toEqual(grid.sort());
    }
  });

  it("R1.3 limits still hold after a seeded ±3% random price perturbation (20 seeds)", () => {
    for (let seed = 1; seed <= 20; seed++) {
      const p = perturbed(seed);
      const g = groupCatalogue(products, rules, p);
      expect(validateGrouping(g, products, rules, p), `seed ${seed}`).toEqual([]);
      expect(g.listings.flatMap((l) => l.variations).length + g.dropped.length, `seed ${seed}`).toBe(570);
    }
  });
});
