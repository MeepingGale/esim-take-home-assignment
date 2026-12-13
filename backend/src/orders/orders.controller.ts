import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, HttpStatus, Inject, NotFoundException, Param, Post, Query, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import { dec } from "../common/money.js";
import { APP_CONFIG, CLOCK } from "../common/tokens.js";
import { WebsiteKeyGuard } from "../common/website-key.guard.js";
import type { AppConfig } from "../config/app-config.js";
import { ZodPipe } from "../common/zod.pipe.js";
import type { Channel, OrderStatus } from "../generated/prisma/enums.js";
import type { Prisma } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { OrdersService } from "./orders.service.js";

const CHANNELS = ["WEBSITE", "SHOPEE", "LAZADA"];
const STATUSES = ["RECEIVED", "FULFILLING", "COMPLETED", "PARTIALLY_FAILED", "CANCELLED"];

const placeOrder = z.object({
  externalOrderId: z.string().min(1).max(64),
  buyer: z.object({ email: z.email(), name: z.string().optional() }),
  items: z.array(z.object({ productCode: z.string().min(1), quantity: z.int().min(1).max(10) })).min(1).max(20),
  paidAt: z.iso.datetime(),
});
type PlaceOrder = z.infer<typeof placeOrder>;
const checkout = placeOrder.omit({ paidAt: true });
type Checkout = z.infer<typeof checkout>;
const releaseHolds = z.object({ reason: z.enum(["BALANCE_LOW"]).default("BALANCE_LOW") });
type ReleaseHolds = z.infer<typeof releaseHolds>;

/** Last 6 characters only: `…ABC123`. */
const mask = (qr: string | null) => (qr ? `…${qr.slice(-6)}` : null);

const WITH_UNITS = { items: { include: { units: { orderBy: { unitIndex: "asc" as const } } } } };
const ATTEMPT_FIELDS = { attemptNo: true, idempotencyKey: true, channelOrderNo: true, status: true, errorCode: true, sendCount: true, createdAt: true } as const;
const WITH_ATTEMPTS = { items: { include: { units: { orderBy: { unitIndex: "asc" as const }, include: { attempts: { orderBy: { attemptNo: "asc" as const }, select: ATTEMPT_FIELDS } } } } } };
type OrderWithUnits = Prisma.OrderGetPayload<{ include: typeof WITH_UNITS }>;
type Attempt = Prisma.PurchaseAttemptGetPayload<{ select: typeof ATTEMPT_FIELDS }>;
type Unit = OrderWithUnits["items"][number]["units"][number] & { attempts?: Attempt[] };

/** A purchase attempt for the admin: the idempotency key shortened to its last 8 characters (enough to tell attempts apart). */
const attemptView = ({ idempotencyKey, ...a }: Attempt) => ({ ...a, idempotencyKeyTail: idempotencyKey.slice(-8) });

/** Order lines in the channel's line order ("2" before "10"); the buyer page and the admin views list (and number) eSIMs in this order. */
const inLineOrder = <T extends { externalLineId: string }>(items: T[]): T[] => [...items].sort((a, b) => a.externalLineId.localeCompare(b.externalLineId, "en", { numeric: true }));

/** Admin projection: full detail, QR masked, never the buyer's access token; the detail view adds each unit's attempts. */
function adminView({ accessToken: _token, items: unordered, ...order }: Omit<OrderWithUnits, "items"> & { items: (OrderWithUnits["items"][number] & { units: Unit[] })[] }) {
  const items = inLineOrder(unordered);
  return {
    ...order,
    totalPaidMyr: order.totalPaidMyr.toFixed(2),
    items: items.map(({ units: _u, ...i }) => ({ ...i, unitPriceMyr: i.unitPriceMyr.toFixed(2) })),
    units: items
      .flatMap((i) => i.units)
      .map(({ attempts, ...u }) => ({
        ...u,
        costUsd: u.costUsd.toFixed(2),
        fxUsdMyr: u.fxUsdMyr.toString(),
        qrCode: mask(u.qrCode),
        ...(attempts ? { attempts: attempts.map(attemptView) } : {}),
      })),
  };
}

@Controller()
export class OrdersController {
  constructor(
    private readonly db: PrismaService,
    private readonly orders: OrdersService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: () => Date,
  ) {}

  /** Website checkout after payment capture: server-to-server, so it needs the website key (otherwise anyone could place "paid" orders). Prices come from the LIVE website variation, never from the client. */
  @Post("orders")
  @UseGuards(WebsiteKeyGuard)
  place(@Body(new ZodPipe(placeOrder)) body: PlaceOrder, @Res({ passthrough: true }) res: Response) {
    return this.placeWebsiteOrder(body, res);
  }

  /**
   * Demo stand-in for the shop backend plus payment gateway: "captures" payment instantly (paidAt = now, server side)
   * and feeds the same ingest path. Exists only when MOCK_CHECKOUT_ENABLED; production checkout goes through the real
   * website backend calling `POST /orders` with the website key.
   */
  @Post("shop/checkout")
  checkout(@Body(new ZodPipe(checkout)) body: Checkout, @Res({ passthrough: true }) res: Response) {
    if (!this.config.mockCheckoutEnabled) throw new NotFoundException();
    return this.placeWebsiteOrder({ ...body, paidAt: this.clock().toISOString() }, res);
  }

  private async placeWebsiteOrder(body: PlaceOrder, res: Response) {
    const codes = [...new Set(body.items.map((i) => i.productCode))];
    const variations = await this.db.variation.findMany({
      where: { channel: "WEBSITE", productCode: { in: codes }, listing: { status: "LIVE" }, product: { onSale: true } },
      select: { productCode: true, priceMyr: true },
    });
    const price = new Map(variations.map((v) => [v.productCode, v.priceMyr]));
    const unknown = codes.filter((c) => !price.has(c));
    if (unknown.length) throw new BadRequestException({ error: "UNKNOWN_PRODUCT", details: unknown });

    const items = body.items.map((i, n) => ({ externalLineId: String(n + 1), productCode: i.productCode, quantity: i.quantity, unitPriceMyr: price.get(i.productCode)! }));
    const result = await this.orders.ingestOrder({
      channel: "WEBSITE",
      externalOrderId: body.externalOrderId,
      buyer: body.buyer,
      paidAt: new Date(body.paidAt),
      totalPaidMyr: items.reduce((sum, i) => sum.plus(i.unitPriceMyr.times(i.quantity)), dec(0)),
      items,
      raw: body,
    });
    if (!result.created && !(await this.sameOrder(result.orderId, body))) throw new ConflictException({ error: "IDEMPOTENCY_CONFLICT" });
    res.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
    return result;
  }

  /** A replay gets the token back only when it is the same buyer and the same items. */
  private async sameOrder(orderId: string, body: PlaceOrder): Promise<boolean> {
    const stored = await this.db.order.findUniqueOrThrow({ where: { id: orderId }, select: { buyerEmail: true, items: { select: { productCode: true, quantity: true } } } });
    const lines = (xs: { productCode: string; quantity: number }[]) => xs.map((i) => `${i.productCode}:${i.quantity}`).sort().join(",");
    return stored.buyerEmail?.toLowerCase() === body.buyer.email.toLowerCase() && lines(stored.items) === lines(body.items);
  }

  /**
   * Buyer view: the order token is the credential. `channel` tells the page whether refunds are asked here (website) or on the
   * marketplace. Each line names its `plan` (listing title, Data and Days; null for an unmapped SKU). `refundRequested` = the
   * unit is on refund hold (a non-rejected refund exists); `refundedMyr` = what a completed website refund paid back for it (null
   * on marketplace orders: the platform pays the buyer, so the page says only "Refunded"). The QR is shown only for delivered
   * units that are not on refund hold. Units come in the admin views' order, so "eSIM n" is the same eSIM on both.
   */
  @Get("orders/by-token/:token")
  async byToken(@Param("token") token: string) {
    const order = await this.db.order.findUnique({
      where: { accessToken: token },
      include: {
        items: {
          include: {
            variation: { select: { tier1Value: true, tier2Value: true, listing: { select: { title: true } } } },
            units: { orderBy: { unitIndex: "asc" }, include: { refundUnit: { select: { buyerAmountMyr: true, refund: { select: { status: true } } } } } },
          },
        },
      },
    });
    if (!order) throw new NotFoundException();
    const items = inLineOrder(order.items);
    return {
      id: order.id,
      channel: order.channel,
      status: order.status,
      totalPaidMyr: order.totalPaidMyr.toFixed(2),
      currency: order.currency,
      paidAt: order.paidAt,
      items: items.map(({ variation: v, ...i }) => ({
        id: i.id,
        productCode: i.productCode,
        quantity: i.quantity,
        unitPriceMyr: i.unitPriceMyr.toFixed(2),
        plan: v ? { title: v.listing.title, data: v.tier1Value, days: v.tier2Value } : null,
      })),
      units: items.flatMap((i) => i.units).map((u) => {
        const visible = u.status === "DELIVERED" && !u.refundHold;
        const refundedMyr = order.channel === "WEBSITE" && u.refundUnit?.refund.status === "COMPLETED" ? u.refundUnit.buyerAmountMyr.toFixed(2) : null;
        return { id: u.id, orderItemId: u.orderItemId, status: u.status, refundRequested: u.refundHold, refundedMyr, ...(visible ? { iccid: u.iccid, qrCode: u.qrCode } : {}) };
      }),
    };
  }

  /**
   * After a provider top-up: units held for that reason (PENDING, `BALANCE_LOW`) become due now instead of at the end of their
   * 15-min hold; the worker's next sweep sends each with its current key. A conditional update of each unit's own row; the
   * claim version is the sweep's to take. `released` counts the units that were still waiting.
   */
  @Post("admin/units/release-holds")
  @HttpCode(200)
  @UseGuards(AdminKeyGuard)
  async releaseHolds(@Body(new ZodPipe(releaseHolds)) body: ReleaseHolds) {
    const now = this.clock();
    const { count } = await this.db.esimUnit.updateMany({ where: { status: "PENDING", holdReason: body.reason, nextAttemptAt: { gt: now } }, data: { nextAttemptAt: now } });
    return { released: count };
  }

  @Get("admin/orders")
  @UseGuards(AdminKeyGuard)
  async list(@Query("channel") channel?: string, @Query("status") status?: string) {
    if (channel && !CHANNELS.includes(channel)) throw new BadRequestException("channel must be WEBSITE, SHOPEE or LAZADA");
    if (status && !STATUSES.includes(status)) throw new BadRequestException(`status must be one of ${STATUSES.join(", ")}`);
    const rows = await this.db.order.findMany({
      where: { ...(channel ? { channel: channel as Channel } : {}), ...(status ? { status: status as OrderStatus } : {}) },
      orderBy: { paidAt: "desc" },
      include: WITH_UNITS,
    });
    return rows.map(adminView);
  }

  @Get("admin/orders/:id")
  @UseGuards(AdminKeyGuard)
  async detail(@Param("id") id: string) {
    const order = await this.db.order.findUnique({ where: { id }, include: WITH_ATTEMPTS });
    if (!order) throw new NotFoundException();
    return adminView(order);
  }
}
