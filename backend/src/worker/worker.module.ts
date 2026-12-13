import { Module } from "@nestjs/common";
import { ScheduleModule } from "@nestjs/schedule";
import { CatalogueModule } from "../catalogue/catalogue.module.js";
import { LazadaModule } from "../channels/lazada/lazada.module.js";
import { ShopeeModule } from "../channels/shopee/shopee.module.js";
import { DeliveryModule } from "../delivery/delivery.module.js";
import { IssuanceModule } from "../issuance/issuance.module.js";
import { OrdersModule } from "../orders/orders.module.js";
import { PricingModule } from "../pricing/pricing.module.js";
import { RefundsModule } from "../refunds/refunds.module.js";
import { WorkerService } from "./worker.service.js";

@Module({
  imports: [ScheduleModule.forRoot(), CatalogueModule, OrdersModule, IssuanceModule, DeliveryModule, RefundsModule, PricingModule, ShopeeModule, LazadaModule],
  providers: [WorkerService],
})
export class WorkerModule {}
