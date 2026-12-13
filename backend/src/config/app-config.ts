import { Prisma } from "../generated/prisma/client.js";
import { z } from "zod";

export type AppConfig = {
  port: number;
  databaseUrl: string;
  adminApiKey: string;
  websiteApiKey: string;
  mockCheckoutEnabled: boolean;
  publicBaseUrl: string;
  providerMode: "http" | "mock";
  marketplaceMode: "http" | "mock";
  simulatorEnabled: boolean;
  workerEnabled: boolean;
  backgroundKicks: boolean;
  provider: { baseUrl: string; accountId: string; secret: string; webhookSecret: string; webhookTarget: string; mockDelayMs: number };
  shopee: { partnerId: string; partnerKey: string; shopId: string; pushUrl: string; accessToken: string; baseUrl: string };
  lazada: { appKey: string; appSecret: string; accessToken: string; baseUrl: string };
  websiteGatewayFeePct: Prisma.Decimal;
  maxPurchaseAttempts: 3;
  submittingStaleAfterMs: 300_000;
  /** A unit still waiting for its eSIM this long after its last send is looked up at the provider (lost webhook). */
  reconcileAfterMs: number;
  /** How often the worker re-reads the provider's product list (new products, cost changes, products gone off sale). */
  catalogueSyncIntervalMs: number;
  /** Markup and FX the seed writes when no PricingConfig row exists yet; at runtime they are changed in the admin console. */
  defaultPricing: PricingDefaults;
};

export type PricingDefaults = { markup: Prisma.Decimal; fxUsdMyr: Prisma.Decimal };

const bool = (def: boolean) =>
  z.preprocess((v) => (v === undefined || v === "" ? def : String(v).toLowerCase() === "true"), z.boolean());
/** API keys have no default: a missing or short one must stop startup. */
const MIN_SECRET = 16;
const secret = z.string().min(MIN_SECRET);
const str = (def: string) => z.string().default(def);
/** An unset or empty variable takes the default. */
const orDefault = <T extends z.ZodType>(t: T) => z.preprocess((v) => (v === "" ? undefined : v), t);
const ms = (def: number) => orDefault(z.coerce.number().int().min(1000).default(def));
/** A positive decimal string with at most `dp` decimal places and at most `intDigits` integer digits (it must fit its column). */
const positiveDecimal = (def: string, dp: number, intDigits: number) =>
  orDefault(
    z
      .string()
      .default(def)
      .refine((v) => new RegExp(`^\\d{1,${intDigits}}(\\.\\d{1,${dp}})?$`).test(v) && Number(v) > 0, `must be a positive decimal with at most ${dp} decimal places`),
  );

/** DEFAULT_MARKUP (PricingConfig.markup is Decimal(8,4)) and DEFAULT_FX_USD_MYR (Decimal(18,8)). */
const pricingSchema = z.object({
  DEFAULT_MARKUP: positiveDecimal("1.5", 4, 4),
  DEFAULT_FX_USD_MYR: positiveDecimal("4.00", 8, 10),
});

/** The seed's pricing defaults from the environment; decorator-free, so the tsx seed can use it without the API's required keys. */
export function pricingDefaults(env: NodeJS.ProcessEnv): PricingDefaults {
  const e = pricingSchema.parse(env);
  return { markup: new Prisma.Decimal(e.DEFAULT_MARKUP), fxUsdMyr: new Prisma.Decimal(e.DEFAULT_FX_USD_MYR) };
}

const schema = z.object({
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().min(1),
  ADMIN_API_KEY: secret,
  WEBSITE_API_KEY: secret,
  MOCK_CHECKOUT_ENABLED: bool(false),
  PUBLIC_BASE_URL: str("http://localhost:8080"),
  PROVIDER_MODE: z.enum(["http", "mock"]).default("mock"),
  MARKETPLACE_MODE: z.enum(["http", "mock"]).default("mock"),
  SIMULATOR_ENABLED: bool(false),
  WORKER_ENABLED: bool(true),
  BACKGROUND_KICKS: bool(true),
  PROVIDER_BASE_URL: str("https://api.esimprovider.example"),
  PROVIDER_ACCOUNT_ID: str("demo-account"),
  PROVIDER_SECRET: z.string().optional(), // no default: required, see below
  PROVIDER_WEBHOOK_SECRET: z.string().optional(),
  PROVIDER_WEBHOOK_TARGET: str("http://localhost:3000/webhooks/provider"),
  MOCK_PROVIDER_DELAY_MS: z.coerce.number().int().min(0).default(2000),
  SHOPEE_PARTNER_ID: str("1000001"),
  SHOPEE_PARTNER_KEY: str(""), // no secret default: demo value lives in .env.example; empty rejects every push
  SHOPEE_SHOP_ID: str("2000001"),
  SHOPEE_PUSH_URL: str("http://localhost:3000/webhooks/shopee"),
  SHOPEE_ACCESS_TOKEN: str(""),
  SHOPEE_BASE_URL: str("https://partner.shopeemobile.com"),
  LAZADA_APP_KEY: str(""), // no secret defaults: demo values live in .env.example; an empty secret rejects every push
  LAZADA_APP_SECRET: str(""),
  LAZADA_ACCESS_TOKEN: str(""),
  LAZADA_BASE_URL: str("https://api.lazada.com.my/rest"),
  WEBSITE_GATEWAY_FEE_PCT: str("0"),
  RECONCILE_AFTER_MS: ms(1_800_000),
  CATALOGUE_SYNC_INTERVAL_MS: ms(21_600_000),
  ...pricingSchema.shape,
}).superRefine((e, ctx) => {
  // the real provider needs its secret (the provider API's example is 16 chars); the in-process mock signs its webhooks with any
  // non-empty value, e.g. the demo value in .env.example
  const min = e.PROVIDER_MODE === "http" ? MIN_SECRET : 1;
  if ((e.PROVIDER_SECRET ?? "").length < min) {
    ctx.addIssue({ code: "custom", path: ["PROVIDER_SECRET"], message: `PROVIDER_SECRET is required${min > 1 ? ` (at least ${min} characters with PROVIDER_MODE=http)` : ""}` });
  }
});

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const e = schema.parse(env);
  return {
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    adminApiKey: e.ADMIN_API_KEY,
    websiteApiKey: e.WEBSITE_API_KEY,
    mockCheckoutEnabled: e.MOCK_CHECKOUT_ENABLED,
    publicBaseUrl: e.PUBLIC_BASE_URL,
    providerMode: e.PROVIDER_MODE,
    marketplaceMode: e.MARKETPLACE_MODE,
    simulatorEnabled: e.SIMULATOR_ENABLED,
    workerEnabled: e.WORKER_ENABLED,
    backgroundKicks: e.BACKGROUND_KICKS,
    provider: {
      baseUrl: e.PROVIDER_BASE_URL,
      accountId: e.PROVIDER_ACCOUNT_ID,
      secret: e.PROVIDER_SECRET!,
      webhookSecret: e.PROVIDER_WEBHOOK_SECRET || e.PROVIDER_SECRET!,
      webhookTarget: e.PROVIDER_WEBHOOK_TARGET,
      mockDelayMs: e.MOCK_PROVIDER_DELAY_MS,
    },
    shopee: { partnerId: e.SHOPEE_PARTNER_ID, partnerKey: e.SHOPEE_PARTNER_KEY, shopId: e.SHOPEE_SHOP_ID, pushUrl: e.SHOPEE_PUSH_URL, accessToken: e.SHOPEE_ACCESS_TOKEN, baseUrl: e.SHOPEE_BASE_URL },
    lazada: { appKey: e.LAZADA_APP_KEY, appSecret: e.LAZADA_APP_SECRET, accessToken: e.LAZADA_ACCESS_TOKEN, baseUrl: e.LAZADA_BASE_URL },
    websiteGatewayFeePct: new Prisma.Decimal(e.WEBSITE_GATEWAY_FEE_PCT),
    maxPurchaseAttempts: 3,
    submittingStaleAfterMs: 300_000,
    reconcileAfterMs: e.RECONCILE_AFTER_MS,
    catalogueSyncIntervalMs: e.CATALOGUE_SYNC_INTERVAL_MS,
    defaultPricing: { markup: new Prisma.Decimal(e.DEFAULT_MARKUP), fxUsdMyr: new Prisma.Decimal(e.DEFAULT_FX_USD_MYR) },
  };
}
