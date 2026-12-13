import { Global, Module } from "@nestjs/common";
import { APP_CONFIG, PROVIDER_CLIENT } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import { HttpProviderClient } from "./http-provider.client.js";
import { MockProviderClient } from "./mock-provider.client.js";

@Global()
@Module({
  providers: [
    {
      provide: PROVIDER_CLIENT,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) => (c.providerMode === "mock" ? new MockProviderClient(c.provider) : new HttpProviderClient(c.provider)),
    },
  ],
  exports: [PROVIDER_CLIENT],
})
export class ProviderModule {}
