import { Injectable, NotFoundException } from "@nestjs/common";
import { DomainError } from "../common/domain-error.js";
import { assertMoneyInput, dec, type Decimal } from "../common/money.js";
import { Prisma, type Variation } from "../generated/prisma/client.js";
import { RULES } from "../listings/rules.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { defaultPriceMyr, withinRatio } from "./price.js";

type Tx = Prisma.TransactionClient;
type Cfg = { markup: Decimal; fxUsdMyr: Decimal };

const minMax = (ds: Decimal[]) => ({
  min: ds.reduce((a, b) => (b.lt(a) ? b : a)),
  max: ds.reduce((a, b) => (b.gt(a) ? b : a)),
});

function parsePositive(v: string, maxDp: number): Decimal {
  if (!/^\d+(\.\d+)?$/.test(v.trim())) throw new DomainError("INVALID_CONFIG");
  const d = dec(v.trim());
  if (d.lte(0) || d.decimalPlaces() > maxDp) throw new DomainError("INVALID_CONFIG");
  return d;
}

@Injectable()
export class PricingService {
  constructor(private readonly db: PrismaService) {}

  async setPriceOverride(variationId: string, priceMyr: string | null): Promise<Variation> {
    const override = priceMyr === null ? null : assertMoneyInput(priceMyr);
    return this.db.$transaction(async (tx) => {
      const v = await tx.variation.findUnique({ where: { id: variationId }, include: { product: true } });
      if (!v) throw new NotFoundException("variation not found");
      // Serialise concurrent edits on one listing so the 7x check sees committed siblings.
      await tx.$queryRaw`SELECT id FROM "Listing" WHERE id = ${v.listingId} FOR UPDATE`;
      const cfg = await this.config(tx);
      const price = override ?? defaultPriceMyr(v.product.netPriceUsd, cfg);
      if (v.channel === "SHOPEE") {
        const siblings = await tx.variation.findMany({ where: { listingId: v.listingId, id: { not: v.id } }, select: { priceMyr: true } });
        const prices = [...siblings.map((s) => s.priceMyr), price];
        if (!withinRatio(prices, RULES.SHOPEE.maxRatio!)) {
          const { min, max } = minMax(prices);
          throw new DomainError("SHOPEE_PRICE_RATIO", { listingId: v.listingId, min: min.toFixed(2), max: max.toFixed(2) });
        }
      }
      return tx.variation.update({ where: { id: v.id }, data: { priceOverrideMyr: override, priceMyr: price } });
    });
  }

  async updatePricingConfig(input: { markup: string; fxUsdMyr: string }): Promise<{ repriced: number }> {
    const cfg: Cfg = { markup: parsePositive(input.markup, 4), fxUsdMyr: parsePositive(input.fxUsdMyr, 8) };
    return this.db.$transaction(async (tx) => {
      await this.lockShopeeListings(tx);
      const vars = await tx.variation.findMany({ include: { product: { select: { netPriceUsd: true } } } });
      const next = new Map<string, Decimal>();
      for (const v of vars) next.set(v.id, v.priceOverrideMyr ?? defaultPriceMyr(v.product.netPriceUsd, cfg));
      const offending = this.violatingListings(vars, next);
      if (offending.length) throw new DomainError("SHOPEE_PRICE_RATIO", { listingIds: offending });
      const changed = vars.filter((v) => !next.get(v.id)!.eq(v.priceMyr));
      await this.applyPrices(tx, changed, next);
      await tx.pricingConfig.upsert({
        where: { id: 1 },
        create: { id: 1, markup: cfg.markup, fxUsdMyr: cfg.fxUsdMyr },
        update: { markup: cfg.markup, fxUsdMyr: cfg.fxUsdMyr },
      });
      return { repriced: changed.length };
    });
  }

  /** After a provider cost change: reprice non-overridden variations; Shopee listings that would break 7x stay unchanged. */
  async repriceProducts(productCodes: string[]): Promise<{ repriced: number; violations: string[] }> {
    if (productCodes.length === 0) return { repriced: 0, violations: [] };
    return this.db.$transaction(async (tx) => {
      const cfg = await this.config(tx);
      const listingIds = (await tx.variation.findMany({ where: { productCode: { in: productCodes } }, select: { listingId: true }, distinct: ["listingId"] })).map((r) => r.listingId);
      await this.lockShopeeListings(tx, listingIds);
      const vars = await tx.variation.findMany({ where: { listingId: { in: listingIds } }, include: { product: { select: { netPriceUsd: true } } } });
      const next = new Map<string, Decimal>();
      for (const v of vars) {
        const target = productCodes.includes(v.productCode) && v.priceOverrideMyr === null ? defaultPriceMyr(v.product.netPriceUsd, cfg) : v.priceMyr;
        next.set(v.id, target);
      }
      const violations = this.violatingListings(vars, next);
      const bad = new Set(violations);
      const changed = vars.filter((v) => !bad.has(v.listingId) && !next.get(v.id)!.eq(v.priceMyr));
      await this.applyPrices(tx, changed, next);
      return { repriced: changed.length, violations };
    });
  }

  /**
   * The per-listing lock setPriceOverride takes, on every Shopee listing (or those of `ids`) in id order, before their
   * prices are read: a concurrent override and a repricing never check 7× against each other's uncommitted prices.
   */
  private async lockShopeeListings(tx: Tx, ids?: string[]): Promise<void> {
    if (ids?.length === 0) return;
    const only = ids ? Prisma.sql`AND id IN (${Prisma.join(ids)})` : Prisma.empty;
    await tx.$queryRaw`SELECT id FROM "Listing" WHERE channel = 'SHOPEE' ${only} ORDER BY id FOR UPDATE`;
  }

  private async config(tx: Tx): Promise<Cfg> {
    const c = await tx.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
    return { markup: c.markup, fxUsdMyr: c.fxUsdMyr };
  }

  private violatingListings(vars: { id: string; listingId: string; channel: string }[], next: Map<string, Decimal>): string[] {
    const byListing = new Map<string, Decimal[]>();
    for (const v of vars) {
      if (v.channel !== "SHOPEE") continue;
      byListing.set(v.listingId, [...(byListing.get(v.listingId) ?? []), next.get(v.id)!]);
    }
    return [...byListing].filter(([, ps]) => !withinRatio(ps, RULES.SHOPEE.maxRatio!)).map(([id]) => id);
  }

  private async applyPrices(tx: Tx, changed: { id: string }[], next: Map<string, Decimal>): Promise<void> {
    for (let i = 0; i < changed.length; i += 100) {
      await Promise.all(changed.slice(i, i + 100).map((v) => tx.variation.update({ where: { id: v.id }, data: { priceMyr: next.get(v.id)! } })));
    }
  }
}
