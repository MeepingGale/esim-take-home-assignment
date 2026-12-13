/** Shopee Open Platform v2 shapes, named exactly as in the API (ids and money arrive as numbers or strings). */
type Num = number | string;

export type ShopeeOrderItem = {
  item_id: Num;
  model_id: Num;
  model_sku: string;
  model_quantity_purchased: number;
  model_discounted_price: Num; // 0 for bundle deals
  model_original_price?: Num;
  order_item_id: Num;
  item_name?: string;
};

export type ShopeeOrderDetail = {
  order_sn: string;
  order_status: string;
  create_time?: number;
  update_time?: number;
  /** Only present when requested via response_optional_fields. */
  pay_time?: number;
  currency?: string;
  total_amount?: Num;
  buyer_user_id?: Num;
  buyer_username?: string;
  item_list?: ShopeeOrderItem[];
};

export type ShopeeReturnDetail = {
  return_sn: string;
  order_sn: string;
  status: string;
  refund_amount: Num;
  return_solution?: number;
  update_time?: number;
  item: { item_id: Num; model_id: Num; amount: number; item_price?: Num; refund_amount?: Num; item_sku?: string; order_item_id?: Num }[];
};

export type ShopeeEscrowDetail = {
  order_sn: string;
  order_income: { escrow_amount?: Num; escrow_amount_after_adjustment?: Num; [k: string]: unknown };
};

export class ShopeeApiError extends Error {
  constructor(
    readonly error: string,
    readonly detail: string,
    readonly httpStatus?: number,
  ) {
    super(`Shopee ${error || `HTTP ${httpStatus}`}: ${detail}`);
  }
}

export interface ShopeeApi {
  getOrderDetail(orderSns: string[]): Promise<ShopeeOrderDetail[]>;
  getOrderList(q: { from: Date; to: Date; cursor?: string }): Promise<{ orderSns: string[]; nextCursor?: string }>;
  getReturnDetail(returnSn: string): Promise<ShopeeReturnDetail>;
  getEscrowDetail(orderSn: string): Promise<ShopeeEscrowDetail>;
  updatePrice(itemId: string, prices: { modelId: string; price: string }[]): Promise<{ success: string[]; failure: { modelId: string; reason: string }[] }>;
  shipOrder(orderSn: string): Promise<void>;
  cancelOrderLines(orderSn: string, lines: { itemId: string; modelId: string; quantity: number }[]): Promise<void>;
  handleBuyerCancellation(orderSn: string, accept: boolean): Promise<void>;
}
