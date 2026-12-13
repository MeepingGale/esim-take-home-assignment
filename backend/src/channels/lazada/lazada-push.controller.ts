import { createHash } from "node:crypto";
import { Controller, Inject, Logger, Post, Req, Res, type RawBodyRequest } from "@nestjs/common";
import type { Request, Response } from "express";
import { insertInboundEvent } from "../../common/inbox.js";
import { APP_CONFIG } from "../../common/tokens.js";
import type { AppConfig } from "../../config/app-config.js";
import { safeErrorText } from "../../issuance/provider-events.service.js";
import { PrismaService } from "../../prisma/prisma.service.js";
import { LazadaEventsService } from "./lazada-events.service.js";
import { verifyLazadaPush } from "./sign.js";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

@Controller("webhooks")
export class LazadaPushController {
  private readonly log = new Logger(LazadaPushController.name);

  constructor(
    private readonly db: PrismaService,
    private readonly events: LazadaEventsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Verifies `Authorization` over app_key + the RAW body bytes, stores the push (deduped by message type, line, status and
   * status time), replies 200 at once (Lazada allows 500 ms), then processes it. A bad signature is stored as invalid and answered 401.
   */
  @Post("lazada")
  async receive(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    const body: unknown = req.body;
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(body ?? null));
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !req.rawBody || !verifyLazadaPush(req.rawBody, auth, this.config.lazada)) {
      const { id } = await insertInboundEvent(this.db, { source: "LAZADA", dedupeKey: `invalid:${sha256(raw)}`, kind: "invalid", payload: body, signatureValid: false });
      this.log.error(`ALERT Lazada push rejected: invalid signature (stored as event ${id})`);
      res.status(401).end();
      return;
    }
    const b = isRecord(body) ? body : {};
    const d = isRecord(b.data) ? b.data : {};
    const status = d.order_status ?? d.reverse_status;
    const dedupeKey = `${String(b.message_type)}|${String(d.trade_order_line_id ?? d.reverse_order_line_id)}|${String(status)}|${String(d.status_update_time)}`;
    const { id } = await insertInboundEvent(this.db, { source: "LAZADA", dedupeKey, kind: String(b.message_type), payload: body, signatureValid: true });
    res.status(200).end();
    if (this.config.backgroundKicks) {
      setImmediate(() => void this.events.process(id).catch((e) => this.log.error(`processing Lazada event ${id} failed: ${safeErrorText(e)}`)));
    }
  }
}
