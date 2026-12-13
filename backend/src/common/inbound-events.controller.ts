import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { z } from "zod";
import type { EventSource } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { webhookOrderNo } from "../provider/webhook-order-no.js";
import { AdminKeyGuard } from "./admin-key.guard.js";
import { ZodPipe } from "./zod.pipe.js";

const ListQuery = new ZodPipe(
  z.object({
    source: z.enum(["PROVIDER", "SHOPEE", "LAZADA"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  }),
);

/** First 24 characters, then "…": enough to tell events apart, short enough for a table. */
const shortKey = (key: string) => (key.length > 24 ? `${key.slice(0, 24)}…` : key);

/** What each stored `kind` is: provider eventType, Shopee push code, Lazada message type. */
const KIND_LABELS: Record<EventSource, Record<string, string>> = {
  PROVIDER: { "eventType:1": "eSIM issued/failed", "eventType:4": "profile status", "eventType:5": "order status" },
  SHOPEE: { "3": "order status", "29": "return" },
  LAZADA: { "0": "order status", "10": "reverse order" },
};
const kindLabel = (source: EventSource, kind: string) => (kind === "invalid" ? "invalid signature" : (KIND_LABELS[source][kind] ?? kind));

const record = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** A string or number field as text (at most 64 characters), else null. */
const text = (v: unknown) => ((typeof v === "string" && v !== "") || typeof v === "number" ? String(v).slice(0, 64) : null);

/**
 * The business reference in a stored payload, read at display time: the provider order number (else the idempotency key's last
 * 8 characters), the Shopee order_sn, the Lazada trade order id. Nothing else of the payload leaves the database.
 */
function eventRef(source: EventSource, payload: unknown): string | null {
  const data = record(record(payload).data);
  if (source === "SHOPEE") return text(data.order_sn) ?? text(data.ordersn) ?? text(data.return_sn);
  if (source === "LAZADA") return text(data.trade_order_id) ?? text(data.reverse_order_id);
  const orderNo = text(webhookOrderNo(data));
  if (orderNo) return orderNo;
  return typeof data.idempotencyKey === "string" && data.idempotencyKey ? `key …${data.idempotencyKey.slice(-8)}` : null;
}

/** The webhook/push inbox for the admin console: what arrived, about which order, whether its signature held, and how processing went. Never payloads. */
@Controller("admin/inbound-events")
@UseGuards(AdminKeyGuard)
export class InboundEventsController {
  constructor(private readonly db: PrismaService) {}

  @Get()
  async list(@Query(ListQuery) q: { source?: "PROVIDER" | "SHOPEE" | "LAZADA"; limit: number }) {
    const rows = await this.db.inboundEvent.findMany({
      where: q.source ? { source: q.source } : {},
      orderBy: [{ receivedAt: "desc" }, { id: "desc" }],
      take: q.limit,
      select: { id: true, source: true, kind: true, dedupeKey: true, payload: true, signatureValid: true, receivedAt: true, processedAt: true, attempts: true, lastError: true },
    });
    // an unverified payload is not read: anyone can post one
    return rows.map(({ dedupeKey, payload, ...r }) => ({ ...r, kindLabel: kindLabel(r.source, r.kind), ref: r.signatureValid ? eventRef(r.source, payload) : null, dedupeKeyShort: shortKey(dedupeKey) }));
  }
}
