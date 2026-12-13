import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { z } from "zod";
import { AdminKeyGuard } from "../common/admin-key.guard.js";
import { ZodPipe } from "../common/zod.pipe.js";
import { ReportsService } from "./profit-report.service.js";

const date = z.iso.date();
const query = z
  .object({ from: date, to: date })
  .refine((q) => q.from <= q.to, { message: "from must be on or before to" })
  .refine((q) => (Date.parse(`${q.to}T00:00:00Z`) - Date.parse(`${q.from}T00:00:00Z`)) / 86_400_000 < 366, { message: "range is at most 366 days" });

@Controller()
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  /** `from` and `to` are Asia/Kuala_Lumpur calendar dates, both inclusive. */
  @Get("admin/reports/profit")
  @UseGuards(AdminKeyGuard)
  profit(@Query(new ZodPipe(query)) q: z.infer<typeof query>) {
    return this.reports.profitReport({ from: new Date(`${q.from}T00:00:00Z`), to: new Date(`${q.to}T00:00:00Z`) });
  }
}
