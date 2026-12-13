import { Inject, Injectable } from "@nestjs/common";
import type { Decimal } from "../../common/money.js";
import { LAZADA_API } from "../../common/tokens.js";
import type { ChannelGateway, FailedLine } from "../gateway.js";
import { LazadaApiError, type LazadaApi } from "./api.js";

const MAX_SKUS = 20; // the API takes 50, Lazada recommends 20

@Injectable()
export class LazadaGateway implements ChannelGateway {
  readonly channel = "LAZADA" as const;

  constructor(@Inject(LAZADA_API) private readonly api: LazadaApi) {}

  /** `price_quantity/update` in chunks of ≤20 SKUs keyed by seller SKU (= productCode); SKUs the API names as failed stay pending, the rest are ok. */
  async pushPrices(
    listing: { id: string; externalItemId: string | null },
    prices: { productCode: string; externalSkuId: string | null; priceMyr: Decimal }[],
  ): Promise<{ ok: string[]; failed: { productCode: string; reason: string }[] }> {
    if (!listing.externalItemId) return { ok: [], failed: prices.map((p) => ({ productCode: p.productCode, reason: "LISTING_NOT_PUBLISHED" })) };
    const ok: string[] = [];
    const failed: { productCode: string; reason: string }[] = [];
    for (let i = 0; i < prices.length; i += MAX_SKUS) {
      const chunk = prices.slice(i, i + MAX_SKUS);
      const res = await this.api.updatePrices(chunk.map((p) => ({ skuId: p.externalSkuId, sellerSku: p.productCode, price: p.priceMyr.toFixed(2) })));
      const reasons = new Map(res.failed.map((f) => [f.sellerSku, f.reason]));
      for (const p of chunk) {
        const reason = reasons.get(p.productCode);
        if (reason === undefined) ok.push(p.productCode);
        else failed.push({ productCode: p.productCode, reason });
      }
    }
    return { ok, failed };
  }

  /**
   * Line ids are `order_item_id`s and every Lazada line is one unit, so a line is cancelled whole. Idempotent (the completion
   * sweep retries): items that are no longer `pending` were handled by an earlier attempt and count as done, and an API error
   * on items that turn out to be handled anyway (an interrupted earlier call) is swallowed; otherwise it propagates.
   */
  async cancelLines(o: { externalOrderId: string; lines: FailedLine[] }): Promise<void> {
    const id = o.externalOrderId;
    const todo = await this.stillPending(id, o.lines.map((l) => l.externalLineId));
    if (todo.length > 0) await this.settle(id, todo, () => this.api.cancelItems(id, todo));
  }

  /** `/order/digital/delivered` for the fulfilled items still `pending`; idempotent like `cancelLines`. */
  async ship(o: { externalOrderId: string; fulfilledLineIds: string[] }): Promise<void> {
    const id = o.externalOrderId;
    const todo = await this.stillPending(id, o.fulfilledLineIds);
    if (todo.length > 0) await this.settle(id, todo, () => this.api.deliverDigital(id, todo));
  }

  async answerCancellation(o: { externalOrderId: string; cancellationId?: string }, accept: boolean): Promise<void> {
    if (!o.cancellationId) throw new Error(`Lazada cancellation of order ${o.externalOrderId} needs its reverse_order_id`);
    await this.api.decideCancel(o.cancellationId, accept);
  }

  private async stillPending(orderId: string, ids: string[]): Promise<string[]> {
    const items = new Map((await this.api.getOrderItems(orderId)).map((i) => [String(i.order_item_id), i]));
    return ids.filter((id) => {
      const item = items.get(id);
      if (!item) throw new Error(`Lazada order ${orderId} has no item ${id}`);
      return item.status === "pending";
    });
  }

  private async settle(orderId: string, ids: string[], act: () => Promise<void>): Promise<void> {
    try {
      await act();
    } catch (e) {
      if (!(e instanceof LazadaApiError) || (await this.stillPending(orderId, ids)).length > 0) throw e;
    }
  }
}
