import { Inject, Injectable } from "@nestjs/common";
import type { ChannelGateway } from "../channels/gateway.js";
import { CHANNEL_GATEWAYS } from "../common/tokens.js";
import type { Channel } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";

@Injectable()
export class PricePushService {
  constructor(
    private readonly db: PrismaService,
    @Inject(CHANNEL_GATEWAYS) private readonly gateways: Partial<Record<Channel, ChannelGateway>>,
  ) {}

  /** Pushes Shopee/Lazada variations whose price differs from the last accepted one; one call per listing. Listings not yet published on the platform (no externalItemId) stay pending. Website is never pushed. */
  async pushPendingPrices(): Promise<{ pushed: number; failed: number }> {
    const pending = await this.db.$queryRaw<{ id: string }[]>`
      SELECT v.id FROM "Variation" v
      JOIN "Listing" l ON l.id = v."listingId"
      WHERE v.channel IN ('SHOPEE', 'LAZADA') AND l."externalItemId" IS NOT NULL
        AND v."pushedPriceMyr" IS DISTINCT FROM v."priceMyr"`;
    if (pending.length === 0) return { pushed: 0, failed: 0 };
    const vars = await this.db.variation.findMany({ where: { id: { in: pending.map((p) => p.id) } }, include: { listing: true } });
    const byListing = new Map<string, typeof vars>();
    for (const v of vars) byListing.set(v.listingId, [...(byListing.get(v.listingId) ?? []), v]);

    let pushed = 0;
    let failed = 0;
    for (const group of byListing.values()) {
      const listing = group[0]!.listing;
      const gateway = this.gateways[listing.channel];
      if (!gateway) continue; // no gateway wired for this channel: stays pending
      const sent = new Map(group.map((v) => [v.productCode, v]));
      let result: Awaited<ReturnType<ChannelGateway["pushPrices"]>>;
      try {
        result = await gateway.pushPrices(
          { id: listing.id, externalItemId: listing.externalItemId },
          group.map((v) => ({ productCode: v.productCode, externalSkuId: v.externalSkuId, priceMyr: v.priceMyr })),
        );
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        result = { ok: [], failed: group.map((v) => ({ productCode: v.productCode, reason })) };
      }
      for (const code of result.ok) {
        const v = sent.get(code);
        if (!v) continue;
        await this.db.variation.update({ where: { id: v.id }, data: { pushedPriceMyr: v.priceMyr, pushError: null } });
        pushed++;
      }
      for (const f of result.failed) {
        const v = sent.get(f.productCode);
        if (!v) continue;
        await this.db.variation.update({ where: { id: v.id }, data: { pushError: f.reason } });
        failed++;
      }
    }
    return { pushed, failed };
  }
}
