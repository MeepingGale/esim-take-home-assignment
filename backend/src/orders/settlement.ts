import type { Decimal } from "../common/money.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { SettlementSource } from "../generated/prisma/enums.js";

export type SettlementLineInput = {
  channel: "SHOPEE" | "LAZADA";
  externalOrderId: string;
  source: SettlementSource;
  /** Unique per (source, externalRef): re-reading the same escrow/finance row updates it in place. */
  externalRef: string;
  feeName: string;
  /** Signed MYR amount. */
  amountMyr: Decimal;
  /** False while the marketplace may still change the figure (Shopee escrow before COMPLETED). */
  final: boolean;
  raw: unknown;
};

type SettlementDb = Pick<Prisma.TransactionClient, "order" | "settlementLine">;

/** Upserts settlement lines on (source, externalRef); a line whose order is unknown is skipped. Returns how many got stored. */
export async function upsertSettlementLines(db: SettlementDb, lines: SettlementLineInput[]): Promise<number> {
  let stored = 0;
  for (const l of lines) {
    const order = await db.order.findUnique({ where: { channel_externalOrderId: { channel: l.channel, externalOrderId: l.externalOrderId } }, select: { id: true } });
    if (!order) continue;
    const data = { feeName: l.feeName, amountMyr: l.amountMyr, final: l.final, raw: l.raw as Prisma.InputJsonValue };
    await db.settlementLine.upsert({
      where: { source_externalRef: { source: l.source, externalRef: l.externalRef } },
      create: { orderId: order.id, source: l.source, externalRef: l.externalRef, ...data },
      update: data,
    });
    stored++;
  }
  return stored;
}
