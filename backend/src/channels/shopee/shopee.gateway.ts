import { Inject, Injectable } from "@nestjs/common";
import type { Decimal } from "../../common/money.js";
import { SHOPEE_API } from "../../common/tokens.js";
import type { ChannelGateway, FailedLine } from "../gateway.js";
import { ShopeeApiError, type ShopeeApi } from "./api.js";
import { shopeeLineId } from "./map.js";

const MAX_MODELS = 50;
/** Shopee errors that mean the order was already cancelled / shipped by an earlier (possibly interrupted) attempt. */
const ALREADY_DONE = /already|cancel|status/i;
const SHIPPED = new Set(["PROCESSED", "SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED"]);

@Injectable()
export class ShopeeGateway implements ChannelGateway {
  readonly channel = "SHOPEE" as const;

  constructor(@Inject(SHOPEE_API) private readonly api: ShopeeApi) {}

  /** One `update_price` per listing (≤50 models per call): a model in the failure list stays pending; one in neither is reported failed. */
  async pushPrices(
    listing: { id: string; externalItemId: string | null },
    prices: { productCode: string; externalSkuId: string | null; priceMyr: Decimal }[],
  ): Promise<{ ok: string[]; failed: { productCode: string; reason: string }[] }> {
    const ok: string[] = [];
    const failed: { productCode: string; reason: string }[] = [];
    const sendable: typeof prices = [];
    for (const p of prices) {
      if (!listing.externalItemId) failed.push({ productCode: p.productCode, reason: "LISTING_NOT_PUBLISHED" });
      else if (!p.externalSkuId) failed.push({ productCode: p.productCode, reason: "NO_EXTERNAL_SKU_ID" });
      else sendable.push(p);
    }
    for (let i = 0; i < sendable.length; i += MAX_MODELS) {
      const chunk = sendable.slice(i, i + MAX_MODELS);
      const res = await this.api.updatePrice(
        listing.externalItemId!,
        chunk.map((p) => ({ modelId: p.externalSkuId!, price: p.priceMyr.toFixed(2) })),
      );
      const reasons = new Map(res.failure.map((f) => [f.modelId, f.reason]));
      const succeeded = new Set(res.success);
      for (const p of chunk) {
        const reason = reasons.get(p.externalSkuId!);
        if (reason !== undefined) failed.push({ productCode: p.productCode, reason });
        else if (succeeded.has(p.externalSkuId!)) ok.push(p.productCode);
        else failed.push({ productCode: p.productCode, reason: "NOT_CONFIRMED_BY_SHOPEE" });
      }
    }
    return { ok, failed };
  }

  /**
   * One `cancel_order` with `partial_cancel_item_list`, each line's `model_quantity` being the units to cancel now (the
   * caller sends only what it has not recorded as cancelled, so it does not matter whether Shopee reads the quantity as a
   * total or as an increment: each line is cancelled by one successful call). item_id and model_id come from a fresh order
   * detail (OrderItem.externalLineId is `order_item_id:model_id`). "Already cancelled" counts as done.
   */
  async cancelLines(o: { externalOrderId: string; lines: FailedLine[] }): Promise<void> {
    const sn = o.externalOrderId;
    const detail = (await this.api.getOrderDetail([sn])).find((d) => d.order_sn === sn);
    if (!detail) throw new Error(`Shopee order ${sn} not found`);
    const byLine = new Map((detail.item_list ?? []).map((i) => [shopeeLineId(i.order_item_id, i.model_id), i]));
    const lines = o.lines.map((f) => {
      const i = byLine.get(f.externalLineId);
      if (!i) throw new Error(`Shopee order ${sn} has no line ${f.externalLineId}`);
      return { itemId: String(i.item_id), modelId: String(i.model_id), quantity: Math.min(f.quantity, i.model_quantity_purchased) };
    });
    try {
      await this.api.cancelOrderLines(sn, lines);
    } catch (e) {
      if (!(e instanceof ShopeeApiError && ALREADY_DONE.test(`${e.error} ${e.detail}`))) throw e;
    }
  }

  /** `ship_order` for the whole order (a partly failed line ships its delivered units). Idempotent: an error on an order that is already shipped counts as done. */
  async ship(o: { externalOrderId: string; fulfilledLineIds: string[] }): Promise<void> {
    const sn = o.externalOrderId;
    try {
      await this.api.shipOrder(sn);
    } catch (e) {
      if (!(e instanceof ShopeeApiError)) throw e;
      const status = (await this.api.getOrderDetail([sn])).find((d) => d.order_sn === sn)?.order_status;
      if (!status || !SHIPPED.has(status)) throw e;
    }
  }

  async answerCancellation(o: { externalOrderId: string }, accept: boolean): Promise<void> {
    await this.api.handleBuyerCancellation(o.externalOrderId, accept);
  }
}
