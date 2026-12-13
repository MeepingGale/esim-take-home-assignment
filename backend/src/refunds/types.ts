import type { Decimal } from "../common/money.js";
import type { Channel } from "../generated/prisma/enums.js";

/** A refund from any channel (marketplace callback, cancellation, website request), mapped to one shape before recording. */
export type NormalizedRefund = {
  channel: Channel;
  externalRefundId: string;
  externalOrderId: string;
  status: "REQUESTED" | "COMPLETED" | "REJECTED";
  /** What the buyer gets back per order line; matched by externalLineId, else productCode. */
  lines: { externalLineId?: string; productCode?: string; quantity: number; buyerAmountMyr: Decimal }[];
  /** Pins exactly which units are refunded (website requests); otherwise units are picked per line. */
  unitIds?: string[];
  /** Marketplace cancellation: roll the whole refund back (ALREADY_DELIVERED) if any unit in scope (see `cancellation`) was delivered by the time its units are locked. */
  requireUndelivered?: boolean;
  /**
   * A marketplace cancellation of `lineIds` (externalLineIds; omitted = the whole order). The refund must hold every unit of
   * those lines that has no refund yet, else it rolls back (CANCELLATION_INCOMPLETE). A whole-order cancellation also makes
   * an open order CANCELLED in the same transaction: the platform cancels the order, so it is never marked fulfilled.
   */
  cancellation?: { lineIds?: string[] };
  raw: unknown;
};

/** externalRefundId of a buyer cancellation: Shopee `cancel:<order_sn>`, Lazada `cancel:<reverse_order_id>`. */
export const cancellationRefundId = (ref: string): string => `cancel:${ref}`;
