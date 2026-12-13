import { Inject, Injectable, Logger } from "@nestjs/common";
import { APP_CONFIG, CLOCK, PROVIDER_CLIENT } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import { PrismaService } from "../prisma/prisma.service.js";
import type { ProviderClient } from "../provider/client.js";
import { ATTEMPT_REF, ProviderEventsService, safeErrorText } from "./provider-events.service.js";

const BATCH = 100;

@Injectable()
export class ReconcileService {
  private readonly log = new Logger(ReconcileService.name);

  constructor(
    private readonly db: PrismaService,
    @Inject(PROVIDER_CLIENT) private readonly provider: ProviderClient,
    private readonly events: ProviderEventsService,
    @Inject(CLOCK) private readonly clock: () => Date,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Units still AWAITING_ISSUE (or SUBMITTING) more than `reconcileAfterMs` after their last send (`claimedAt`) are looked up
   * by their current attempt's channelOrderNo. An order that already has its QR is applied exactly like an eventType-1
   * success. Returns how many units were recovered.
   */
  async reconcileStaleUnits(): Promise<number> {
    const sentBefore = new Date(this.clock().getTime() - this.config.reconcileAfterMs);
    const stale = await this.db.esimUnit.findMany({
      where: { status: { in: ["AWAITING_ISSUE", "SUBMITTING"] }, claimedAt: { lt: sentBefore } },
      orderBy: { claimedAt: "asc" },
      take: BATCH,
      select: { id: true, attempts: { orderBy: { attemptNo: "desc" }, take: 1, select: ATTEMPT_REF } },
    });

    let recovered = 0;
    for (const unit of stale) {
      const attempt = unit.attempts[0]!;
      try {
        const orders = await this.provider.findOrders({ channelOrderNo: attempt.channelOrderNo });
        const issued = orders.find((o) => o.qrCode && o.cardInfo?.iccid);
        if (!issued) continue;
        await this.events.applyIssued(attempt, { orderNo: issued.orderNo, iccid: issued.cardInfo!.iccid!, qrCode: issued.qrCode!, latestActivationTime: issued.latestActivationTime });
        recovered++;
      } catch (e) {
        this.log.warn(`reconciling unit ${unit.id} failed: ${safeErrorText(e)}`);
      }
    }
    return recovered;
  }
}
