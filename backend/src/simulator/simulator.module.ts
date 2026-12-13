import { Module } from "@nestjs/common";
import { LazadaModule } from "../channels/lazada/lazada.module.js";
import { ShopeeModule } from "../channels/shopee/shopee.module.js";
import { APP_CONFIG } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import { DeliveryModule } from "../delivery/delivery.module.js";
import { MockMarketplaceModule } from "./mock-marketplace.module.js";
import { SELF_POST, type SelfPost } from "./self-post.js";
import { SimulatorController, SimulatorEnabledGuard } from "./simulator.controller.js";

@Module({
  imports: [MockMarketplaceModule, LazadaModule, ShopeeModule, DeliveryModule], // DeliveryModule: the buyer notifier (demo inbox)
  controllers: [SimulatorController],
  providers: [
    SimulatorEnabledGuard,
    {
      provide: SELF_POST,
      inject: [APP_CONFIG],
      useFactory:
        (config: AppConfig): SelfPost =>
        async (path, rawBody, headers) => {
          const res = await fetch(`http://127.0.0.1:${config.port}${path}`, { method: "POST", headers, body: rawBody });
          return { status: res.status };
        },
    },
  ],
})
export class SimulatorModule {}
