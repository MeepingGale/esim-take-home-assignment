import { describe, expect, it } from "vitest";
import { normalizeProduct } from "../../src/catalogue/normalize.js";
import { all, byCode } from "./helpers.js";

const countBy = <T>(xs: T[], key: (x: T) => string) =>
  xs.reduce<Record<string, number>>((m, x) => ({ ...m, [key(x)]: (m[key(x)] ?? 0) + 1 }), {});

describe("normalizeProduct", () => {
  it("R1.1 normalizes all 570 products into 10 destination×type groups", () => {
    const groups = countBy(all.map(normalizeProduct), (p) => `${p.destinationKey}|${p.productType}`);
    expect(all).toHaveLength(570);
    expect(Object.keys(groups)).toHaveLength(10);
    expect(groups["HK-MO|DAILY_PACK"]).toBe(120);
    expect(groups["CN|DAILY_PACK"]).toBe(60);
    expect(groups["VN|DATA_PACK"]).toBe(42);
  });
  it("R1.1 detects Unlimited day passes without highSpeed", () =>
    expect(all.map(normalizeProduct).filter((p) => p.allowanceLabel === "Unlimited")).toHaveLength(60));
  it("R1.1 labels HK 100GB/Day from fields, not the -Unlimited code suffix", () => {
    const p = normalizeProduct(byCode("A-0136-ES-AU-ab2-D-1D/60D-Unlimited"));
    expect(p.allowanceLabel).toBe("100GB/Day");
    expect(p.allowanceRank).toBe(100);
    expect(p.destinationKey).toBe("HK-MO");
    expect(p.destinationName).toBe("Hong Kong & Macau");
  });
  it("R1.1 ranks and labels daily, unlimited and data packs", () => {
    const n = all.map(normalizeProduct);
    expect(n.find((p) => p.allowanceLabel === "Unlimited")!.allowanceRank).toBe(1000);
    expect(n.find((p) => p.allowanceLabel === "1GB/Day")!.allowanceRank).toBe(1);
    const d = normalizeProduct(byCode("A-0047-ES-AU-MQ-T-K7-3D/60D-5GB"));
    expect(d).toMatchObject({ allowanceLabel: "5GB", allowanceRank: 5, usageDays: 3, validityDays: 60, destinationName: "China" });
    expect(d.netPriceUsd.toString()).toBe("4.64");
    expect(new Set(n.map((p) => p.destinationName)).size).toBe(5);
  });
});
