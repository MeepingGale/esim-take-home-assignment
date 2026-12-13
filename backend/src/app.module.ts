import { Global, Module } from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { CLOCK, APP_CONFIG } from "./common/tokens.js";
import { DomainErrorFilter } from "./common/errors.js";
import { InboundEventsController } from "./common/inbound-events.controller.js";
import { loadConfig } from "./config/app-config.js";
import { HealthController } from "./health.controller.js";
import { LazadaModule } from "./channels/lazada/lazada.module.js";
import { ShopeeModule } from "./channels/shopee/shopee.module.js";
import { CatalogueModule } from "./catalogue/catalogue.module.js";
import { IssuanceModule } from "./issuance/issuance.module.js";
import { ListingsModule } from "./listings/listings.module.js";
import { OrdersModule } from "./orders/orders.module.js";
import { ProfitModule } from "./profit/profit.module.js";
import { ReportsModule } from "./reports/reports.module.js";
import { PricingModule } from "./pricing/pricing.module.js";
import { ProviderModule } from "./provider/provider.module.js";
import { SimulatorModule } from "./simulator/simulator.module.js";
import { WorkerModule } from "./worker/worker.module.js";
import { PrismaModule } from "./prisma/prisma.module.js";

@Global()
@Module({
  imports: [PrismaModule, CatalogueModule, ListingsModule, PricingModule, ProviderModule, OrdersModule, IssuanceModule, ShopeeModule, LazadaModule, ProfitModule, ReportsModule, SimulatorModule, WorkerModule],
  controllers: [HealthController, InboundEventsController],
  providers: [
    { provide: APP_CONFIG, useFactory: () => loadConfig(process.env) },
    { provide: CLOCK, useValue: () => new Date() },
    { provide: APP_FILTER, useClass: DomainErrorFilter },
  ],
  exports: [APP_CONFIG, CLOCK],
})
export class AppModule {}
