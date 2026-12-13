import { describe, expect, it } from "vitest";
import { pickVariation, productTypeLabel, type ShopListing } from "./variation";

const cnDaily: ShopListing = {
  id: "l1",
  destinationKey: "CN",
  destinationName: "China",
  productType: "DAILY",
  title: "China Daily",
  tier1: { name: "Data", options: ["1GB/Day", "2GB/Day"] },
  tier2: { name: "Days", options: ["5", "7"] },
  priceMin: "10.00",
  priceMax: "30.00",
  variations: [
    { productCode: "A-0047-ES-AU-K7-MQ-D-5D/60D-1GB", tier1Value: "1GB/Day", tier2Value: "5", priceMyr: "10.00" },
    { productCode: "A-0047-ES-AU-K7-MQ-D-7D/60D-2GB", tier1Value: "2GB/Day", tier2Value: "7", priceMyr: "30.00" },
  ],
};

describe("variation", () => {
  it("R1.6 picks the variation for a Data × Days choice", () =>
    expect(pickVariation(cnDaily, "2GB/Day", "7")?.productCode).toBe("A-0047-ES-AU-K7-MQ-D-7D/60D-2GB"));
  it("R1.6 returns undefined for a combination outside the listing", () =>
    expect(pickVariation(cnDaily, "1GB/Day", "7")).toBeUndefined());
});

describe("R1.6 product type", () => {
  it("R1.6 names the listing type for the shop", () => {
    expect(productTypeLabel("DAILY_PACK")).toBe("Day pass");
    expect(productTypeLabel("DATA_PACK")).toBe("Data plan");
  });
});
