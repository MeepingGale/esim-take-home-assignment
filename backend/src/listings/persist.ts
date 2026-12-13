import type { PrismaClient } from "../generated/prisma/client.js";
import type { Channel } from "../generated/prisma/enums.js";
import type { GroupingResult } from "./group.js";

export type PersistResult = { created: number; skipped: "CHANNEL_ALREADY_HAS_LISTINGS" | null };

/** Writes a channel's grouping in one transaction. A channel that already has listings is never touched. */
export async function persistGrouping(db: PrismaClient, result: GroupingResult): Promise<PersistResult> {
  return db.$transaction(async (tx) => {
    if ((await tx.listing.count({ where: { channel: result.channel } })) > 0) return { created: 0, skipped: "CHANNEL_ALREADY_HAS_LISTINGS" as const };
    for (const l of result.listings) {
      await tx.listing.create({
        data: {
          channel: l.channel,
          destinationKey: l.destinationKey,
          productType: l.productType,
          title: l.title,
          // the storefront is ours, so its listings go live at once; marketplace listings stay DRAFT until published there
          status: l.channel === "WEBSITE" ? "LIVE" : "DRAFT",
          tier1Name: l.tier1.name,
          tier2Name: l.tier2.name,
          variations: {
            create: l.variations.map((v) => ({
              channel: l.channel,
              productCode: v.productCode,
              tier1Value: v.tier1Value,
              tier2Value: v.tier2Value,
              priceMyr: v.priceMyr,
              priceOverrideMyr: null,
              pushedPriceMyr: null,
            })),
          },
        },
      });
    }
    return { created: result.listings.length, skipped: null };
  });
}

/** Product codes with no variation on the channel. */
export async function unassignedProducts(db: PrismaClient, channel: Channel): Promise<string[]> {
  const rows = await db.providerProduct.findMany({
    where: { variations: { none: { channel } } },
    select: { productCode: true },
    orderBy: { productCode: "asc" },
  });
  return rows.map((r) => r.productCode);
}
