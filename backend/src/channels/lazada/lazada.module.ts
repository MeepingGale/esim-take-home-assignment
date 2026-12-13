import { Inject, Module } from "@nestjs/common";
import { APP_CONFIG, CHANNEL_GATEWAYS, LAZADA_API } from "../../common/tokens.js";
import type { AppConfig } from "../../config/app-config.js";
import { DeliveryModule } from "../../delivery/delivery.module.js";
import { OrdersModule } from "../../orders/orders.module.js";
import { PricingModule } from "../../pricing/pricing.module.js";
import { RefundsModule } from "../../refunds/refunds.module.js";
import type { ChannelGateway } from "../gateway.js";
import { MockMarketplaceModule } from "../../simulator/mock-marketplace.module.js";
import { MockMarketplaceStore } from "../../simulator/mock-marketplace.store.js";
import { MockLazadaApi } from "../../simulator/mock-lazada.api.js";
import { HttpLazadaApi } from "./http-lazada.api.js";
import { LazadaEventsService } from "./lazada-events.service.js";
import { LazadaPollService } from "./lazada-poll.service.js";
import { LazadaPushController } from "./lazada-push.controller.js";
import { LazadaGateway } from "./lazada.gateway.js";

@Module({
  imports: [OrdersModule, RefundsModule, DeliveryModule, PricingModule, MockMarketplaceModule], // PricingModule owns the CHANNEL_GATEWAYS binding
  controllers: [LazadaPushController],
  providers: [
    {
      provide: LAZADA_API,
      useFactory: (config: AppConfig, store: MockMarketplaceStore) => (config.marketplaceMode === "mock" ? new MockLazadaApi(store) : new HttpLazadaApi(config.lazada)),
      inject: [APP_CONFIG, MockMarketplaceStore],
    },
    LazadaGateway,
    LazadaEventsService,
    LazadaPollService,
  ],
  exports: [LazadaEventsService, LazadaPollService, LazadaGateway],
})
export class LazadaModule {
  /** Registers the gateway in the shared registry; a gateway already bound for LAZADA (a test double) wins. */
  constructor(@Inject(CHANNEL_GATEWAYS) gateways: Partial<Record<"SHOPEE" | "LAZADA" | "WEBSITE", ChannelGateway>>, gateway: LazadaGateway) {
    gateways.LAZADA ??= gateway;
  }
}
