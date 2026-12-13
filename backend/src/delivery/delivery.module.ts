import { Module } from "@nestjs/common";
import { APP_CONFIG, BUYER_NOTIFIER, CLOCK } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import { PricingModule } from "../pricing/pricing.module.js";
import { DeliveryService } from "./delivery.service.js";
import { ConsoleNotifier, DemoInboxNotifier, type BuyerNotifier } from "./notifier.js";

@Module({
  imports: [PricingModule], // owns the CHANNEL_GATEWAYS binding
  providers: [
    DeliveryService,
    {
      provide: BUYER_NOTIFIER,
      inject: [APP_CONFIG, CLOCK],
      // the demo inbox (it keeps the order links) exists only with the simulator; production logs only
      useFactory: (config: AppConfig, clock: () => Date): BuyerNotifier => (config.simulatorEnabled ? new DemoInboxNotifier(clock) : new ConsoleNotifier()),
    },
  ],
  exports: [DeliveryService, BUYER_NOTIFIER],
})
export class DeliveryModule {}
