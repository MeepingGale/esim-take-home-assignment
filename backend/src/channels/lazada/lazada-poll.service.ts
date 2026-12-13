import { Inject, Injectable, Logger } from "@nestjs/common";
import { LAZADA_API } from "../../common/tokens.js";
import { safeErrorText } from "../../issuance/provider-events.service.js";
import { upsertSettlementLines } from "../../orders/settlement.js";
import { PrismaService } from "../../prisma/prisma.service.js";
import type { LazadaApi } from "./api.js";
import { LazadaEventsService } from "./lazada-events.service.js";
import { lazadaTime, mapLazadaFinance } from "./map.js";

/** /orders/get rejects offsets above this. */
const MAX_OFFSET = 5000;

/** Reconciliation (D12): lists orders updated since a time and feeds each through the same handling as a push. */
@Injectable()
export class LazadaPollService {
  private readonly log = new Logger(LazadaPollService.name);

  constructor(
    @Inject(LAZADA_API) private readonly api: LazadaApi,
    private readonly events: LazadaEventsService,
    private readonly db: PrismaService,
  ) {}

  /**
   * Pages `/orders/get` (oldest update first) by offset. When the next offset would exceed 5000, the window slides: it restarts at
   * offset 0 from the last order's update time (that order comes back once; the `seen` set drops it). A failing order is logged
   * and counted, not fatal.
   */
  async poll(updateAfter: Date): Promise<{ seen: number; failed: number }> {
    const seen = new Set<string>();
    let failed = 0;
    let after = updateAfter;
    let offset = 0;
    for (;;) {
      const page = await this.api.getOrders({ updateAfter: after, offset });
      if (page.length === 0) break;
      for (const order of page) {
        const id = String(order.order_id);
        if (seen.has(id)) continue;
        seen.add(id);
        try {
          await this.events.handleOrder(order);
        } catch (e) {
          failed++;
          this.log.error(`poll: Lazada order ${id} failed: ${safeErrorText(e)}`);
        }
      }
      offset += page.length;
      if (offset <= MAX_OFFSET) continue;
      const next = lazadaTime(page[page.length - 1]!.updated_at);
      if (next.getTime() <= after.getTime()) {
        this.log.error(`poll: more than ${MAX_OFFSET} Lazada orders share the update time ${after.toISOString()}; stopping`);
        break;
      }
      after = next;
      offset = 0;
    }
    return { seen: seen.size, failed };
  }

  /** Finance transactions in [from, to] → settlement lines (D11), paged by offset; rows of orders we never stored are skipped. */
  async syncFinance(from: Date, to: Date): Promise<{ rows: number; stored: number }> {
    let rows = 0;
    let stored = 0;
    for (let offset = 0; ; ) {
      const page = await this.api.getFinanceTransactions({ from, to, offset });
      if (page.length === 0) break;
      rows += page.length;
      stored += await upsertSettlementLines(this.db, mapLazadaFinance(page));
      offset += page.length;
    }
    return { rows, stored };
  }
}
