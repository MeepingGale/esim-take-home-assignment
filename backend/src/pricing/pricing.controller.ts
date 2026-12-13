import { BadRequestException, Body, Controller, Get, Param, Put, UseGuards } from "@nestjs/common";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import type { Decimal } from "../common/money.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { PricingService } from "./pricing.service.js";

/** At least 2 decimal places ("1.50", "4.00"), more when stored ("4.37125"). */
const show = (d: Decimal) => d.toFixed(Math.max(2, d.decimalPlaces()));

@Controller("admin")
@UseGuards(AdminKeyGuard)
export class PricingController {
  constructor(
    private readonly pricing: PricingService,
    private readonly db: PrismaService,
  ) {}

  @Put("variations/:id/price")
  setPrice(@Param("id") id: string, @Body() body: { priceMyr?: unknown }) {
    if (body?.priceMyr !== null && typeof body?.priceMyr !== "string") throw new BadRequestException("priceMyr must be a string or null");
    return this.pricing.setPriceOverride(id, body.priceMyr);
  }

  /** The current markup and FX (what PUT /admin/pricing-config last set, or the seed's defaults). */
  @Get("pricing-config")
  async getConfig() {
    const c = await this.db.pricingConfig.findUniqueOrThrow({ where: { id: 1 } });
    return { markup: show(c.markup), fxUsdMyr: show(c.fxUsdMyr), updatedAt: c.updatedAt };
  }

  @Put("pricing-config")
  setConfig(@Body() body: { markup?: unknown; fxUsdMyr?: unknown }) {
    if (typeof body?.markup !== "string" || typeof body?.fxUsdMyr !== "string") throw new BadRequestException("markup and fxUsdMyr must be strings");
    return this.pricing.updatePricingConfig({ markup: body.markup, fxUsdMyr: body.fxUsdMyr });
  }
}
