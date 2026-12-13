import { Inject, Injectable, Logger } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { CatalogueService } from "../catalogue/catalogue.service.js";
import { LazadaEventsService } from "../channels/lazada/lazada-events.service.js";
import { LazadaPollService } from "../channels/lazada/lazada-poll.service.js";
import { ShopeeEventsService } from "../channels/shopee/shopee-events.service.js";
import { ShopeePollService } from "../channels/shopee/shopee-poll.service.js";
import { APP_CONFIG, CLOCK } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import { DeliveryService } from "../delivery/delivery.service.js";
import { ProviderEventsService, safeErrorText } from "../issuance/provider-events.service.js";
import { ReconcileService } from "../issuance/reconcile.service.js";
import { PurchaseService } from "../orders/purchase.service.js";
import { PricePushService } from "../pricing/price-push.service.js";
import { RefundsService } from "../refunds/refunds.service.js";

export const TICK_MS = 5_000;
/** Reconciliation polls (D12) run at most this often, each over a lookback window that comfortably overlaps the previous run. */
export const ORDER_POLL_EVERY_MS = 60_000;
export const ORDER_POLL_LOOKBACK_MS = 15 * 60_000;
/** Lazada finance (settlement lines, D11) is synced less often, over a longer window. */
export const FINANCE_SYNC_EVERY_MS = 10 * 60_000;
export const FINANCE_LOOKBACK_MS = 24 * 3_600_000;

/** The background loop: every tick runs each sweep once; a failing sweep is logged and never stops the others. */
@Injectable()
export class WorkerService {
  private readonly log = new Logger(WorkerService.name);
  private ticking = false;
  private lastOrderPoll = Number.NEGATIVE_INFINITY;
  private lastFinanceSync = Number.NEGATIVE_INFINITY;
  private lastCatalogueSync = Number.NEGATIVE_INFINITY;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: () => Date,
    private readonly purchase: PurchaseService,
    private readonly providerEvents: ProviderEventsService,
    private readonly reconcile: ReconcileService,
    private readonly delivery: DeliveryService,
    private readonly refunds: RefundsService,
    private readonly pricePush: PricePushService,
    private readonly shopeeEvents: ShopeeEventsService,
    private readonly shopeePoll: ShopeePollService,
    private readonly lazadaEvents: LazadaEventsService,
    private readonly lazadaPoll: LazadaPollService,
    private readonly catalogue: CatalogueService,
  ) {}

  @Interval(TICK_MS)
  async scheduled(): Promise<void> {
    if (this.config.workerEnabled) await this.tick();
  }

  private async sweep(name: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (e) {
      this.log.error(`sweep ${name} failed: ${safeErrorText(e)}`);
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return; // a slow tick must not overlap the next one
    this.ticking = true;
    try {
      const now = this.clock();
      await this.sweep("purchase", () => this.purchase.runPurchaseSweep());
      await this.sweep("provider events", () => this.providerEvents.processPending());
      await this.sweep("reconcile", () => this.reconcile.reconcileStaleUnits());
      await this.sweep("shopee events", () => this.shopeeEvents.processPending());
      await this.sweep("lazada events", () => this.lazadaEvents.processPending());
      await this.sweep("deliver", () => this.delivery.deliverPending());
      await this.sweep("complete", () => this.delivery.completePending());
      await this.sweep("terminate", () => this.refunds.terminatePending());
      await this.sweep("missing provider failures", () => this.refunds.recordMissingProviderFailures());
      await this.sweep("price push", () => this.pricePush.pushPendingPrices());
      if (now.getTime() - this.lastOrderPoll >= ORDER_POLL_EVERY_MS) {
        this.lastOrderPoll = now.getTime();
        const since = new Date(now.getTime() - ORDER_POLL_LOOKBACK_MS);
        await this.sweep("shopee poll", () => this.shopeePoll.poll(since, now));
        await this.sweep("lazada poll", () => this.lazadaPoll.poll(since));
      }
      if (now.getTime() - this.lastFinanceSync >= FINANCE_SYNC_EVERY_MS) {
        this.lastFinanceSync = now.getTime();
        await this.sweep("lazada finance", () => this.lazadaPoll.syncFinance(new Date(now.getTime() - FINANCE_LOOKBACK_MS), now));
      }
      if (now.getTime() - this.lastCatalogueSync >= this.config.catalogueSyncIntervalMs) {
        this.lastCatalogueSync = now.getTime();
        await this.sweep("catalogue sync", () => this.catalogue.syncFromProvider());
      }
    } finally {
      this.ticking = false;
    }
  }
}
