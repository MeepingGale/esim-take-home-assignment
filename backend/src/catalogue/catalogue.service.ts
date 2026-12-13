import { Inject, Injectable } from "@nestjs/common";
import { DomainError } from "../common/domain-error.js";
import { CLOCK, PROVIDER_CLIENT } from "../common/tokens.js";
import { PricingService } from "../pricing/pricing.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import type { ProviderClient } from "../provider/client.js";
import { fetchAllProducts, importCatalogue, type ImportResult } from "./import.js";
import type { RawProduct } from "./normalize.js";

/** `violations`: ids of the Shopee listings left unchanged (would break 7×); `violationTitles`: their titles, same order. */
export type SyncResult = { fetched: number; created: number; updated: number; offSale: number; repriced: number; violations: string[]; violationTitles: string[] };

@Injectable()
export class CatalogueService {
  constructor(
    private readonly db: PrismaService,
    @Inject(PROVIDER_CLIENT) private readonly provider: ProviderClient,
    private readonly pricing: PricingService,
    @Inject(CLOCK) private readonly clock: () => Date,
  ) {}

  importCatalogue(products: RawProduct[], now: Date): Promise<ImportResult> {
    return importCatalogue(this.db, products, now);
  }

  /**
   * Re-reads the provider's product list (R1.7): new products are created, changed ones updated, vanished ones go off sale,
   * then variations of products whose cost changed are repriced (no override; a Shopee listing that would break 7× is left
   * unchanged and reported in `violations`). The worker's price push sends the new marketplace prices. A list shorter than the
   * provider's own total (or empty) imports nothing: it would take every missing product off sale.
   */
  async syncFromProvider(): Promise<SyncResult> {
    let total = 0;
    const products = await fetchAllProducts(async (pageNum, pageSize) => {
      const page = await this.provider.listProducts(pageNum, pageSize);
      total = page.total;
      return page;
    });
    if (products.length === 0 || products.length < total) throw new DomainError("CATALOGUE_INCOMPLETE", { fetched: products.length, total });
    const imported = await importCatalogue(this.db, products, this.clock());
    const { repriced, violations } = await this.pricing.repriceProducts(imported.changedPriceCodes);
    const titles = new Map((await this.db.listing.findMany({ where: { id: { in: violations } }, select: { id: true, title: true } })).map((l) => [l.id, l.title]));
    const violationTitles = violations.map((id) => titles.get(id) ?? id);
    return { fetched: products.length, created: imported.created, updated: imported.updated, offSale: imported.offSale, repriced, violations, violationTitles };
  }
}
