import { randomBytes, randomUUID } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { APP_CONFIG, CLOCK } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import type { Prisma } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { channelOrderNo, PurchaseService } from "./purchase.service.js";
import type { NormalizedOrder } from "./types.js";

@Injectable()
export class OrdersService {
  private readonly log = new Logger(OrdersService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly purchase: PurchaseService,
    @Inject(CLOCK) private readonly clock: () => Date,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Idempotent on (channel, externalOrderId): a repeat returns the existing order with `created: false` and buys nothing.
   * A new order gets one EsimUnit per purchased eSIM, each with attempt #1 and its idempotency key committed before any provider call.
   */
  async ingestOrder(o: NormalizedOrder): Promise<{ orderId: string; accessToken: string; created: boolean }> {
    const now = this.clock();
    const result = await this.db.$transaction(async (tx) => {
      const [order] = await tx.order.createManyAndReturn({
        data: [
          {
            channel: o.channel,
            externalOrderId: o.externalOrderId,
            accessToken: randomBytes(32).toString("base64url"),
            buyerEmail: o.buyer.email,
            buyerName: o.buyer.name,
            buyerRef: o.buyer.ref,
            totalPaidMyr: o.totalPaidMyr,
            paidAt: o.paidAt,
            raw: o.raw as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
        select: { id: true, accessToken: true },
      });
      if (!order) {
        const existing = await tx.order.findUniqueOrThrow({
          where: { channel_externalOrderId: { channel: o.channel, externalOrderId: o.externalOrderId } },
          select: { id: true, accessToken: true },
        });
        return { orderId: existing.id, accessToken: existing.accessToken, created: false, unitIds: [] as string[] };
      }

      const { fxUsdMyr } = await tx.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
      const variations = await tx.variation.findMany({
        where: { channel: o.channel, productCode: { in: o.items.map((i) => i.productCode) } },
        select: { id: true, productCode: true, product: { select: { netPriceUsd: true } } },
      });
      const byCode = new Map(variations.map((v) => [v.productCode, v]));

      const items: Prisma.OrderItemCreateManyInput[] = [];
      const units: Prisma.EsimUnitCreateManyInput[] = [];
      const attempts: Prisma.PurchaseAttemptCreateManyInput[] = [];
      o.items.forEach((item, lineIdx) => {
        const v = byCode.get(item.productCode);
        const orderItemId = randomUUID();
        items.push({ id: orderItemId, orderId: order.id, externalLineId: item.externalLineId, variationId: v?.id ?? null, productCode: item.productCode, quantity: item.quantity, unitPriceMyr: item.unitPriceMyr });
        if (!v) {
          this.log.warn(`order ${o.channel}/${o.externalOrderId} line ${item.externalLineId}: SKU ${item.productCode} is not mapped on ${o.channel}; stored, nothing bought`);
          return;
        }
        for (let unitIndex = 0; unitIndex < item.quantity; unitIndex++) {
          const unitId = randomUUID();
          units.push({ id: unitId, orderItemId, unitIndex, productCode: item.productCode, costUsd: v.product.netPriceUsd, fxUsdMyr, nextAttemptAt: now });
          attempts.push({
            unitId,
            attemptNo: 1,
            idempotencyKey: randomUUID(),
            channelOrderNo: channelOrderNo({ channel: o.channel, externalOrderId: o.externalOrderId, lineIdx, unitIndex, unitId, attemptNo: 1 }),
          });
        }
      });
      await tx.orderItem.createMany({ data: items });
      await tx.esimUnit.createMany({ data: units });
      await tx.purchaseAttempt.createMany({ data: attempts });
      return { orderId: order.id, accessToken: order.accessToken, created: true, unitIds: units.map((u) => u.id!) };
    });

    if (this.config.backgroundKicks) {
      for (const id of result.unitIds) {
        setImmediate(() => void this.purchase.purchaseUnit(id).catch((e) => this.log.error(`purchase of unit ${id} failed; the sweep will retry it: ${e}`)));
      }
    }
    return { orderId: result.orderId, accessToken: result.accessToken, created: result.created };
  }
}
