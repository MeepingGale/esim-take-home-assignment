import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { dec } from "../../src/common/money.js";
import { upsertSettlementLines } from "../../src/orders/settlement.js";
import { ReportsService } from "../../src/reports/profit-report.service.js";
import { TEST_ADMIN_KEY } from "../support/app.js";
import { line, order } from "../support/factories.js";
import { issuanceHarness } from "../issuance/helpers.js";
import { deliveredOrder, refund, refundLine, refundsOf } from "../refunds/helpers.js";

describe("profit report", () => {
  const h = issuanceHarness();
  const fullReport = (from: string, to: string) => h.app.get(ReportsService).profitReport({ from: new Date(`${from}T00:00:00Z`), to: new Date(`${to}T00:00:00Z`) });
  const report = async (from: string, to: string) => (await fullReport(from, to)).rows;

  /** Delivers `o`, then fixes every unit's cost at 5.00 USD @ 4.00 (20.00 MYR). */
  async function deliver(o: ReturnType<typeof order>) {
    const d = await deliveredOrder(h, o);
    await h.db.esimUnit.updateMany({ where: { id: { in: d.units.map((u) => u.id) } }, data: { costUsd: "5.00", fxUsdMyr: "4.00" } });
    return d;
  }
  const destOf = async (code: string) => (await h.db.providerProduct.findUniqueOrThrow({ where: { productCode: code } })).destinationKey;

  it("R6.1 an order paid 2026-12-10T17:30Z lands on MYT day 2026-12-11", async () => {
    await deliver(order({ channel: "WEBSITE", items: [line(h.A, 1, "30.00")], paidAt: new Date("2026-12-10T17:30:00Z") }));
    await deliver(order({ channel: "WEBSITE", items: [line(h.A, 1, "30.00")], paidAt: new Date("2026-12-10T15:59:00Z") }));
    const rows = await report("2026-12-10", "2026-12-11");
    expect(rows.map((r) => [r.dayMyt, r.orders])).toEqual([
      ["2026-12-10", 1],
      ["2026-12-11", 1],
    ]);
    expect(await report("2026-12-11", "2026-12-11")).toHaveLength(1);
    expect(await report("2026-12-12", "2026-12-12")).toEqual([]);
  });

  it("R6.1 MYT day edges: 16:00:00.000Z starts the next MYT day; from/to are inclusive MYT dates", async () => {
    await deliver(order({ channel: "WEBSITE", items: [line(h.A, 1, "30.00")], paidAt: new Date("2026-12-11T15:59:59.999Z") }));
    await deliver(order({ channel: "WEBSITE", items: [line(h.A, 1, "30.00")], paidAt: new Date("2026-12-11T16:00:00.000Z") }));
    expect((await report("2026-12-11", "2026-12-11")).map((r) => [r.dayMyt, r.orders])).toEqual([["2026-12-11", 1]]);
    expect((await report("2026-12-10", "2026-12-10")).map((r) => [r.dayMyt, r.orders])).toEqual([]);
    expect((await report("2026-12-12", "2026-12-12")).map((r) => [r.dayMyt, r.orders])).toEqual([["2026-12-12", 1]]);
    expect((await report("2026-12-11", "2026-12-12")).map((r) => [r.dayMyt, r.orders])).toEqual([
      ["2026-12-11", 1],
      ["2026-12-12", 1],
    ]);
  });

  it("R6.1 a mixed-destination order counts under the destination of its first line, every time", async () => {
    const other = await h.db.variation.findFirstOrThrow({ where: { channel: "WEBSITE", product: { destinationKey: { not: await destOf(h.A) } } }, select: { productCode: true } });
    const paidAt = new Date("2026-12-12T03:00:00Z");
    // website line ids are "1", "2", … in the order of the request (POST /orders numbers them)
    for (let n = 0; n < 8; n++) {
      await h.orders.ingestOrder(order({ channel: "WEBSITE", paidAt, items: [{ ...line(h.A, 1), externalLineId: "1" }, { ...line(other.productCode, 1), externalLineId: "2" }] }));
    }
    expect((await report("2026-12-12", "2026-12-12")).map((r) => [r.destinationKey, r.orders])).toEqual([[await destOf(h.A), 8]]);
  });

  it("R6.1 aggregates revenue, cost, profit and refund rate per day × channel × destination", async () => {
    const other = await h.db.variation.findFirst({ where: { channel: "WEBSITE", productCode: { notIn: [h.A] }, product: { destinationKey: { not: await destOf(h.A) } } }, select: { productCode: true } });
    expect(other).not.toBeNull();
    const paidAt = new Date("2026-12-12T03:00:00Z");
    const l1 = line(h.A, 3, "31.44");
    const o1 = order({ channel: "WEBSITE", items: [l1], paidAt });
    await deliver(o1);
    await deliver(order({ channel: "WEBSITE", items: [line(h.A, 1, "10.00")], paidAt }));
    await deliver(order({ channel: "WEBSITE", items: [line(other!.productCode, 1, "50.00")], paidAt }));
    await deliver(order({ channel: "SHOPEE", items: [line(h.A, 1, "40.00")], paidAt }));
    await refundsOf(h).requestRefund(refund(o1, { lines: [refundLine(l1.externalLineId, 1, "31.44")] }));

    const rows = await report("2026-12-12", "2026-12-12");
    expect(rows).toHaveLength(3);
    const dest = await destOf(h.A);
    const web = rows.find((r) => r.channel === "WEBSITE" && r.destinationKey === dest)!;
    // order 1: revenue 94.32 − 31.44 = 62.88, cost 60.00; order 2: revenue 10.00, cost 20.00
    expect(web).toEqual({
      dayMyt: "2026-12-12",
      channel: "WEBSITE",
      destinationKey: dest,
      orders: 2,
      unitsOrdered: 4,
      unitsSold: 4,
      unitsFailed: 0,
      unitsRefunded: 1,
      refundRate: "0.2500",
      revenueMyr: "72.88",
      costMyr: "80.00",
      creditsMyr: "0.00",
      profitMyr: "-7.12",
      provisional: false,
    });
    const site2 = rows.find((r) => r.channel === "WEBSITE" && r.destinationKey !== dest)!;
    expect(site2).toMatchObject({ orders: 1, unitsSold: 1, unitsRefunded: 0, refundRate: "0.0000", revenueMyr: "50.00", costMyr: "20.00", profitMyr: "30.00" });
    expect(rows.find((r) => r.channel === "SHOPEE")).toMatchObject({ destinationKey: dest, orders: 1, revenueMyr: "40.00", costMyr: "20.00", profitMyr: "20.00" });
    // sorted by day, channel, destination
    const keys = rows.map((r) => `${r.dayMyt}|${r.channel}|${r.destinationKey}`);
    expect(keys).toEqual([...keys].sort());

    const res = await h.http.get("/admin/reports/profit?from=2026-12-12&to=2026-12-12").set("x-admin-key", TEST_ADMIN_KEY).expect(200);
    expect(res.body).toEqual({ rows, totals: (await fullReport("2026-12-12", "2026-12-12")).totals });
    await h.http.get("/admin/reports/profit?from=2026-12-12&to=2026-12-12").expect(401);
    await h.http.get("/admin/reports/profit?from=2026-12-13&to=2026-12-12").set("x-admin-key", TEST_ADMIN_KEY).expect(400);
    await h.http.get("/admin/reports/profit?from=2025-01-01&to=2026-12-12").set("x-admin-key", TEST_ADMIN_KEY).expect(400);
    await h.http.get("/admin/reports/profit?from=nope&to=2026-12-12").set("x-admin-key", TEST_ADMIN_KEY).expect(400);
    await h.http.get("/admin/reports/profit?from=2026-02-30&to=2026-12-12").set("x-admin-key", TEST_ADMIN_KEY).expect(400);
  });

  it("R6.1 totals are summed server-side in Decimal across rows (orders, units, refund rate, money, provisional)", async () => {
    const paidAt = new Date("2026-12-12T03:00:00Z");
    const l1 = line(h.A, 3, "10.10");
    const o1 = order({ channel: "WEBSITE", items: [l1], paidAt });
    await deliver(o1);
    await deliver(order({ channel: "SHOPEE", items: [line(h.A, 1, "0.20")], paidAt: new Date("2026-12-11T03:00:00Z") }));
    await refundsOf(h).requestRefund(refund(o1, { lines: [refundLine(l1.externalLineId, 1, "10.10")] }));
    const { rows, totals } = await fullReport("2026-12-11", "2026-12-12");
    expect(rows).toHaveLength(2);
    // website: revenue 30.30 - 10.10 = 20.20, cost 60.00; shopee (provisional): revenue 0.20, cost 20.00
    expect(totals).toEqual({ orders: 2, unitsOrdered: 4, unitsSold: 4, unitsFailed: 0, unitsRefunded: 1, refundRate: "0.2500", revenueMyr: "20.40", costMyr: "80.00", creditsMyr: "0.00", profitMyr: "-59.60", provisional: true });
    expect((await fullReport("2026-01-01", "2026-01-02")).totals).toEqual({
      orders: 0,
      unitsOrdered: 0,
      unitsSold: 0,
      unitsFailed: 0,
      unitsRefunded: 0,
      refundRate: "0.0000",
      revenueMyr: "0.00",
      costMyr: "0.00",
      creditsMyr: "0.00",
      profitMyr: "0.00",
      provisional: false,
    });
  });

  it("R6.1 a never-issued (FAILED) unit is not sold, its provider-failure refund is not a refund of a sold eSIM, and row profit = revenue − cost + credits", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 3, "30.00");
    const o = order({ channel: "WEBSITE", items: [l], paidAt: new Date("2026-12-12T03:00:00Z") });
    const { orderId, units } = await h.buy(o);
    await h.issue(units[0]!.id);
    await h.issue(units[1]!.id);
    await h.post(h.fake.issueWebhook(await h.currentKey(units[2]!.id), { code: "4001" }).body); // definitive: FAILED + PROVIDER_FAILURE refund
    await h.events.processPending();
    await h.db.esimUnit.updateMany({ where: { orderItem: { orderId } }, data: { costUsd: "5.00", fxUsdMyr: "4.00" } });
    expect((await h.unitsOf(orderId)).map((u) => u.status)).toEqual(["DELIVERED", "DELIVERED", "FAILED"]);
    expect(await h.db.refund.findFirstOrThrow({ where: { orderId } })).toMatchObject({ refundCase: "PROVIDER_FAILURE", status: "COMPLETED" });

    // one delivered eSIM refunded (the buyer's pick, as on the website), the provider credits 1.25 USD back (5.00 MYR at 4.00)
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { unitIds: [units[0]!.id] }));
    const ru = await h.db.refundUnit.findFirstOrThrow({ where: { refundId } });
    await refundsOf(h).recordProviderCredit(ru.id, "1.25", "ops");

    const { rows, totals } = await fullReport("2026-12-12", "2026-12-12");
    // revenue 90.00 − 30.00 (provider failure) − 30.00 (refund) = 30.00; cost 2 issued × 20.00 = 40.00; credits 5.00
    const expected = { orders: 1, unitsOrdered: 3, unitsSold: 2, unitsFailed: 1, unitsRefunded: 1, refundRate: "0.5000", revenueMyr: "30.00", costMyr: "40.00", creditsMyr: "5.00", profitMyr: "-5.00", provisional: false };
    expect(rows).toEqual([{ dayMyt: "2026-12-12", channel: "WEBSITE", destinationKey: await destOf(h.A), ...expected }]);
    expect(totals).toEqual(expected);
    expect(dec(rows[0]!.revenueMyr).minus(rows[0]!.costMyr).plus(rows[0]!.creditsMyr).toFixed(2)).toBe(rows[0]!.profitMyr);
  });

  it("R6.1 with sub-cent amounts (FX 4.37) each row's and the totals' profit is exactly its displayed revenue − cost + credits", async () => {
    const l = line(h.A, 1, "30.00");
    const o = order({ channel: "WEBSITE", items: [l], paidAt: new Date("2026-12-12T03:00:00Z") });
    const { units } = await deliveredOrder(h, o);
    await h.db.esimUnit.update({ where: { id: units[0]!.id }, data: { costUsd: "1.20", fxUsdMyr: "4.37" } }); // cost 5.244 MYR
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "10.00")] }));
    const ru = await h.db.refundUnit.findFirstOrThrow({ where: { refundId } });
    await refundsOf(h).recordProviderCredit(ru.id, "0.80", "ops"); // 3.496 MYR

    const { rows, totals } = await fullReport("2026-12-12", "2026-12-12");
    // revenue 30.00 − 10.00 = 20.00; cost 5.24; credits 3.50 → 18.26 (rounding 20 − 5.244 + 3.496 once would give 18.25)
    const expected = { revenueMyr: "20.00", costMyr: "5.24", creditsMyr: "3.50", profitMyr: "18.26" };
    expect(rows).toMatchObject([expected]);
    expect(totals).toMatchObject(expected);
    for (const r of [...rows, totals]) expect(dec(r.revenueMyr).minus(r.costMyr).plus(r.creditsMyr).toFixed(2)).toBe(r.profitMyr);
  });

  it("R6.1 a row is provisional if any order in it is provisional", async () => {
    const paidAt = new Date("2026-12-12T03:00:00Z");
    const o = order({ channel: "SHOPEE", items: [line(h.A, 1, "40.00")], paidAt });
    await deliver(o);
    await deliver(order({ channel: "SHOPEE", items: [line(h.A, 1, "40.00")], paidAt }));
    expect((await report("2026-12-12", "2026-12-12"))[0]).toMatchObject({ orders: 2, provisional: true });
    // settling one order is not enough; settling both makes the row final
    const settle = (ext: string, amt: string) =>
      upsertSettlementLines(h.db, [{ channel: "SHOPEE", externalOrderId: ext, source: "SHOPEE_ESCROW", externalRef: `E-${ext}`, feeName: "x", amountMyr: dec(amt), final: true, raw: {} }]);
    await settle(o.externalOrderId, "35.00");
    expect((await report("2026-12-12", "2026-12-12"))[0]).toMatchObject({ provisional: true, revenueMyr: "75.00" });
    const other = await h.db.order.findFirstOrThrow({ where: { channel: "SHOPEE", externalOrderId: { not: o.externalOrderId } } });
    await settle(other.externalOrderId, "36.00");
    expect((await report("2026-12-12", "2026-12-12"))[0]).toMatchObject({ provisional: false, revenueMyr: "71.00", costMyr: "40.00", profitMyr: "31.00" });
  });
});
