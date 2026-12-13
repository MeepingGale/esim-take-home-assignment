import { Logger } from "@nestjs/common";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogueService } from "../../src/catalogue/catalogue.service.js";
import { LazadaEventsService } from "../../src/channels/lazada/lazada-events.service.js";
import { LazadaPollService } from "../../src/channels/lazada/lazada-poll.service.js";
import { ShopeeEventsService } from "../../src/channels/shopee/shopee-events.service.js";
import { ShopeePollService } from "../../src/channels/shopee/shopee-poll.service.js";
import { DeliveryService } from "../../src/delivery/delivery.service.js";
import { ProviderEventsService } from "../../src/issuance/provider-events.service.js";
import { ReconcileService } from "../../src/issuance/reconcile.service.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import { PricePushService } from "../../src/pricing/price-push.service.js";
import { RefundsService } from "../../src/refunds/refunds.service.js";
import { WorkerService } from "../../src/worker/worker.service.js";
import { createTestApp, type TestApp } from "../support/app.js";

let t: TestApp;
let now = new Date("2026-12-12T00:00:00Z");

beforeEach(async () => {
  await t?.close();
  t = await createTestApp({ clock: () => now }); // fresh worker state (last poll times) per test
});
afterAll(() => t?.close());
afterEach(() => vi.restoreAllMocks());

/** Every sweep the worker owns, as [service, method]. */
const sweeps = (): [object, string][] => [
  [t.app.get(PurchaseService), "runPurchaseSweep"],
  [t.app.get(ProviderEventsService), "processPending"],
  [t.app.get(ReconcileService), "reconcileStaleUnits"],
  [t.app.get(DeliveryService), "deliverPending"],
  [t.app.get(DeliveryService), "completePending"],
  [t.app.get(RefundsService), "terminatePending"],
  [t.app.get(RefundsService), "recordMissingProviderFailures"],
  [t.app.get(PricePushService), "pushPendingPrices"],
  [t.app.get(ShopeeEventsService), "processPending"],
  [t.app.get(ShopeePollService), "poll"],
  [t.app.get(LazadaEventsService), "processPending"],
  [t.app.get(LazadaPollService), "poll"],
  [t.app.get(LazadaPollService), "syncFinance"],
  [t.app.get(CatalogueService), "syncFromProvider"],
];
const spyAll = () =>
  sweeps().map(([svc, m]) => {
    const spy = vi.spyOn(svc as Record<string, never>, m) as unknown as ReturnType<typeof vi.fn>;
    return spy.mockResolvedValue(m === "poll" || m === "syncFinance" || m === "syncFromProvider" ? {} : 0);
  });

describe("worker", () => {
  it("H3 tick runs every sweep and one failing sweep does not stop the others", async () => {
    const worker = t.app.get(WorkerService);
    const spies = spyAll();
    now = new Date("2026-12-12T00:00:00Z");
    await worker.tick();
    spies.forEach((s) => expect(s).toHaveBeenCalledTimes(1));

    // a throwing sweep: logged, and every other sweep still runs
    const error = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    now = new Date("2026-12-12T06:00:00Z"); // polls and the 6-hourly catalogue sync are due again
    spies[0]!.mockRejectedValueOnce(new Error("purchase sweep exploded"));
    spies[5]!.mockRejectedValueOnce(new Error("terminate exploded"));
    spies[9]!.mockRejectedValueOnce(new Error("shopee poll exploded"));
    await worker.tick();
    spies.forEach((s) => expect(s).toHaveBeenCalledTimes(2));
    expect(error).toHaveBeenCalledTimes(3);
  });

  it("H3 polls run at most once a minute (finance every 10 minutes, catalogue every 6 hours) with a lookback window", async () => {
    const worker = t.app.get(WorkerService);
    const spies = spyAll();
    const [, , , , , , , , , shopeePoll, , lazadaPoll, finance, catalogue] = spies;
    now = new Date("2026-12-12T00:00:00Z");
    await worker.tick();
    now = new Date("2026-12-12T00:00:30Z");
    await worker.tick();
    expect(shopeePoll).toHaveBeenCalledTimes(1);
    expect(lazadaPoll).toHaveBeenCalledTimes(1);
    expect(spies[0]).toHaveBeenCalledTimes(2); // the cheap sweeps run every tick

    now = new Date("2026-12-12T00:01:00Z");
    await worker.tick();
    expect(shopeePoll).toHaveBeenCalledTimes(2);
    expect(lazadaPoll).toHaveBeenCalledTimes(2);
    expect(finance).toHaveBeenCalledTimes(1);
    const [from, to] = shopeePoll!.mock.calls[1] as [Date, Date];
    expect(to).toEqual(now);
    expect(now.getTime() - from.getTime()).toBe(15 * 60_000);
    expect((lazadaPoll!.mock.calls[1] as [Date])[0].getTime()).toBe(now.getTime() - 15 * 60_000);

    now = new Date("2026-12-12T00:10:00Z");
    await worker.tick();
    expect(finance).toHaveBeenCalledTimes(2);
    const [fFrom, fTo] = finance!.mock.calls[1] as [Date, Date];
    expect(fTo).toEqual(now);
    expect(now.getTime() - fFrom.getTime()).toBe(24 * 3_600_000);

    // the catalogue re-sync is throttled to CATALOGUE_SYNC_INTERVAL_MS (6 h by default)
    expect(catalogue).toHaveBeenCalledTimes(1);
    now = new Date("2026-12-12T05:59:59Z");
    await worker.tick();
    expect(catalogue).toHaveBeenCalledTimes(1);
    now = new Date("2026-12-12T06:00:00Z");
    await worker.tick();
    expect(catalogue).toHaveBeenCalledTimes(2);
  });
});
