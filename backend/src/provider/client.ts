import type { RawProduct } from "../catalogue/normalize.js";

export type CreateOrderResult =
  | { kind: "ACCEPTED"; orderNo: string }
  | { kind: "RETRY_SAME_KEY"; code: string; subCode?: string }
  | { kind: "BALANCE_HOLD"; code: string }
  | { kind: "DEFINITIVE"; code: string; subCode?: string };

/** OrderInfo from the provider API (§5.2). */
export type ProviderOrderInfo = {
  orderNo: string;
  channelOrderNo?: string;
  productCode?: string;
  productName?: string;
  orderType?: string;
  orderStatus: string;
  profileStatus?: string;
  activatedStartTime?: string;
  activatedEndTime?: string;
  latestActivationTime?: string;
  createdTime?: string;
  qrCode?: string;
  cardInfo?: { iccid?: string; imsi?: string; msisdn?: string };
};

export interface ProviderClient {
  createOrder(r: { productCode: string; channelOrderNo: string; idempotencyKey: string }): Promise<CreateOrderResult>;
  findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]>;
  terminate(q: { orderNo: string; iccid: string }): Promise<{ ok: true } | { ok: false; subCode: string }>;
  listProducts(pageNum: number, pageSize: number): Promise<{ total: number; list: RawProduct[] }>;
}
