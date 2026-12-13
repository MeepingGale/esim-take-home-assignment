import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Put, Query, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { z } from "zod";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import { DomainError } from "../common/domain-error.js";
import { ZodPipe } from "../common/zod.pipe.js";
import type { Prisma, RefundUnit } from "../generated/prisma/client.js";
import type { RefundStatus } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RefundsService } from "./refunds.service.js";

const STATUSES = ["REQUESTED", "COMPLETED", "REJECTED"];

const refundRequest = z.object({ externalRefundId: z.string().min(1).max(64), unitIds: z.array(z.uuid()).min(1).max(50) });
type RefundRequest = z.infer<typeof refundRequest>;
const completeBody = z.object({ buyerAmounts: z.array(z.object({ unitId: z.uuid(), amountMyr: z.string() })).default([]) });
type CompleteBody = z.infer<typeof completeBody>;
const creditBody = z.object({ amountUsd: z.string() });
type CreditBody = z.infer<typeof creditBody>;

const WITH_UNITS = {
  order: { select: { externalOrderId: true } },
  units: { include: { unit: { select: { unitIndex: true, costUsd: true, issuedAt: true, orderItem: { select: { externalLineId: true, productCode: true, unitPriceMyr: true } } } } } },
} as const;
type RefundWithUnits = Prisma.RefundGetPayload<{ include: typeof WITH_UNITS }>;

/**
 * Money as strings; usage parsed; `exceedsPaid` flags a buyer refund above what was paid for the unit (marketplaces only);
 * `issued` = the provider issued (we bought) the eSIM, so a provider credit can be asked for.
 */
function refundUnitView(ru: RefundUnit) {
  return {
    id: ru.id,
    refundId: ru.refundId,
    unitId: ru.unitId,
    buyerAmountMyr: ru.buyerAmountMyr.toFixed(2),
    providerCreditUsd: ru.providerCreditUsd?.toFixed(2) ?? null,
    providerCreditAt: ru.providerCreditAt,
    providerCreditBy: ru.providerCreditBy,
    usageAtRefund: ru.usageAtRefund ? (JSON.parse(ru.usageAtRefund) as unknown) : null,
    terminateResult: ru.terminateResult,
  };
}

function refundView({ order, units, raw: _raw, ...r }: RefundWithUnits) {
  return {
    ...r,
    externalOrderId: order.externalOrderId,
    buyerRefundMyr: r.buyerRefundMyr.toFixed(2),
    units: units.map(({ unit, ...ru }) => ({
      ...refundUnitView(ru),
      externalLineId: unit.orderItem.externalLineId,
      productCode: unit.orderItem.productCode,
      unitIndex: unit.unitIndex,
      paidMyr: unit.orderItem.unitPriceMyr.toFixed(2),
      exceedsPaid: ru.buyerAmountMyr.gt(unit.orderItem.unitPriceMyr),
      costUsd: unit.costUsd.toFixed(2),
      issued: unit.issuedAt !== null,
    })),
  };
}

@Controller()
export class RefundsController {
  constructor(
    private readonly db: PrismaService,
    private readonly refunds: RefundsService,
  ) {}

  /** The buyer asks for a refund of some units of their website order (the order token is the credential); an admin decides. */
  @Post("orders/by-token/:token/refund-requests")
  async request(@Param("token") token: string, @Body(new ZodPipe(refundRequest)) body: RefundRequest, @Res({ passthrough: true }) res: Response) {
    const order = await this.db.order.findUnique({ where: { accessToken: token }, select: { channel: true, externalOrderId: true } });
    if (!order) throw new NotFoundException();
    if (order.channel !== "WEBSITE") throw new DomainError("REFUND_VIA_MARKETPLACE");
    const result = await this.refunds.requestRefund({ channel: "WEBSITE", externalOrderId: order.externalOrderId, externalRefundId: body.externalRefundId, status: "REQUESTED", lines: [], unitIds: body.unitIds, raw: body });
    res.status(result.created ? 201 : 200);
    return result;
  }

  @Get("admin/refunds")
  @UseGuards(AdminKeyGuard)
  async list(@Query("status") status?: string) {
    if (status && !STATUSES.includes(status)) throw new BadRequestException(`status must be one of ${STATUSES.join(", ")}`);
    const rows = await this.db.refund.findMany({ where: status ? { status: status as RefundStatus } : {}, orderBy: { requestedAt: "desc" }, include: WITH_UNITS });
    return rows.map(refundView);
  }

  @Post("admin/refunds/:id/complete")
  @HttpCode(200)
  @UseGuards(AdminKeyGuard)
  async complete(@Param("id") id: string, @Body(new ZodPipe(completeBody)) body: CompleteBody) {
    await this.mustExist(id);
    await this.refunds.complete(id, body.buyerAmounts);
    return this.view(id);
  }

  @Post("admin/refunds/:id/reject")
  @HttpCode(200)
  @UseGuards(AdminKeyGuard)
  async reject(@Param("id") id: string) {
    await this.mustExist(id);
    await this.refunds.reject(id);
    return this.view(id);
  }

  /** What the provider credited back for one refunded unit, entered by an admin after asking the provider manually. */
  @Put("admin/refund-units/:id/provider-credit")
  @UseGuards(AdminKeyGuard)
  async credit(@Param("id") id: string, @Body(new ZodPipe(creditBody)) body: CreditBody) {
    if (!(await this.db.refundUnit.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundException();
    return refundUnitView(await this.refunds.recordProviderCredit(id, body.amountUsd, "admin"));
  }

  private async mustExist(id: string): Promise<void> {
    if (!(await this.db.refund.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundException();
  }

  private async view(id: string) {
    return refundView(await this.db.refund.findUniqueOrThrow({ where: { id }, include: WITH_UNITS }));
  }
}
