import { Injectable } from "@nestjs/common";
import type { LazadaFinanceRow, LazadaOrder, LazadaOrderItem, LazadaReverseDetail } from "../channels/lazada/api.js";
import type { ShopeeEscrowDetail, ShopeeOrderDetail, ShopeeReturnDetail } from "../channels/shopee/api.js";

/** In-memory state of the pretend Shopee and Lazada shops (MARKETPLACE_MODE=mock), one per app; the simulator writes it, the mock APIs read it. */
@Injectable()
export class MockMarketplaceStore {
  shopeeOrders = new Map<string, ShopeeOrderDetail>();
  shopeeReturns = new Map<string, ShopeeReturnDetail>();
  shopeeEscrows = new Map<string, ShopeeEscrowDetail>();
  /** Units of order lines cancelled by the seller: `${orderSn}` → `${order_item_id}` → quantity cancelled. */
  shopeeCancelledLines = new Map<string, Map<string, number>>();
  /** The exact body and signature of the last push sent about each order (for byte-identical retries). */
  shopeeLastPush = new Map<string, { raw: string; authorization: string }>();
  /** Last price accepted by update_price, keyed `${itemId}:${modelId}`. */
  shopeePrices = new Map<string, string>();
  /** The exact body and signature of the last push sent to each webhook route (for the bad-signature demo). */
  lastSent: { shopee?: { raw: string; authorization: string }; lazada?: { raw: string; authorization: string } } = {};

  lazadaOrders = new Map<string, LazadaOrder>();
  lazadaItems = new Map<string, LazadaOrderItem[]>();
  lazadaReverses = new Map<string, LazadaReverseDetail>();
  lazadaFinance: LazadaFinanceRow[] = [];
  /** Last price accepted by price_quantity/update, keyed by seller SKU. */
  lazadaPrices = new Map<string, string>();

  private seq = 0;
  /** A fresh numeric id (as a string): ids arrive from the platforms as numbers or digit strings. */
  nextId(): string {
    return String(Date.now() * 100 + (++this.seq % 100));
  }
}
