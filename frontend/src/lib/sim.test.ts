import { describe, expect, it } from "vitest";
import { simSummary } from "./sim";

describe("R3.3 simulator results", () => {
  it("R3.3 says which webhook a replay re-sent, by order number or key tail", () => {
    expect(simSummary("provider/replay-last-webhook", { status: 200, eventType: 1, idempotencyKeyTail: "8d94d02c", orderNo: "PVMOCK17" })).toBe(
      "Replayed eventType 1 (PVMOCK17, key …8d94d02c): HTTP 200; same dedupe key, so nothing is processed again",
    );
    expect(simSummary("provider/replay-last-webhook", { status: 200, eventType: 5, idempotencyKeyTail: null, orderNo: "PVMOCK17" })).toBe(
      "Replayed eventType 5 (PVMOCK17): HTTP 200; same dedupe key, so nothing is processed again",
    );
  });
  it("R3.3 summarises a Shopee order, with or without its push", () => {
    expect(simSummary("shopee/order", { orderSn: "SIM1", pushed: true })).toBe("Shopee order SIM1 created and pushed");
    expect(simSummary("shopee/order", { orderSn: "SIM1", pushed: false })).toBe("Shopee order SIM1 created, not pushed (only the poll finds it)");
  });
  it("R3.3 falls back to the raw JSON for a result it does not know", () => {
    expect(simSummary("something/new", { a: 1 })).toBe('{"a":1}');
  });
});

describe("R1.3 catalogue sync result", () => {
  it("R1.3 names the listings a cost change left unchanged by their titles", () => {
    expect(simSummary("/admin/catalogue/sync", { fetched: 570, created: 0, updated: 1, offSale: 0, repriced: 2, violations: ["id-1"], violationTitles: ["HK Daily 1GB, 1–5 Days"] })).toBe(
      "Synced 570 products: 0 new, 1 changed, 0 off sale, 2 variation(s) repriced; left unchanged (would break 7×): HK Daily 1GB, 1–5 Days",
    );
  });
});

describe("P7 balance holds", () => {
  it("P7 tells how many held eSIMs were released", () => {
    expect(simSummary("/admin/units/release-holds", { released: 2 })).toBe("2 balance hold(s) released: bought at the worker's next tick");
  });
});
