import { Inject, Injectable, Logger } from "@nestjs/common";
import { SHOPEE_API } from "../../common/tokens.js";
import { safeErrorText } from "../../issuance/provider-events.service.js";
import type { ShopeeApi } from "./api.js";
import { ShopeeEventsService } from "./shopee-events.service.js";

const WINDOW_MS = 15 * 24 * 3_600_000; // get_order_list accepts at most 15 days
const DETAIL_BATCH = 50;

/** Reconciliation (D12): lists orders updated in [from, to] and feeds each through the same handling as a push. */
@Injectable()
export class ShopeePollService {
  private readonly log = new Logger(ShopeePollService.name);

  constructor(
    @Inject(SHOPEE_API) private readonly api: ShopeeApi,
    private readonly events: ShopeeEventsService,
  ) {}

  /** Windows of ≤15 days, cursor-paged; details in batches of ≤50. A failing order is logged and counted, not fatal. */
  async poll(from: Date, to: Date): Promise<{ seen: number; failed: number }> {
    const seen = new Set<string>();
    for (let start = from.getTime(); start < to.getTime(); start += WINDOW_MS) {
      const window = { from: new Date(start), to: new Date(Math.min(start + WINDOW_MS, to.getTime())) };
      let cursor: string | undefined;
      do {
        const page = await this.api.getOrderList({ ...window, cursor });
        page.orderSns.forEach((sn) => seen.add(sn));
        cursor = page.nextCursor;
      } while (cursor);
    }
    const sns = [...seen];
    let failed = 0;
    for (let i = 0; i < sns.length; i += DETAIL_BATCH) {
      for (const detail of await this.api.getOrderDetail(sns.slice(i, i + DETAIL_BATCH))) {
        try {
          await this.events.handleOrderDetail(detail);
        } catch (e) {
          failed++;
          this.log.error(`poll: Shopee order ${detail.order_sn} failed: ${safeErrorText(e)}`);
        }
      }
    }
    return { seen: sns.length, failed };
  }
}
