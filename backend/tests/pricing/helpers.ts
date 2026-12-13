import { PricingService } from "../../src/pricing/pricing.service.js";
import { PricePushService } from "../../src/pricing/price-push.service.js";
import { dec, type Decimal } from "../../src/common/money.js";
import type { Channel } from "../../src/generated/prisma/enums.js";
import type { TestApp } from "../support/app.js";

export { TEST_ADMIN_KEY as KEY } from "../support/app.js";
export const pricing = (t: TestApp) => t.app.get(PricingService);
export const push = (t: TestApp) => t.app.get(PricePushService);

export async function listingVars(t: TestApp, listingId: string) {
  const vars = await t.db.variation.findMany({ where: { listingId } });
  return vars.sort((a, b) => a.priceMyr.cmp(b.priceMyr));
}

/** The listing on `channel` with the highest max/min ratio, with its variations sorted by price. */
export async function tightestListing(t: TestApp, channel: Channel) {
  const listings = await t.db.listing.findMany({ where: { channel }, include: { variations: true } });
  let best = listings[0]!;
  let bestRatio = dec(0);
  for (const l of listings) {
    const ps = l.variations.map((v) => v.priceMyr);
    const ratio = ps.reduce((a, b) => (b.gt(a) ? b : a)).div(ps.reduce((a, b) => (b.lt(a) ? b : a)));
    if (ratio.gt(bestRatio)) [best, bestRatio] = [l, ratio];
  }
  const vars = best.variations.sort((a, b) => a.priceMyr.cmp(b.priceMyr));
  return { listing: best, vars, min: vars[0]!, max: vars[vars.length - 1]! };
}

export const markAllPushed = (t: TestApp) => t.db.$executeRaw`UPDATE "Variation" SET "pushedPriceMyr" = "priceMyr"`;
export const str = (d: Decimal) => d.toFixed(2);

/** Marks every Shopee/Lazada listing as published on its platform (external ids set), so prices are pushable. */
export async function publishAll(t: TestApp) {
  await t.db.$executeRaw`UPDATE "Listing" SET "externalItemId" = 'item-' || id WHERE channel IN ('SHOPEE', 'LAZADA')`;
  await t.db.$executeRaw`UPDATE "Variation" SET "externalSkuId" = 'sku-' || id WHERE channel IN ('SHOPEE', 'LAZADA')`;
}
