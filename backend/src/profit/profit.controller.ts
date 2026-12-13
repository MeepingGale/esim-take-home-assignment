import { Controller, Get, NotFoundException, Param, UseGuards } from "@nestjs/common";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { ProfitService } from "./profit.service.js";

@Controller()
export class ProfitController {
  constructor(
    private readonly db: PrismaService,
    private readonly profit: ProfitService,
  ) {}

  @Get("admin/orders/:id/profit")
  @UseGuards(AdminKeyGuard)
  async get(@Param("id") id: string) {
    if (!(await this.db.order.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundException();
    return this.profit.computeOrderProfit(id);
  }
}
