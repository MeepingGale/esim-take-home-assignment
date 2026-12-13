import { BadGatewayException, BadRequestException, CanActivate, Body, ConflictException, Controller, Get, Inject, Injectable, NotFoundException, Post, Query, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import { dec, round2, type Decimal } from "../common/money.js";
import { APP_CONFIG, BUYER_NOTIFIER, PROVIDER_CLIENT } from "../common/tokens.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { signLazadaPush } from "../channels/lazada/sign.js";
import { signShopeePush } from "../channels/shopee/sign.js";
import type { LazadaFinanceRow, LazadaOrder, LazadaOrderItem, LazadaReverseDetail } from "../channels/lazada/api.js";
import { LazadaPollService } from "../channels/lazada/lazada-poll.service.js";
import { lazadaReverseState } from "../channels/lazada/map.js";
import type { ShopeeOrderDetail, ShopeeReturnDetail } from "../channels/shopee/api.js";
import { ShopeePollService } from "../channels/shopee/shopee-poll.service.js";
import type { AppConfig } from "../config/app-config.js";
import { type BuyerNotifier, DemoInboxNotifier } from "../delivery/notifier.js";
import type { Channel } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { MockProviderClient } from "../provider/mock-provider.client.js";
import type { ProviderClient } from "../provider/client.js";
import { webhookOrderNo } from "../provider/webhook-order-no.js";
import { ORDER_POLL_LOOKBACK_MS } from "../worker/worker.service.js";
import { MockMarketplaceStore } from "./mock-marketplace.store.js";
import { lazadaStamp } from "./mock-lazada.api.js";
import { SELF_POST, type SelfPost } from "./self-post.js";

/** The simulator does not exist (404) unless SIMULATOR_ENABLED. Listed before the admin-key guard so a disabled simulator never reveals itself. */
@Injectable()
export class SimulatorEnabledGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}
  canActivate(): boolean {
    if (!this.config.simulatorEnabled) throw new NotFoundException();
    return true;
  }
}

const qty = z.number().int().min(1).max(50);
const Order = new ZodPipe(z.object({ productCode: z.string().min(1), quantity: qty }));
/** `skipPush`: only store the order in the mock shop, so that only the poll can find it (poll-based intake). */
const ShopeeOrder = new ZodPipe(z.object({ productCode: z.string().min(1), quantity: qty, skipPush: z.boolean().default(false) }));
const SnBody = new ZodPipe(z.object({ orderSn: z.string().min(1) }));
const ShopeeReturn = new ZodPipe(z.object({ orderSn: z.string().min(1), quantity: qty }));
const lazadaItems = z.object({ orderId: z.string().min(1), orderItemIds: z.array(z.string().min(1)).min(1) });
const LazadaItems = new ZodPipe(lazadaItems);
/** A reverse order: a RETURN or a CANCEL, already refunded by Lazada (`completed`) or still requested. */
const LazadaReverse = new ZodPipe(lazadaItems.extend({ requestType: z.enum(["RETURN", "CANCEL"]).default("RETURN"), completed: z.boolean().default(true) }));
const Usage = new ZodPipe(z.object({ unitId: z.uuid(), orderStatus: z.enum(["INUSE", "USED", "NOTACTIVE"]), profileState: z.enum(["Installed", "Enabled"]).optional() }));
const CostChange = new ZodPipe(
  z.object({ productCode: z.string().min(1), netPriceUsd: z.string().regex(/^\d+(\.\d{1,2})?$/, "a decimal string with at most 2 decimals").refine((v) => Number(v) > 0, "must be above 0") }),
);
const BadSignature = new ZodPipe(z.object({ target: z.enum(["provider", "shopee", "lazada"]) }));
const Poll = new ZodPipe(z.object({ channel: z.enum(["SHOPEE", "LAZADA"]) }));
const Outbox = new ZodPipe(z.object({ orderId: z.string().min(1).optional() }));
const FailNext = new ZodPipe(z.object({ code: z.string().min(1).nullable(), count: z.int().min(1).default(1) }));
const LazadaSettle = new ZodPipe(z.object({ orderId: z.string().min(1) }));
const Publish = new ZodPipe(z.object({ channel: z.enum(["SHOPEE", "LAZADA"]) }));

const nowSec = () => Math.floor(Date.now() / 1000);
/** Mock marketplace fees: Shopee takes 3% commission + 2% service + 1% transaction fee; Lazada 4% commission + 2% payment fee. */
const SHOPEE_FEES = { commission_fee: "0.03", service_fee: "0.02", seller_transaction_fee: "0.01" } as const;
const LAZADA_COMMISSION = "0.04";
const LAZADA_PAYMENT_FEE = "0.02";
const JSON_HEADERS = { "content-type": "application/json" };
/** The same hex signature with its last character changed: certainly wrong, otherwise identical. */
const corrupt = (sig: string) => `${sig.slice(0, -1)}${sig.endsWith("0") ? "1" : "0"}`;

/** Pretend marketplace and provider events: each builds the payload, stores it in the mock marketplace, signs the push like the platform and POSTs it to our own webhook route. */
@Controller("admin/simulate")
@UseGuards(SimulatorEnabledGuard, AdminKeyGuard)
export class SimulatorController {
  constructor(
    private readonly db: PrismaService,
    private readonly store: MockMarketplaceStore,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PROVIDER_CLIENT) private readonly provider: ProviderClient,
    @Inject(SELF_POST) private readonly selfPost: SelfPost,
    private readonly lazadaPoll: LazadaPollService,
    private readonly shopeePoll: ShopeePollService,
    @Inject(BUYER_NOTIFIER) private readonly notifier: BuyerNotifier,
  ) {}

  // ---- status, buyer inbox, polls, signatures ----

  /** What the admin console needs to know about the demo set-up (secrets only as "configured or not"). */
  @Get("status")
  status() {
    return {
      enabled: true,
      providerMode: this.config.providerMode,
      marketplaceMode: this.config.marketplaceMode,
      reconcileAfterMs: this.config.reconcileAfterMs,
      mockCheckoutEnabled: this.config.mockCheckoutEnabled,
      secretsConfigured: { shopee: this.config.shopee.partnerKey !== "", lazada: this.config.lazada.appSecret !== "" },
    };
  }

  /** The messages the buyers would have received (order links included), newest first. The only place a buyer link is shown. */
  @Get("outbox")
  outbox(@Query(Outbox) q: { orderId?: string }) {
    if (!(this.notifier instanceof DemoInboxNotifier)) throw new ConflictException("the buyer notifier is not the demo inbox");
    return this.notifier.messages(q.orderId);
  }

  /** Runs the marketplace's reconciliation poll now, over the worker's lookback window (mock marketplaces only). */
  @Post("poll")
  async poll(@Body(Poll) body: { channel: "SHOPEE" | "LAZADA" }) {
    this.mockMarketplace();
    const now = new Date(); // the mock shops stamp their orders with the wall clock
    const since = new Date(now.getTime() - ORDER_POLL_LOOKBACK_MS);
    const result = body.channel === "SHOPEE" ? await this.shopeePoll.poll(since, now) : await this.lazadaPoll.poll(since);
    return { channel: body.channel, ...result };
  }

  /** Re-POSTs the last payload sent to the target's webhook route with a corrupted signature; the real route must answer 401. */
  @Post("send-bad-signature")
  async sendBadSignature(@Body(BadSignature) { target }: { target: "provider" | "shopee" | "lazada" }) {
    if (target === "provider") {
      const raw = this.mockProvider().lastWebhook();
      if (!raw) throw new ConflictException("the mock provider has not sent a webhook yet");
      const body = JSON.parse(raw) as Record<string, unknown>;
      const { status } = await this.selfPost("/webhooks/provider", JSON.stringify({ ...body, sign: corrupt(String(body.sign)) }), JSON_HEADERS);
      return { target, status };
    }
    this.mockMarketplace();
    const last = this.store.lastSent[target];
    if (!last) throw new ConflictException(`nothing has been pushed to /webhooks/${target} yet`);
    const { status } = await this.selfPost(`/webhooks/${target}`, last.raw, { ...JSON_HEADERS, authorization: corrupt(last.authorization) });
    return { target, status };
  }

  // ---- listings ----

  /** Gives every DRAFT listing of the channel a mock item id and its variations mock SKU ids, and sets it LIVE (so price push has somewhere to go). */
  @Post("publish")
  async publish(@Body(Publish) body: { channel: "SHOPEE" | "LAZADA" }) {
    const ids = (await this.db.listing.findMany({ where: { channel: body.channel, status: "DRAFT" }, select: { id: true } })).map((l) => l.id);
    await this.db.$executeRaw`UPDATE "Listing" SET "externalItemId" = COALESCE("externalItemId", 'item-' || id), status = 'LIVE' WHERE id = ANY(${ids}::text[])`;
    await this.db.$executeRaw`UPDATE "Variation" SET "externalSkuId" = 'sku-' || id WHERE "listingId" = ANY(${ids}::text[]) AND "externalSkuId" IS NULL`;
    return { channel: body.channel, published: ids.length };
  }

  /** The variation's listing, with mock marketplace ids assigned (status untouched) where it has none. */
  private async sellable(channel: Channel, productCode: string) {
    const found = await this.db.variation.findUnique({ where: { channel_productCode: { channel, productCode } }, select: { id: true, listingId: true } });
    if (!found) throw new NotFoundException(`no ${channel} variation for product ${productCode}`);
    await this.db.$executeRaw`UPDATE "Listing" SET "externalItemId" = 'item-' || id WHERE id = ${found.listingId} AND "externalItemId" IS NULL`;
    await this.db.$executeRaw`UPDATE "Variation" SET "externalSkuId" = 'sku-' || id WHERE "listingId" = ${found.listingId} AND "externalSkuId" IS NULL`;
    return this.db.variation.findUniqueOrThrow({ where: { id: found.id }, include: { listing: true } });
  }

  /** The routes added for the demo sign pushes with the configured keys, so they run only against the mock marketplaces. */
  private mockMarketplace(): void {
    if (this.config.marketplaceMode !== "mock") throw new ConflictException("MARKETPLACE_MODE is not mock: this simulator route only drives the mock marketplaces");
  }

  // ---- Shopee ----

  private shopeeKey(): void {
    if (!this.config.shopee.partnerKey) throw new ConflictException("SHOPEE_PARTNER_KEY is empty: the simulator cannot sign Shopee pushes");
  }

  private async push(path: string, raw: string, authorization: string): Promise<void> {
    const { status } = await this.selfPost(path, raw, { ...JSON_HEADERS, authorization });
    if (status < 200 || status >= 300) throw new BadGatewayException(`our own ${path} answered HTTP ${status}`);
  }

  /** Signs and sends a push; the exact body and signature are kept per order so a retry can resend them byte for byte. */
  private pushShopee(orderSn: string, body: object): Promise<void> {
    const raw = JSON.stringify(body);
    const authorization = signShopeePush(raw, this.config.shopee);
    this.store.shopeeLastPush.set(orderSn, { raw, authorization });
    this.store.lastSent.shopee = { raw, authorization };
    return this.push("/webhooks/shopee", raw, authorization);
  }

  private shopeeOrder(sn: string): ShopeeOrderDetail {
    const o = this.store.shopeeOrders.get(sn);
    if (!o) throw new NotFoundException(`no simulated Shopee order ${sn}`);
    return o;
  }

  /** Moves the order's update time strictly forward, so every push about it has a distinct body. */
  private touchShopee(o: ShopeeOrderDetail): number {
    o.update_time = Math.max(nowSec(), (o.update_time ?? 0) + 1);
    return o.update_time;
  }

  private shopeeOrderPush(o: ShopeeOrderDetail): Promise<void> {
    const ts = this.touchShopee(o);
    return this.pushShopee(o.order_sn, { code: 3, shop_id: Number(this.config.shopee.shopId), timestamp: ts, success: 1, data: { ordersn: o.order_sn, status: o.order_status, completed_scenario: "", update_time: ts } });
  }

  @Post("shopee/order")
  async shopeeNewOrder(@Body(ShopeeOrder) body: { productCode: string; quantity: number; skipPush: boolean }) {
    this.shopeeKey();
    const v = await this.sellable("SHOPEE", body.productCode);
    const price = v.priceMyr.toFixed(2);
    const ts = nowSec();
    const o: ShopeeOrderDetail = {
      order_sn: `SIM${this.store.nextId()}`,
      order_status: "READY_TO_SHIP",
      currency: "MYR",
      create_time: ts,
      update_time: ts,
      pay_time: ts,
      total_amount: v.priceMyr.times(body.quantity).toFixed(2),
      buyer_user_id: 90001,
      buyer_username: "sim_buyer",
      item_list: [
        {
          item_id: v.listing.externalItemId!,
          item_name: v.listing.title,
          model_id: v.externalSkuId!,
          model_sku: v.productCode,
          model_quantity_purchased: body.quantity,
          model_discounted_price: price,
          model_original_price: price,
          order_item_id: this.store.nextId(),
        },
      ],
    };
    this.store.shopeeOrders.set(o.order_sn, o);
    if (!body.skipPush) await this.shopeeOrderPush(o);
    return { orderSn: o.order_sn, pushed: !body.skipPush };
  }

  /** The platform's retry: the last push about the order, byte-identical body and signature; the inbox dedupes it. */
  @Post("shopee/push-again")
  async shopeePushAgain(@Body(SnBody) body: { orderSn: string }) {
    this.shopeeKey();
    const last = this.store.shopeeLastPush.get(body.orderSn);
    if (!last) throw new NotFoundException(`no push sent yet for Shopee order ${body.orderSn}`);
    this.store.lastSent.shopee = last;
    await this.push("/webhooks/shopee", last.raw, last.authorization);
    return { orderSn: body.orderSn };
  }

  /**
   * The order completes: the escrow (paid − what Shopee refunded the buyer − the mock fees on the rest) becomes final, and the
   * COMPLETED push makes us read it.
   */
  @Post("shopee/complete")
  async shopeeComplete(@Body(SnBody) body: { orderSn: string }) {
    this.shopeeKey();
    const o = this.shopeeOrder(body.orderSn);
    const paid = dec(o.total_amount ?? "0");
    const refunded = this.shopeeRefunded(o, paid);
    const kept = paid.minus(refunded);
    const fees = Object.entries(SHOPEE_FEES).map(([name, rate]) => [name, round2(kept.times(rate))] as const);
    const escrow = kept.minus(fees.reduce((sum, [, f]) => sum.plus(f), dec(0)));
    this.store.shopeeEscrows.set(o.order_sn, {
      order_sn: o.order_sn,
      order_income: { escrow_amount: escrow.toFixed(2), escrow_amount_after_adjustment: escrow.toFixed(2), ...Object.fromEntries(fees.map(([n, f]) => [n, f.toFixed(2)])) },
    });
    o.order_status = "COMPLETED";
    await this.shopeeOrderPush(o);
    return { orderSn: o.order_sn, escrowAmount: escrow.toFixed(2), refundedMyr: refunded.toFixed(2) };
  }

  /** What Shopee paid back to the buyer: accepted returns and units the seller cancelled, or everything once the order is cancelled; at most what was paid. */
  private shopeeRefunded(o: ShopeeOrderDetail, paid: Decimal): Decimal {
    if (o.order_status === "CANCELLED") return paid;
    const returns = [...this.store.shopeeReturns.values()].filter((r) => r.order_sn === o.order_sn && r.status === "ACCEPTED").map((r) => dec(String(r.refund_amount)));
    const cancelled = this.store.shopeeCancelledLines.get(o.order_sn);
    const cancels = (o.item_list ?? []).map((i) => dec(String(i.model_discounted_price)).times(cancelled?.get(String(i.order_item_id)) ?? 0));
    const total = [...returns, ...cancels].reduce((sum, x) => sum.plus(x), dec(0));
    return total.gt(paid) ? paid : total;
  }

  @Post("shopee/return")
  async shopeeReturn(@Body(ShopeeReturn) body: { orderSn: string; quantity: number }) {
    this.shopeeKey();
    const o = this.shopeeOrder(body.orderSn);
    const line = o.item_list?.[0];
    if (!line) throw new BadRequestException("order has no lines");
    if (body.quantity > line.model_quantity_purchased) throw new BadRequestException(`order has only ${line.model_quantity_purchased} unit(s)`);
    const returnSn = `SIMRET${this.store.nextId()}`;
    const ts = this.touchShopee(o);
    const unit = dec(String(line.model_discounted_price));
    const detail: ShopeeReturnDetail = {
      return_sn: returnSn,
      order_sn: o.order_sn,
      status: "ACCEPTED",
      refund_amount: unit.times(body.quantity).toFixed(2),
      return_solution: 1,
      update_time: ts,
      item: [{ item_id: line.item_id, model_id: line.model_id, amount: body.quantity, refund_amount: unit.times(body.quantity).toFixed(2), item_sku: line.model_sku }],
    };
    this.store.shopeeReturns.set(returnSn, detail);
    await this.pushShopee(o.order_sn, { code: 29, shop_id: Number(this.config.shopee.shopId), timestamp: ts, success: 1, data: { order_sn: o.order_sn, return_sn: returnSn, updated_values: [{ field: "status", old_value: "REQUESTED", new_value: "ACCEPTED" }] } });
    return { orderSn: o.order_sn, returnSn };
  }

  /** The buyer asks to cancel (IN_CANCEL); the system answers per D9 through the mock API. */
  @Post("shopee/cancel")
  async shopeeCancel(@Body(SnBody) body: { orderSn: string }) {
    this.shopeeKey();
    const o = this.shopeeOrder(body.orderSn);
    o.order_status = "IN_CANCEL";
    await this.shopeeOrderPush(o);
    return { orderSn: o.order_sn };
  }

  /** Shopee cancelled the order itself (e.g. after the ship-by date) and refunded the buyer: the CANCELLED status push. */
  @Post("shopee/cancelled")
  async shopeeCancelled(@Body(SnBody) body: { orderSn: string }) {
    this.mockMarketplace();
    this.shopeeKey();
    const o = this.shopeeOrder(body.orderSn);
    o.order_status = "CANCELLED";
    await this.shopeeOrderPush(o);
    return { orderSn: o.order_sn, orderStatus: o.order_status };
  }

  // ---- Lazada ----

  private lazadaKey(): void {
    if (!this.config.lazada.appSecret) throw new ConflictException("LAZADA_APP_SECRET is empty: the simulator cannot sign Lazada pushes");
  }

  private pushLazada(body: object): Promise<void> {
    const raw = JSON.stringify(body);
    const authorization = signLazadaPush(raw, this.config.lazada);
    this.store.lastSent.lazada = { raw, authorization };
    return this.push("/webhooks/lazada", raw, authorization);
  }

  @Post("lazada/order")
  async lazadaNewOrder(@Body(Order) body: { productCode: string; quantity: number }) {
    this.lazadaKey();
    const v = await this.sellable("LAZADA", body.productCode);
    const price = v.priceMyr.toFixed(2);
    const orderId = this.store.nextId();
    const stamp = lazadaStamp(new Date());
    const order: LazadaOrder = {
      order_id: orderId,
      created_at: stamp,
      updated_at: stamp,
      statuses: ["pending"],
      price: v.priceMyr.times(body.quantity).toFixed(2),
      customer_first_name: "Sim",
      customer_last_name: "Buyer",
      buyer_id: "8800123",
    };
    // Lazada has no quantity: quantity 3 arrives as 3 order items
    const items: LazadaOrderItem[] = Array.from({ length: body.quantity }, () => ({
      order_item_id: this.store.nextId(),
      order_id: orderId,
      status: "pending",
      item_price: price,
      paid_price: price,
      sku: v.productCode,
      sku_id: v.externalSkuId!,
      is_digital: 1,
      need_cancel_confirm: false,
      is_cancel_pending: false,
      reverse_order_id: "",
    }));
    this.store.lazadaOrders.set(orderId, order);
    this.store.lazadaItems.set(orderId, items);
    await this.pushLazada({ seller_id: "seller-1", message_type: 0, timestamp: Date.now(), site: "lazada_my", data: { order_status: "pending", trade_order_id: orderId, trade_order_line_id: String(items[0]!.order_item_id), status_update_time: nowSec() } });
    return { orderId, orderItemIds: items.map((i) => String(i.order_item_id)) };
  }

  /**
   * A reverse order for the named items (one line per item), pushed as type 10: by default a RETURN Lazada already refunded.
   * `completed: false` leaves it requested (a RETURN then waits for the admin); a CANCEL Lazada completed is recorded as done.
   */
  @Post("lazada/reverse")
  lazadaReverse(@Body(LazadaReverse) body: { orderId: string; orderItemIds: string[]; requestType: "RETURN" | "CANCEL"; completed: boolean }) {
    return this.lazadaReverseOrder(body, body.requestType, body.completed);
  }

  /** The buyer asks to cancel single items: a requested CANCEL reverse order that waits for our accept / reject (D9). */
  @Post("lazada/cancel-item")
  lazadaCancelItems(@Body(LazadaItems) body: { orderId: string; orderItemIds: string[] }) {
    return this.lazadaReverseOrder(body, "CANCEL", false);
  }

  private async lazadaReverseOrder(body: { orderId: string; orderItemIds: string[] }, requestType: "RETURN" | "CANCEL", completed: boolean) {
    this.mockMarketplace();
    this.lazadaKey();
    const order = this.store.lazadaOrders.get(body.orderId);
    const items = this.store.lazadaItems.get(body.orderId);
    if (!order || !items) throw new NotFoundException(`no simulated Lazada order ${body.orderId}`);
    const picked = body.orderItemIds.map((id) => {
      const item = items.find((i) => String(i.order_item_id) === id);
      if (!item) throw new BadRequestException(`order ${body.orderId} has no item ${id}`);
      return item;
    });
    const status = completed ? "REFUND_SUCCESS" : "REQUEST_INITIATE";
    const reverseId = this.store.nextId();
    const lines = picked.map((i) => ({
      reverse_order_line_id: this.store.nextId(),
      trade_order_line_id: i.order_item_id,
      reverse_status: status,
      refund_amount: Number(dec(String(i.paid_price ?? i.item_price)).times(100).toFixed(0)), // cents
    }));
    const detail: LazadaReverseDetail = { reverse_order_id: reverseId, trade_order_id: body.orderId, request_type: requestType, reverse_status: status, reverse_order_lines: lines };
    this.store.lazadaReverses.set(reverseId, detail);
    for (const i of picked) {
      i.reverse_order_id = reverseId;
      if (requestType === "CANCEL" && completed) i.status = "canceled";
      if (requestType === "CANCEL" && !completed) {
        // the items wait for the seller's decision; a poll of the order sees it too
        i.need_cancel_confirm = true;
        i.is_cancel_pending = true;
      }
    }
    order.updated_at = lazadaStamp(new Date());
    await this.pushLazada({
      seller_id: "seller-1",
      message_type: 10,
      timestamp: Date.now(),
      site: "lazada_my",
      data: { reverse_order_id: reverseId, reverse_order_line_id: String(lines[0]!.reverse_order_line_id), reverse_status: status, trade_order_id: body.orderId, trade_order_line_id: String(picked[0]!.order_item_id), status_update_time: nowSec() },
    });
    return { orderId: body.orderId, reverseOrderId: reverseId, requestType, reverseStatus: status };
  }

  /**
   * The order settles: finance rows per item (price credit, commission, payment fee; all paid), plus reversal rows (the refund,
   * and the commission and payment fee on it given back) for every item Lazada refunded; then the finance sync reads them.
   */
  @Post("lazada/settle")
  async lazadaSettle(@Body(LazadaSettle) body: { orderId: string }) {
    const items = this.store.lazadaItems.get(body.orderId);
    if (!items) throw new NotFoundException(`no simulated Lazada order ${body.orderId}`);
    const refunded = await this.lazadaRefunded(body.orderId, items);
    const row = (i: LazadaOrderItem, tag: string, fee: string, amount: string): LazadaFinanceRow => ({
      transaction_type: fee,
      fee_name: fee,
      amount,
      order_no: body.orderId,
      orderItem_no: i.order_item_id,
      transaction_number: `SIM-${i.order_item_id}-${tag}`,
      paid_status: "paid",
    });
    const rows = items.flatMap((i) => {
      const paid = dec(String(i.paid_price ?? i.item_price));
      const back = refunded.get(String(i.order_item_id));
      return [
        row(i, "credit", "Item Price Credit", paid.toFixed(2)),
        row(i, "commission", "Commission", round2(paid.times(LAZADA_COMMISSION)).negated().toFixed(2)),
        row(i, "payfee", "Payment Fee", round2(paid.times(LAZADA_PAYMENT_FEE)).negated().toFixed(2)),
        ...(back
          ? [
              row(i, "reversal", "Reversal Item Price", back.negated().toFixed(2)),
              row(i, "revcommission", "Reversal Commission", round2(back.times(LAZADA_COMMISSION)).toFixed(2)),
              row(i, "revpayfee", "Reversal Payment Fee", round2(back.times(LAZADA_PAYMENT_FEE)).toFixed(2)),
            ]
          : []),
      ];
    });
    const mine = new Set(rows.map((r) => r.transaction_number));
    this.store.lazadaFinance = [...this.store.lazadaFinance.filter((r) => !mine.has(r.transaction_number)), ...rows]; // settling twice does not double the rows
    const now = new Date();
    const { stored } = await this.lazadaPoll.syncFinance(new Date(now.getTime() - 24 * 3_600_000), new Date(now.getTime() + 3_600_000));
    return { orderId: body.orderId, financeRows: rows.length, stored };
  }

  /**
   * Order item id → what Lazada refunded its buyer: lines of a completed reverse order, cancelled items, and lines of a requested
   * return our admin completed (a seller approves returns in Lazada's seller centre, outside this system: the mock takes the
   * admin's decision as the seller's).
   */
  private async lazadaRefunded(orderId: string, items: LazadaOrderItem[]): Promise<Map<string, Decimal>> {
    const reverses = [...this.store.lazadaReverses.values()].filter((r) => String(r.trade_order_id) === orderId);
    const approved = await this.db.refund.findMany({
      where: { channel: "LAZADA", status: "COMPLETED", externalRefundId: { in: reverses.map((r) => String(r.reverse_order_id)) } },
      select: { externalRefundId: true },
    });
    const approvedIds = new Set(approved.map((r) => r.externalRefundId));
    const out = new Map<string, Decimal>();
    for (const r of reverses) {
      const done = lazadaReverseState(r.reverse_status ?? r.reverse_order_lines[0]?.reverse_status) === "COMPLETED" || approvedIds.has(String(r.reverse_order_id));
      if (done) for (const l of r.reverse_order_lines) out.set(String(l.trade_order_line_id), round2(dec(String(l.refund_amount)).div(100))); // cents
    }
    for (const i of items) if (i.status === "canceled" && !out.has(String(i.order_item_id))) out.set(String(i.order_item_id), dec(String(i.paid_price ?? i.item_price)));
    return out;
  }

  // ---- provider ----

  private mockProvider(): MockProviderClient {
    if (!(this.provider instanceof MockProviderClient)) throw new ConflictException("PROVIDER_MODE is not mock: this simulator route only drives the mock provider");
    return this.provider;
  }

  @Post("provider/fail-next")
  failNext(@Body(FailNext) body: { code: string | null; count: number }) {
    this.mockProvider().setFailNext(body.code, body.count);
    return { failNext: body.code, count: body.code === null ? 0 : body.count };
  }

  /** The mock provider does not send its next issuance webhook; reconciliation recovers the eSIM after RECONCILE_AFTER_MS. */
  @Post("provider/drop-next-webhook")
  dropNextWebhook() {
    this.mockProvider().dropNextWebhook();
    return { dropNextWebhook: true };
  }

  /** The provider's cost of a product changes in the mock catalogue; the next catalogue sync picks it up and reprices. */
  @Post("provider/cost-change")
  costChange(@Body(CostChange) body: { productCode: string; netPriceUsd: string }) {
    const previous = this.mockProvider().setNetPrice(body.productCode, body.netPriceUsd);
    if (previous === null) throw new NotFoundException(`the mock provider has no product ${body.productCode}`);
    return { productCode: body.productCode, netPriceUsd: dec(body.netPriceUsd).toFixed(2), previousNetPriceUsd: dec(previous).toFixed(2) };
  }

  /**
   * The buyer uses the eSIM: the mock provider reports the new order status (and profile state) from now on, and its signed
   * eventType 5 (and 4) webhooks go through the real webhook route. Answers the HTTP status of each post.
   */
  @Post("provider/usage")
  async usage(@Body(Usage) body: { unitId: string; orderStatus: "INUSE" | "USED" | "NOTACTIVE"; profileState?: "Installed" | "Enabled" }) {
    const mock = this.mockProvider();
    const unit = await this.db.esimUnit.findUnique({ where: { id: body.unitId }, select: { providerOrderNo: true, iccid: true } });
    if (!unit) throw new NotFoundException(`no unit ${body.unitId}`);
    if (!unit.providerOrderNo || !unit.iccid) throw new ConflictException("the unit has no provider order yet: its eSIM was not issued");
    const statuses: number[] = [];
    for (const raw of mock.usageEvents({ orderNo: unit.providerOrderNo, iccid: unit.iccid, orderStatus: body.orderStatus, profileState: body.profileState })) {
      statuses.push((await this.selfPost("/webhooks/provider", raw, JSON_HEADERS)).status);
    }
    return body.profileState ? { status: statuses[1], profileEventStatus: statuses[0] } : { status: statuses[0] };
  }

  /**
   * Re-POSTs the last webhook the mock provider sent, byte for byte; the inbox dedupe makes it a no-op. Answers which webhook it
   * was: its eventType, the key's last 8 characters and the provider order number; never the eSIM, the full key or the payload.
   */
  @Post("provider/replay-last-webhook")
  async replayLastWebhook() {
    const raw = this.mockProvider().lastWebhook();
    if (!raw) throw new ConflictException("the mock provider has not sent a webhook yet");
    const { status } = await this.selfPost("/webhooks/provider", raw, JSON_HEADERS);
    const data = (JSON.parse(raw) as { data?: { eventType?: number; idempotencyKey?: string } }).data ?? {};
    return { status, eventType: data.eventType ?? null, idempotencyKeyTail: data.idempotencyKey?.slice(-8) ?? null, orderNo: webhookOrderNo(data) };
  }
}
