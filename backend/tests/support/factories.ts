import { dec } from "../../src/common/money.js";
import type { Channel } from "../../src/generated/prisma/enums.js";
import type { PurchaseService } from "../../src/orders/purchase.service.js";
import type { NormalizedOrder } from "../../src/orders/types.js";
import type { PrismaService } from "../../src/prisma/prisma.service.js";

type Line = NormalizedOrder["items"][number];

let seq = 0;

/** One order line; `externalLineId` is unique across the test run. */
export function line(productCode: string, quantity = 1, unitPriceMyr = "25.00"): Line {
  return { externalLineId: `L${++seq}`, productCode, quantity, unitPriceMyr: dec(unitPriceMyr) };
}

/** A paid Shopee order (unique `externalOrderId`) whose total is the sum of its lines. */
export function order(over: Partial<NormalizedOrder> = {}): NormalizedOrder {
  const items = over.items ?? [];
  const totalPaidMyr = items.reduce((sum, i) => sum.plus(i.unitPriceMyr.times(i.quantity)), dec(0));
  return {
    channel: "SHOPEE",
    externalOrderId: `261212${String(++seq).padStart(6, "0")}ABC`,
    buyer: { email: "buyer@example.com", name: "Test Buyer", ref: "buyer-1" },
    paidAt: new Date("2026-12-12T00:00:00Z"),
    totalPaidMyr,
    raw: { source: "factory" },
    ...over,
    items,
  };
}

/** `n` distinct product codes that have a variation on `channel`. */
export async function mappedCodes(db: PrismaService, channel: Channel, n: number): Promise<string[]> {
  const vs = await db.variation.findMany({ where: { channel }, orderBy: { productCode: "asc" }, take: n, select: { productCode: true } });
  if (vs.length < n) throw new Error(`only ${vs.length} mapped ${channel} codes`);
  return vs.map((v) => v.productCode);
}

/** Runs purchase sweeps until one sends nothing; returns the total sent. */
export async function drain(purchase: PurchaseService): Promise<number> {
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const n = await purchase.runPurchaseSweep();
    if (n === 0) return total;
    total += n;
  }
  throw new Error("drain did not settle after 100 sweeps");
}
