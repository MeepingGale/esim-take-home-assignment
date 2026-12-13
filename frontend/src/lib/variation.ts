export interface ShopVariation {
  productCode: string;
  tier1Value: string;
  tier2Value: string;
  priceMyr: string;
}

export interface ShopListing {
  id: string;
  destinationKey: string;
  destinationName: string;
  productType: string;
  title: string;
  tier1: { name: string; options: string[] };
  tier2: { name: string; options: string[] };
  priceMin: string;
  priceMax: string;
  variations: ShopVariation[];
}

export function pickVariation(listing: ShopListing, tier1: string, tier2: string): ShopVariation | undefined {
  return listing.variations.find((v) => v.tier1Value === tier1 && v.tier2Value === tier2);
}

export const productTypeLabel = (productType: string): string => (productType === "DAILY_PACK" ? "Day pass" : productType === "DATA_PACK" ? "Data plan" : productType);
