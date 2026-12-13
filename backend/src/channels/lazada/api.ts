/** Lazada Open Platform shapes, named as in the API (ids arrive as numbers or strings). Finance and reverse-order names come from a community copy of the docs (unverified). */
type Num = number | string;

export type LazadaOrder = {
  order_id: Num;
  /** "2026-12-12 10:00:00 +0800", or epoch seconds / milliseconds. */
  created_at?: string | number;
  updated_at?: string | number;
  statuses?: string[];
  price?: Num;
  customer_first_name?: string;
  customer_last_name?: string;
  buyer_id?: Num;
};

export type LazadaOrderItem = {
  order_item_id: Num;
  order_id: Num;
  status: string;
  item_price: Num;
  paid_price?: Num;
  sku: string;
  sku_id?: Num;
  is_digital?: Num | boolean;
  need_cancel_confirm?: boolean | Num | string;
  is_cancel_pending?: boolean | Num | string;
  reverse_order_id?: Num;
};

export type LazadaReverseLine = {
  reverse_order_line_id: Num;
  /** Equals the order item's `order_item_id`. */
  trade_order_line_id: Num;
  reverse_status?: string;
  /** CENTS (finance amounts, in contrast, are decimal strings). */
  refund_amount: Num;
};

export type LazadaReverseDetail = {
  reverse_order_id: Num;
  trade_order_id: Num;
  request_type: "CANCEL" | "RETURN" | "ONLY_REFUND" | (string & {});
  reverse_status?: string;
  reverse_order_lines: LazadaReverseLine[];
};

export type LazadaFinanceRow = {
  transaction_type?: string;
  fee_name: string;
  /** Decimal string, signed. */
  amount: string;
  order_no: Num;
  orderItem_no?: Num;
  transaction_number: string;
  paid_status: string;
};

export class LazadaApiError extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
    readonly httpStatus?: number,
    /** The response's `detail` (per-item errors), when it had one. */
    readonly body?: unknown,
  ) {
    super(`Lazada ${code || `HTTP ${httpStatus}`}: ${detail}`);
  }
}

export interface LazadaApi {
  getOrder(orderId: string): Promise<LazadaOrder>;
  getOrderItems(orderId: string): Promise<LazadaOrderItem[]>;
  getOrders(q: { updateAfter: Date; offset: number }): Promise<LazadaOrder[]>;
  getReverseDetail(reverseOrderId: string): Promise<LazadaReverseDetail>;
  getFinanceTransactions(q: { from: Date; to: Date; offset: number }): Promise<LazadaFinanceRow[]>;
  updatePrices(skus: { skuId: string | null; sellerSku: string; price: string }[]): Promise<{ failed: { sellerSku: string; reason: string }[] }>;
  deliverDigital(orderId: string, orderItemIds: string[]): Promise<void>;
  cancelItems(orderId: string, orderItemIds: string[]): Promise<void>;
  decideCancel(reverseOrderId: string, accept: boolean): Promise<void>;
}
