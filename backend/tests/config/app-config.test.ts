import { describe, expect, it } from "vitest";
import { loadConfig, pricingDefaults } from "../../src/config/app-config.js";

const ok = { DATABASE_URL: "postgresql://x", ADMIN_API_KEY: "a".repeat(16), WEBSITE_API_KEY: "b".repeat(16), PROVIDER_SECRET: "demo-secret" };

describe("config", () => {
  it("R3.1 config refuses to start without the website and admin keys", () => {
    expect(loadConfig(ok).mockCheckoutEnabled).toBe(false);
    for (const name of ["ADMIN_API_KEY", "WEBSITE_API_KEY"]) {
      for (const bad of [undefined, "", "short"]) {
        expect(() => loadConfig({ ...ok, [name]: bad })).toThrow(name);
      }
    }
  });

  it("P2 the provider secret has no default: required, at least 16 characters against the real provider", () => {
    expect(loadConfig(ok).provider).toMatchObject({ secret: "demo-secret", webhookSecret: "demo-secret" }); // mock mode: the demo value works
    for (const mode of ["mock", "http"]) {
      for (const bad of [undefined, ""]) expect(() => loadConfig({ ...ok, PROVIDER_MODE: mode, PROVIDER_SECRET: bad })).toThrow("PROVIDER_SECRET");
    }
    expect(() => loadConfig({ ...ok, PROVIDER_MODE: "http" })).toThrow("PROVIDER_SECRET"); // "demo-secret" is too short for the real API
    const real = loadConfig({ ...ok, PROVIDER_MODE: "http", PROVIDER_SECRET: "jzXUuQVIlFwf3peM", PROVIDER_WEBHOOK_SECRET: "w".repeat(16) });
    expect(real.provider).toMatchObject({ secret: "jzXUuQVIlFwf3peM", webhookSecret: "w".repeat(16) });
  });

  it("R3.4 RECONCILE_AFTER_MS and CATALOGUE_SYNC_INTERVAL_MS default to 30 min and 6 h and must be whole milliseconds of at least 1 s", () => {
    expect(loadConfig(ok)).toMatchObject({ reconcileAfterMs: 1_800_000, catalogueSyncIntervalMs: 21_600_000 });
    expect(loadConfig({ ...ok, RECONCILE_AFTER_MS: "20000", CATALOGUE_SYNC_INTERVAL_MS: "60000" })).toMatchObject({ reconcileAfterMs: 20_000, catalogueSyncIntervalMs: 60_000 });
    for (const name of ["RECONCILE_AFTER_MS", "CATALOGUE_SYNC_INTERVAL_MS"]) {
      for (const bad of ["abc", "-1", "0", "999", "1.5"]) expect(() => loadConfig({ ...ok, [name]: bad })).toThrow(name);
    }
  });

  it("R2.1 DEFAULT_MARKUP and DEFAULT_FX_USD_MYR default to 1.5 and 4.00 and must be positive decimals that fit the pricing config", () => {
    const str = (d: { markup: { toFixed(n: number): string }; fxUsdMyr: { toFixed(n: number): string } }) => [d.markup.toFixed(4), d.fxUsdMyr.toFixed(8)];
    expect(str(pricingDefaults({}))).toEqual(["1.5000", "4.00000000"]);
    expect(str(loadConfig(ok).defaultPricing)).toEqual(["1.5000", "4.00000000"]);
    expect(str(pricingDefaults({ DEFAULT_MARKUP: "1.75", DEFAULT_FX_USD_MYR: "4.37125" }))).toEqual(["1.7500", "4.37125000"]);
    for (const bad of ["abc", "-1", "0", "0.0000", "1.23456", "10000"]) expect(() => pricingDefaults({ DEFAULT_MARKUP: bad })).toThrow("DEFAULT_MARKUP");
    for (const bad of ["abc", "-4", "0", "4.123456789"]) expect(() => pricingDefaults({ DEFAULT_FX_USD_MYR: bad })).toThrow("DEFAULT_FX_USD_MYR");
    expect(() => loadConfig({ ...ok, DEFAULT_MARKUP: "0" })).toThrow("DEFAULT_MARKUP");
  });
});
