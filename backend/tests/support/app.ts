import "reflect-metadata";
import { Test } from "@nestjs/testing";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { FakeLazadaApi } from "./fake-lazada-api.js";
import { FakeShopeeApi } from "./fake-shopee-api.js";
import type { ChannelGateway } from "../../src/channels/gateway.js";
import type { Channel } from "../../src/generated/prisma/enums.js";
import type { LazadaApi } from "../../src/channels/lazada/api.js";
import type { ShopeeApi } from "../../src/channels/shopee/api.js";
import type { ProviderClient } from "../../src/provider/client.js";
import { FAKE_PROVIDER_SECRET } from "./fake-provider.js";
import { AppModule } from "../../src/app.module.js";
import { APP_CONFIG, BUYER_NOTIFIER, CHANNEL_GATEWAYS, CLOCK, LAZADA_API, PROVIDER_CLIENT, SHOPEE_API } from "../../src/common/tokens.js";
import { loadConfig } from "../../src/config/app-config.js";
import { SELF_POST } from "../../src/simulator/self-post.js";
import type { BuyerNotifier } from "../../src/delivery/notifier.js";
import { PrismaService } from "../../src/prisma/prisma.service.js";

export const TEST_WEBSITE_KEY = "test-website-key-0123";
export const TEST_ADMIN_KEY = "test-admin-key-01234";
export const TEST_LAZADA_KEY = "test-lazada-app-key";
export const TEST_LAZADA_SECRET = "test-lazada-app-secret";

export type TestOverrides = {
  provider?: ProviderClient;
  /** Defaults to an empty FakeShopeeApi: tests never reach the real Shopee host. */
  shopeeApi?: ShopeeApi;
  /** Defaults to an empty FakeLazadaApi: tests never reach the real Lazada host. */
  lazadaApi?: LazadaApi;
  gateways?: Partial<Record<Channel, ChannelGateway>>;
  notifier?: BuyerNotifier;
  clock?: () => Date;
  /** Off by default so tests drive sweeps explicitly and no work outlives a test. */
  backgroundKicks?: boolean;
  /** On by default; pass false to prove /shop/checkout is closed. */
  mockCheckout?: boolean;
  /** Simulator routes on with the in-memory mock marketplaces (the Fake*Api defaults are not installed); pushes go through the app's own HTTP server. */
  simulator?: boolean;
};

export type TestApp = {
  app: INestApplication;
  http: ReturnType<typeof request.agent>;
  db: PrismaService;
  close(): Promise<void>;
};

export async function createTestApp(overrides: TestOverrides = {}): Promise<TestApp> {
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL_TEST ?? process.env.DATABASE_URL,
    PROVIDER_SECRET: "test-provider-secret",
    PROVIDER_WEBHOOK_SECRET: FAKE_PROVIDER_SECRET,
    WORKER_ENABLED: "false",
    SHOPEE_PARTNER_KEY: "test-shopee-partner-key",
    LAZADA_APP_KEY: TEST_LAZADA_KEY,
    LAZADA_APP_SECRET: TEST_LAZADA_SECRET,
    ADMIN_API_KEY: TEST_ADMIN_KEY,
    WEBSITE_API_KEY: TEST_WEBSITE_KEY,
    MOCK_CHECKOUT_ENABLED: overrides.mockCheckout === false ? "false" : "true",
    BACKGROUND_KICKS: overrides.backgroundKicks ? "true" : "false",
    SIMULATOR_ENABLED: overrides.simulator ? "true" : "false",
    MARKETPLACE_MODE: overrides.simulator ? "mock" : "http",
  });
  let builder = Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config);
  if (!overrides.simulator) {
    builder = builder.overrideProvider(SHOPEE_API).useValue(overrides.shopeeApi ?? new FakeShopeeApi());
    builder = builder.overrideProvider(LAZADA_API).useValue(overrides.lazadaApi ?? new FakeLazadaApi());
  }
  if (overrides.provider) builder = builder.overrideProvider(PROVIDER_CLIENT).useValue(overrides.provider);
  if (overrides.gateways) builder = builder.overrideProvider(CHANNEL_GATEWAYS).useValue(overrides.gateways);
  if (overrides.notifier) builder = builder.overrideProvider(BUYER_NOTIFIER).useValue(overrides.notifier);
  if (overrides.clock) builder = builder.overrideProvider(CLOCK).useValue(overrides.clock);
  let app: INestApplication | undefined;
  if (overrides.simulator) {
    const selfPost = async (path: string, rawBody: string, headers: Record<string, string>) => {
      const res = await request(app!.getHttpServer()).post(path).set(headers).send(rawBody);
      return { status: res.status };
    };
    builder = builder.overrideProvider(SELF_POST).useValue(selfPost);
  }
  const moduleRef = await builder.compile();
  app = moduleRef.createNestApplication({ rawBody: true });
  await app.init();
  return {
    app,
    http: request.agent(app.getHttpServer()),
    db: app.get(PrismaService),
    close: () => app!.close(),
  };
}
