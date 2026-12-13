import type { Decimal } from "../common/money.js";
import type { Channel } from "../generated/prisma/enums.js";

/** A paid order from any channel, mapped to one shape before intake. */
export type NormalizedOrder = {
  channel: Channel;
  externalOrderId: string;
  buyer: { email?: string; name?: string; ref?: string };
  paidAt: Date;
  totalPaidMyr: Decimal;
  items: { externalLineId: string; productCode: string; quantity: number; unitPriceMyr: Decimal }[];
  raw: unknown;
};
