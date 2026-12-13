import { Inject, Module } from "@nestjs/common";
import { APP_CONFIG, CHANNEL_GATEWAYS, SHOPEE_API } from "../../common/tokens.js";
import type { AppConfig } from "../../config/app-config.js";
import { DeliveryModule } from "../../delivery/delivery.module.js";
import { OrdersModule } from "../../orders/orders.module.js";
import { PricingModule } from "../../pricing/pricing.module.js";
import { RefundsModule } from "../../refunds/refunds.module.js";
import type { ChannelGateway } from "../gateway.js";
import { MockMarketplaceModule } from "../../simulator/mock-marketplace.module.js";
import { MockMarketplaceStore } from "../../simulator/mock-marketplace.store.js";
import { MockShopeeApi } from "../../simulator/mock-shopee.api.js";
import { HttpShopeeApi } from "./http-shopee.api.js";
import { ShopeeEventsService } from "./shopee-events.service.js";
import { ShopeePollService } from "./shopee-poll.service.js";
import { ShopeePushController } from "./shopee-push.controller.js";
import { ShopeeGateway } from "./shopee.gateway.js";

@Module({
  imports: [OrdersModule, RefundsModule, DeliveryModule, PricingModule, MockMarketplaceModule], // PricingModule owns the CHANNEL_GATEWAYS binding
  controllers: [ShopeePushController],
  providers: [
    {
      provide: SHOPEE_API,
      useFactory: (config: AppConfig, store: MockMarketplaceStore) => (config.marketplaceMode === "mock" ? new MockShopeeApi(store) : new HttpShopeeApi(config.shopee)),
      inject: [APP_CONFIG, MockMarketplaceStore],
    },
    ShopeeGateway,
    ShopeeEventsService,
    ShopeePollService,
  ],
  exports: [ShopeeEventsService, ShopeePollService, ShopeeGateway],
})
export class ShopeeModule {
  /** Registers the gateway in the shared registry; a gateway already bound for SHOPEE (a test double) wins. */
  constructor(@Inject(CHANNEL_GATEWAYS) gateways: Partial<Record<"SHOPEE" | "LAZADA" | "WEBSITE", ChannelGateway>>, gateway: ShopeeGateway) {
    gateways.SHOPEE ??= gateway;
  }
}
