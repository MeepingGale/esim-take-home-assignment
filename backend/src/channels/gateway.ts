import type { Decimal } from "../common/money.js";

/** Units of one order line that the marketplace should cancel (they failed, or the line's SKU is unmapped and bought nothing). */
export type FailedLine = { externalLineId: string; quantity: number };

export interface ChannelGateway {
  channel: "SHOPEE" | "LAZADA";
  pushPrices(
    listing: { id: string; externalItemId: string | null },
    prices: { productCode: string; externalSkuId: string | null; priceMyr: Decimal }[],
  ): Promise<{ ok: string[]; failed: { productCode: string; reason: string }[] }>;
  /**
   * Cancels exactly `quantity` more units of each line now. The caller passes only what is still outstanding (failed minus
   * already cancelled, see `OrderItem.cancelledQuantity`) and records it once this resolves, so a retry does not cancel again.
   */
  cancelLines(o: { externalOrderId: string; lines: FailedLine[] }): Promise<void>;
  /** Marks the fulfilled lines shipped / delivered (called only when there is one). Idempotent: "already shipped" counts as done. */
  ship(o: { externalOrderId: string; fulfilledLineIds: string[] }): Promise<void>;
  /** `cancellationId` is the marketplace's own handle for the request when it is not the order (Lazada: reverse_order_id). */
  answerCancellation(o: { externalOrderId: string; cancellationId?: string }, accept: boolean): Promise<void>;
}
