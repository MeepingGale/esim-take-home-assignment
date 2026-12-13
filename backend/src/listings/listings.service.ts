import { Injectable } from "@nestjs/common";
import { normalizeProduct, type RawProduct } from "../catalogue/normalize.js";
import { dec, type Decimal } from "../common/money.js";
import type { Channel } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { droppedProducts, type GroupingResult, validateGrouping } from "./group.js";
import { persistGrouping, unassignedProducts } from "./persist.js";
import { RULES } from "./rules.js";

export type ShopListing = {
  id: string;
  destinationKey: string;
  destinationName: string;
  productType: string;
  title: string;
  tier1: { name: string; options: string[] };
  tier2: { name: string; options: string[] };
  priceMin: string;
  priceMax: string;
  variations: { productCode: string; tier1Value: string; tier2Value: string; priceMyr: string }[];
};

const min = (ds: Decimal[]) => ds.reduce((a, b) => (b.lt(a) ? b : a));
const max = (ds: Decimal[]) => ds.reduce((a, b) => (b.gt(a) ? b : a));

@Injectable()
export class ListingsService {
  constructor(private readonly db: PrismaService) {}

  persistGrouping(result: GroupingResult) {
    return persistGrouping(this.db, result);
  }

  unassignedProducts(channel: Channel) {
    return unassignedProducts(this.db, channel);
  }

  /** LIVE website listings of on-sale products, money as strings. */
  async shopListings(): Promise<ShopListing[]> {
    const listings = await this.db.listing.findMany({
      where: { channel: "WEBSITE", status: "LIVE" },
      include: { destination: true, variations: { where: { product: { onSale: true } }, include: { product: true } } },
      orderBy: [{ destinationKey: "asc" }, { productType: "asc" }, { title: "asc" }],
    });
    return listings
      .filter((l) => l.variations.length > 0)
      .map((l) => {
        const vs = [...l.variations].sort(
          (a, b) => a.product.allowanceRank - b.product.allowanceRank || a.product.usageDays - b.product.usageDays,
        );
        const tier1 = [...new Set(vs.map((v) => v.tier1Value))];
        const tier2 = [...new Set(vs.map((v) => v.tier2Value))].sort((a, b) => Number(a) - Number(b));
        const prices = vs.map((v) => v.priceMyr);
        return {
          id: l.id,
          destinationKey: l.destinationKey,
          destinationName: l.destination.name,
          productType: l.productType,
          title: l.title,
          tier1: { name: l.tier1Name, options: tier1 },
          tier2: { name: l.tier2Name, options: tier2 },
          priceMin: min(prices).toFixed(2),
          priceMax: max(prices).toFixed(2),
          variations: vs.map((v) => ({ productCode: v.productCode, tier1Value: v.tier1Value, tier2Value: v.tier2Value, priceMyr: v.priceMyr.toFixed(2) })),
        };
      });
  }

  /** Per listing: ratio, SKU count, limit check (final prices incl. overrides) and per-variation prices. */
  async adminListings(channel: Channel) {
    const [listings, products] = await Promise.all([
      this.db.listing.findMany({
        where: { channel },
        include: { variations: { include: { product: { select: { onSale: true, netPriceUsd: true, allowanceRank: true } } } } },
        orderBy: [{ destinationKey: "asc" }, { productType: "asc" }, { title: "asc" }],
      }),
      this.db.providerProduct.findMany({ select: { raw: true } }),
    ]);
    const price = new Map(listings.flatMap((l) => l.variations.map((v) => [v.productCode, v.priceOverrideMyr ?? v.priceMyr] as const)));
    const result: GroupingResult = {
      channel,
      dropped: [],
      listings: listings.map((l) => {
        const variations = l.variations.map((v) => ({ productCode: v.productCode, tier1Value: v.tier1Value, tier2Value: v.tier2Value, priceMyr: price.get(v.productCode)! }));
        const prices = variations.map((v) => v.priceMyr);
        const tiers = (pick: "tier1Value" | "tier2Value") => [...new Set(variations.map((v) => v[pick]))];
        return {
          channel,
          destinationKey: l.destinationKey,
          productType: l.productType,
          title: l.title,
          tier1: { name: "Data" as const, options: tiers("tier1Value") },
          tier2: { name: "Days" as const, options: tiers("tier2Value") },
          variations,
          priceMin: prices.length ? min(prices) : dec(0),
          priceMax: prices.length ? max(prices) : dec(0),
          ratio: prices.length ? max(prices).div(min(prices)) : dec(0),
        };
      }),
    };
    const violations = validateGrouping(result, products.map((p) => normalizeProduct(p.raw as RawProduct)), RULES[channel], (c) => price.get(c) ?? dec(0));
    return listings.map((l, i) => {
      const own = violations.filter((v) => v.startsWith(`${l.title}: `));
      return {
        id: l.id,
        title: l.title,
        destinationKey: l.destinationKey,
        productType: l.productType,
        status: l.status,
        ratio: result.listings[i].ratio.toFixed(4),
        skuCount: l.variations.length,
        limitCheck: { ok: own.length === 0, violations: own },
        // in grid order: allowance (the product's rank), then days
        variations: [...l.variations].sort((a, b) => a.product.allowanceRank - b.product.allowanceRank || Number(a.tier2Value) - Number(b.tier2Value)).map((v) => ({
          id: v.id,
          productCode: v.productCode,
          tier1Value: v.tier1Value,
          tier2Value: v.tier2Value,
          priceMyr: v.priceMyr.toFixed(2),
          priceOverrideMyr: v.priceOverrideMyr?.toFixed(2) ?? null,
          pushedPriceMyr: v.pushedPriceMyr?.toFixed(2) ?? null,
          pushError: v.pushError,
          onSale: v.product.onSale, // false: the provider stopped selling it; the marketplace SKU stays listed until delisted
          netPriceUsd: v.product.netPriceUsd.toFixed(2), // the provider's cost
        })),
      };
    });
  }

  /**
   * Coverage of the channel (R1.5): `placed` variations (off-sale products' included); on-sale products without a variation
   * that the grouping cannot place (`dropped`, with the reason); and the other on-sale products without a variation
   * (`unassigned`, e.g. new in a catalogue sync: listings are grouped at seed time only). Every on-sale product is placed,
   * dropped or unassigned.
   */
  async coverage(channel: Channel) {
    const [placed, onSale, unplaced] = await Promise.all([
      this.db.variation.count({ where: { channel } }),
      this.db.providerProduct.findMany({ where: { onSale: true }, select: { productCode: true, raw: true } }),
      this.unassignedProducts(channel).then((codes) => new Set(codes)),
    ]);
    const dropped = droppedProducts(onSale.map((p) => normalizeProduct(p.raw as RawProduct))).filter((d) => unplaced.has(d.productCode));
    const droppedCodes = new Set(dropped.map((d) => d.productCode));
    const unassigned = onSale.map((p) => p.productCode).filter((c) => unplaced.has(c) && !droppedCodes.has(c)).sort();
    return { channel, placed, dropped, unassigned };
  }
}
