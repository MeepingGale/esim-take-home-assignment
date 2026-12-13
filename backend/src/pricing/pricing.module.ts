import { Module } from "@nestjs/common";
import { CHANNEL_GATEWAYS } from "../common/tokens.js";
import { PricePushService } from "./price-push.service.js";
import { PricingController } from "./pricing.controller.js";
import { PricingService } from "./pricing.service.js";

@Module({
  controllers: [PricingController],
  // Default binding so the app boots before the channel modules exist; each registers its gateway into this per-app registry.
  providers: [PricingService, PricePushService, { provide: CHANNEL_GATEWAYS, useFactory: () => ({}) }],
  exports: [PricingService, PricePushService, CHANNEL_GATEWAYS],
})
export class PricingModule {}
