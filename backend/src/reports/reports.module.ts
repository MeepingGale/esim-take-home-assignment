import { Module } from "@nestjs/common";
import { ProfitModule } from "../profit/profit.module.js";
import { ReportsController } from "./reports.controller.js";
import { ReportsService } from "./profit-report.service.js";

@Module({ imports: [ProfitModule], controllers: [ReportsController], providers: [ReportsService], exports: [ReportsService] })
export class ReportsModule {}
