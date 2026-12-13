import { Prisma } from "../generated/prisma/client.js";
import type { EventSource } from "../generated/prisma/enums.js";

type InboxDb = Pick<Prisma.TransactionClient, "inboundEvent">;

/**
 * Stores an inbound webhook event once per (source, dedupeKey): `INSERT … ON CONFLICT DO NOTHING RETURNING`, so concurrent
 * duplicates are safe. A repeat returns the stored row's id with `created: false`. Decorator-free; shared by every webhook route.
 */
export async function insertInboundEvent(
  db: InboxDb,
  e: { source: EventSource; dedupeKey: string; kind: string; payload: unknown; signatureValid: boolean },
): Promise<{ id: string; created: boolean }> {
  const payload = e.payload === undefined || e.payload === null ? Prisma.JsonNull : (e.payload as Prisma.InputJsonValue);
  const [row] = await db.inboundEvent.createManyAndReturn({
    data: [{ source: e.source, dedupeKey: e.dedupeKey, kind: e.kind, payload, signatureValid: e.signatureValid }],
    skipDuplicates: true,
    select: { id: true },
  });
  if (row) return { id: row.id, created: true };
  const existing = await db.inboundEvent.findUniqueOrThrow({ where: { source_dedupeKey: { source: e.source, dedupeKey: e.dedupeKey } }, select: { id: true } });
  return { id: existing.id, created: false };
}
