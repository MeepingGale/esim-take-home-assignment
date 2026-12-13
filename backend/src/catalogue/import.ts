import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import { normalizeProduct, type NormalizedProduct, type RawProduct } from "./normalize.js";

export type ImportResult = { created: number; updated: number; unchanged: number; offSale: number; changedPriceCodes: string[] };

const PAGE_SIZE = 100;

export async function fetchAllProducts(
  fetchPage: (pageNum: number, pageSize: number) => Promise<{ total: number; list: RawProduct[] }>,
): Promise<RawProduct[]> {
  const out: RawProduct[] = [];
  for (let page = 1; ; page++) {
    const { total, list } = await fetchPage(page, PAGE_SIZE);
    out.push(...list);
    if (out.length >= total || list.length === 0) return out;
  }
}

type Stored = Awaited<ReturnType<PrismaClient["providerProduct"]["findMany"]>>[number];

function unchanged(s: Stored, n: NormalizedProduct): boolean {
  return (
    s.onSale &&
    s.name === n.raw.productName &&
    s.productType === n.productType &&
    s.allowanceLabel === n.allowanceLabel &&
    s.allowanceRank === n.allowanceRank &&
    s.usageDays === n.usageDays &&
    s.validityDays === n.validityDays &&
    s.destinationKey === n.destinationKey &&
    s.netPriceUsd.eq(n.netPriceUsd)
  );
}

const data = (n: NormalizedProduct, now: Date) => ({
  destinationKey: n.destinationKey,
  productType: n.productType,
  name: n.raw.productName,
  allowanceLabel: n.allowanceLabel,
  allowanceRank: n.allowanceRank,
  usageDays: n.usageDays,
  validityDays: n.validityDays,
  netPriceUsd: n.netPriceUsd,
  onSale: true,
  cardType: n.raw.cardType ?? null,
  raw: n.raw as Prisma.InputJsonValue,
  syncedAt: now,
});

/** Upsert by productCode; products absent from the feed go off sale (never deleted). One transaction, no HTTP inside. */
export async function importCatalogue(db: PrismaClient, products: RawProduct[], now: Date): Promise<ImportResult> {
  const normalized = products.map(normalizeProduct);
  const result: ImportResult = { created: 0, updated: 0, unchanged: 0, offSale: 0, changedPriceCodes: [] };

  await db.$transaction(
    async (tx) => {
      const stored = new Map((await tx.providerProduct.findMany()).map((s) => [s.productCode, s]));
      const seen = new Set(normalized.map((n) => n.productCode));

      for (const n of new Map(normalized.map((n) => [n.destinationKey, n])).values()) {
        await tx.destination.upsert({
          where: { key: n.destinationKey },
          create: { key: n.destinationKey, name: n.destinationName, countryCodes: n.countryCodes },
          update: { name: n.destinationName, countryCodes: n.countryCodes },
        });
      }

      const toCreate: NormalizedProduct[] = [];
      for (const n of normalized) {
        const s = stored.get(n.productCode);
        if (!s) toCreate.push(n);
        else if (unchanged(s, n)) result.unchanged++;
        else {
          result.updated++;
          if (!s.netPriceUsd.eq(n.netPriceUsd)) result.changedPriceCodes.push(n.productCode);
          await tx.providerProduct.update({ where: { productCode: n.productCode }, data: data(n, now) });
        }
      }
      if (toCreate.length > 0) {
        await tx.providerProduct.createMany({ data: toCreate.map((n) => ({ productCode: n.productCode, ...data(n, now) })) });
        result.created = toCreate.length;
      }

      const missing = [...stored.values()].filter((s) => s.onSale && !seen.has(s.productCode)).map((s) => s.productCode);
      if (missing.length > 0) {
        await tx.providerProduct.updateMany({ where: { productCode: { in: missing } }, data: { onSale: false } });
        result.offSale = missing.length;
      }
    },
    { timeout: 60_000, maxWait: 10_000 },
  );
  return result;
}
