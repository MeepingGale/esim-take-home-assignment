import { createHash } from "node:crypto";
import { Controller, Inject, Logger, Post, Req, Res, type RawBodyRequest } from "@nestjs/common";
import type { Request, Response } from "express";
import { insertInboundEvent } from "../common/inbox.js";
import { APP_CONFIG } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { providerSignBase, verifyProviderSignature } from "../provider/signature.js";
import { ProviderEventsService, safeErrorText } from "./provider-events.service.js";

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Dedupe key per event (provider API §7.2–7.4): `1|<idempotencyKey>|<code>`, `4|<iccid>|<state>|<updateTime>`,
 * `5|<orderNo>|<orderStatus>|<statusChangeTime>`; several entries in one event are joined with ";". Any other eventType is
 * keyed by the hash of its signed content.
 */
export function providerEventDedupeKey(body: Record<string, unknown>): string {
  const data = isRecord(body.data) ? body.data : {};
  const entries = Array.isArray(data.data) ? data.data.filter(isRecord) : [];
  const fields = (names: string[]) => entries.map((e) => names.map((n) => String(e[n] ?? "")).join("|")).join(";");
  switch (data.eventType) {
    case 1:
      return `1|${String(data.idempotencyKey ?? "")}|${String(body.code ?? "")}`;
    case 4:
      return `4|${fields(["iccid", "state", "updateTime"])}`;
    case 5:
      return `5|${fields(["orderNo", "orderStatus", "statusChangeTime"])}`;
    default:
      return `${String(data.eventType)}|${sha256(providerSignBase(body))}`;
  }
}

@Controller("webhooks")
export class ProviderWebhookController {
  private readonly log = new Logger(ProviderWebhookController.name);

  constructor(
    private readonly db: PrismaService,
    private readonly events: ProviderEventsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Provider API §7.1: store the event, reply exactly `{"code":"0000","msg":"success"}` (also for duplicates and unknown orders), and
   * only then process it. A bad signature is stored as invalid and answered 401 so the provider retries (D7).
   */
  @Post("provider")
  async receive(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    const body: unknown = req.body;
    if (!isRecord(body) || !verifyProviderSignature(body, this.config.provider.webhookSecret)) {
      const raw = req.rawBody ?? Buffer.from(JSON.stringify(body ?? null));
      const { id } = await insertInboundEvent(this.db, { source: "PROVIDER", dedupeKey: `invalid:${sha256(raw)}`, kind: "invalid", payload: body, signatureValid: false });
      this.log.error(`ALERT provider webhook rejected: invalid signature (stored as event ${id})`);
      res.status(401).json({ code: "4001", msg: "invalid sign" });
      return;
    }

    const eventType = isRecord(body.data) ? body.data.eventType : undefined;
    const { id } = await insertInboundEvent(this.db, { source: "PROVIDER", dedupeKey: providerEventDedupeKey(body), kind: `eventType:${String(eventType)}`, payload: body, signatureValid: true });
    res.status(200).json({ code: "0000", msg: "success" });
    if (this.config.backgroundKicks) {
      setImmediate(() => void this.events.process(id).catch((e) => this.log.error(`processing provider event ${id} failed: ${safeErrorText(e)}`)));
    }
  }
}
