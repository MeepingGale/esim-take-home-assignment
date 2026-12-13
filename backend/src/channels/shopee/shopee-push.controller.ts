import { createHash } from "node:crypto";
import { Controller, Inject, Logger, Post, Req, Res, type RawBodyRequest } from "@nestjs/common";
import type { Request, Response } from "express";
import { insertInboundEvent } from "../../common/inbox.js";
import { APP_CONFIG } from "../../common/tokens.js";
import type { AppConfig } from "../../config/app-config.js";
import { safeErrorText } from "../../issuance/provider-events.service.js";
import { PrismaService } from "../../prisma/prisma.service.js";
import { ShopeeEventsService } from "./shopee-events.service.js";
import { verifyShopeePush } from "./sign.js";

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

@Controller("webhooks")
export class ShopeePushController {
  private readonly log = new Logger(ShopeePushController.name);

  constructor(
    private readonly db: PrismaService,
    private readonly events: ShopeeEventsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Verifies `Authorization` over the configured push URL and the RAW body bytes, stores the push (deduped by body hash),
   * replies 200 with an empty body, then processes it. A bad signature is stored as invalid and answered 401.
   */
  @Post("shopee")
  async receive(@Req() req: RawBodyRequest<Request>, @Res() res: Response): Promise<void> {
    const body: unknown = req.body;
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(body ?? null));
    const auth = req.headers.authorization;
    if (typeof auth !== "string" || !req.rawBody || !verifyShopeePush(req.rawBody, auth, this.config.shopee)) {
      const { id } = await insertInboundEvent(this.db, { source: "SHOPEE", dedupeKey: `invalid:${sha256(raw)}`, kind: "invalid", payload: body, signatureValid: false });
      this.log.error(`ALERT Shopee push rejected: invalid signature (stored as event ${id})`);
      res.status(401).end();
      return;
    }
    const code = (body as { code?: unknown } | null)?.code;
    const { id } = await insertInboundEvent(this.db, { source: "SHOPEE", dedupeKey: sha256(raw), kind: String(code), payload: body, signatureValid: true });
    res.status(200).end();
    if (this.config.backgroundKicks) {
      setImmediate(() => void this.events.process(id).catch((e) => this.log.error(`processing Shopee event ${id} failed: ${safeErrorText(e)}`)));
    }
  }
}
