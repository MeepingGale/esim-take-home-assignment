import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { round2 } from "../../src/common/money.js";
import { RefundsService } from "../../src/refunds/refunds.service.js";
import { line, order } from "../support/factories.js";
import { issuanceHarness } from "../issuance/helpers.js";
import { admin, deliveredOrder, providerInfo, refund, refundLine, refundsOf, refundsOfOrder, setOrderStatus } from "./helpers.js";

type UnitView = { id: string; unitId: string; buyerAmountMyr: string; providerCreditUsd: string | null };

describe("refund amounts and provider credits", () => {
  const h = issuanceHarness();

  it("R4.2 buyer amount and provider credit are stored separately per unit", async () => {
    const l = line(h.A, 3, "20.00");
    const o = order({ channel: "SHOPEE", items: [l] });
    const { units } = await deliveredOrder(h, o);
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 3, "50.00")] }));

    const amounts = async () => {
      const rus = await h.db.refundUnit.findMany({ where: { refundId } });
      const byUnit = new Map(rus.map((r) => [r.unitId, r]));
      return units.map((u) => byUnit.get(u.id)!);
    };
    const before = await amounts();
    // 50.00 split over 3 units: 16.66 each, the last takes the remainder
    expect(before.map((r) => r.buyerAmountMyr.toFixed(2))).toEqual(["16.66", "16.66", "16.68"]);
    expect(before.map((r) => r.providerCreditUsd)).toEqual([null, null, null]);

    const cost = units[0]!.costUsd;
    const credits = ["0", round2(cost.div(4)).toFixed(2), cost.toFixed(2)];
    for (const [i, ru] of before.entries()) await refundsOf(h).recordProviderCredit(ru.id, credits[i]!, "ops");

    const after = await amounts();
    expect(after.map((r) => [r.buyerAmountMyr.toFixed(2), r.providerCreditUsd!.toFixed(2)])).toEqual([
      ["16.66", "0.00"],
      ["16.66", credits[1]],
      ["16.68", cost.toFixed(2)],
    ]);
    expect((await h.db.refund.findUniqueOrThrow({ where: { id: refundId } })).buyerRefundMyr.toFixed(2)).toBe("50.00");

    const view = (await admin(h).get("/admin/refunds")).body.find((r: { id: string }) => r.id === refundId) as { buyerRefundMyr: string; units: UnitView[] };
    expect(view.buyerRefundMyr).toBe("50.00");
    const byUnit = new Map(view.units.map((u) => [u.unitId, [u.buyerAmountMyr, u.providerCreditUsd]]));
    expect(units.map((u) => byUnit.get(u.id))).toEqual([
      ["16.66", "0.00"],
      ["16.66", credits[1]],
      ["16.68", cost.toFixed(2)],
    ]);
  });

  it("R4.2 provider credit null and 0 are distinct; credit above cost is rejected", async () => {
    const l = line(h.A, 2);
    const o = order({ channel: "LAZADA", items: [l] });
    const { units } = await deliveredOrder(h, o);
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 2, "50.00")] }));
    const [ru1, ru2] = await h.db.refundUnit.findMany({ where: { refundId }, orderBy: { id: "asc" } });
    const cost = units[0]!.costUsd;
    const credit = (id: string, amountUsd: string) => admin(h).put(`/admin/refund-units/${id}/provider-credit`, { amountUsd });
    const creditsInView = async () => {
      const res = await admin(h).get("/admin/refunds?status=COMPLETED");
      expect(res.status).toBe(200);
      return Object.fromEntries((res.body[0].units as UnitView[]).map((u) => [u.id, u.providerCreditUsd]));
    };

    expect(await creditsInView()).toEqual({ [ru1!.id]: null, [ru2!.id]: null });
    expect((await h.http.put(`/admin/refund-units/${ru1!.id}/provider-credit`).send({ amountUsd: "0" })).status).toBe(401);
    const zero = await credit(ru1!.id, "0");
    expect(zero.status).toBe(200);
    expect(zero.body).toMatchObject({ id: ru1!.id, providerCreditUsd: "0.00", providerCreditBy: "admin" });
    expect(await creditsInView()).toEqual({ [ru1!.id]: "0.00", [ru2!.id]: null });

    for (const amountUsd of [cost.plus("0.01").toFixed(2), "-0.01"]) {
      const res = await credit(ru2!.id, amountUsd);
      expect([res.status, res.body.error]).toEqual([422, "CREDIT_OUT_OF_RANGE"]);
    }
    for (const amountUsd of ["abc", "0.001"]) {
      const res = await credit(ru2!.id, amountUsd);
      expect([res.status, res.body.error]).toEqual([422, "INVALID_AMOUNT"]);
    }
    await expect(refundsOf(h).recordProviderCredit(ru2!.id, cost.plus("0.01").toFixed(2), "ops")).rejects.toThrow("CREDIT_OUT_OF_RANGE");
    expect((await credit("00000000-0000-4000-8000-000000000000", "0")).status).toBe(404);
    expect((await h.db.refundUnit.findUniqueOrThrow({ where: { id: ru2!.id } })).providerCreditUsd).toBeNull();

    // overwriting a recorded credit updates who and when
    h.advance(60_000);
    const overwritten = await refundsOf(h).recordProviderCredit(ru1!.id, cost.toFixed(2), "ops@example.com");
    expect(overwritten.providerCreditUsd!.toFixed(2)).toBe(cost.toFixed(2));
    expect(overwritten).toMatchObject({ providerCreditAt: h.now, providerCreditBy: "ops@example.com" });

    expect((await admin(h).get("/admin/refunds?status=BOGUS")).status).toBe(400);
    expect((await h.http.get("/admin/refunds")).status).toBe(401);
  });

  it("R3.2 a unit that failed for good gets a PROVIDER_FAILURE refund with credit 0", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    // a definitive createOrder error on a Shopee order
    const [l1, l2] = [line(h.A, 1, "30.00"), line(h.B, 1, "25.00")];
    const o = order({ channel: "SHOPEE", externalOrderId: "PF1", items: [l1, l2] });
    const { orderId } = await h.orders.ingestOrder(o);
    const byLine = new Map((await h.unitsOf(orderId)).map((u) => [u.orderItem.externalLineId, u.id]));
    const failed = byLine.get(l1.externalLineId)!;
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.purchase.purchaseUnit(failed);

    expect(await h.unit(failed)).toMatchObject({ status: "FAILED", refundHold: true });
    const [pf] = await refundsOfOrder(h, orderId);
    expect(pf).toMatchObject({ channel: "SHOPEE", externalRefundId: `provider-failure:${failed}`, status: "COMPLETED", refundCase: "PROVIDER_FAILURE" });
    expect(pf!.buyerRefundMyr.toFixed(2)).toBe("30.00");
    expect(pf!.units).toMatchObject([{ unitId: failed, providerCreditAt: h.now, providerCreditBy: "system" }]);
    expect(pf!.units[0]!.buyerAmountMyr.toFixed(2)).toBe("30.00");
    expect(pf!.units[0]!.providerCreditUsd!.toFixed(2)).toBe("0.00");

    await refundsOf(h).recordProviderFailure(failed); // idempotent
    expect(await h.db.refund.count({ where: { orderId } })).toBe(1);

    // the other line is delivered: the order completes PARTIALLY_FAILED and the failed line is cancelled
    await h.purchase.purchaseUnit(byLine.get(l2.externalLineId)!);
    await h.issue(byLine.get(l2.externalLineId)!);
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    expect(h.shopee.fulfilment).toEqual([
      { op: "cancelLines", externalOrderId: "PF1", lines: [{ externalLineId: l1.externalLineId, quantity: 1 }] },
      { op: "ship", externalOrderId: "PF1", fulfilledLineIds: [l2.externalLineId] },
    ]);

    // the final failure of a failure webhook (5044 three times) on a website order
    const w = order({ channel: "WEBSITE", items: [line(h.C, 1, "19.90")] });
    const { orderId: wid, units } = await h.buy(w);
    const wu = units[0]!;
    for (let n = 1; n <= 3; n++) {
      await h.post(h.fake.issueWebhook(await h.currentKey(wu.id), { code: "5044" }).body);
      expect(await h.events.processPending()).toBe(1);
      if (n < 3) await h.drain();
    }
    expect(await h.unit(wu.id)).toMatchObject({ status: "FAILED", refundHold: true });
    const [wpf] = await refundsOfOrder(h, wid);
    expect(wpf).toMatchObject({ channel: "WEBSITE", externalRefundId: `provider-failure:${wu.id}`, status: "COMPLETED", refundCase: "PROVIDER_FAILURE" });
    expect(wpf!.buyerRefundMyr.toFixed(2)).toBe("19.90");
    expect(wpf!.units[0]!.providerCreditUsd!.toFixed(2)).toBe("0.00");
    expect((await h.order(wid)).status).toBe("PARTIALLY_FAILED");
  });

  it("R4.2 the admin refund view tells an eSIM that was never bought (no provider credit to ask for) from one that was", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const [l1, l2] = [line(h.A, 1, "30.00"), line(h.B, 1, "25.00")];
    const o = order({ channel: "SHOPEE", items: [l1, l2] });
    const { orderId } = await h.orders.ingestOrder(o);
    const byLine = new Map((await h.unitsOf(orderId)).map((u) => [u.orderItem.externalLineId, u.id]));
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.purchase.purchaseUnit(byLine.get(l1.externalLineId)!); // never bought: PROVIDER_FAILURE refund
    await h.purchase.purchaseUnit(byLine.get(l2.externalLineId)!);
    await h.issue(byLine.get(l2.externalLineId)!);
    await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l2.externalLineId, 1, "25.00")] }));

    const views = (await admin(h).get("/admin/refunds").expect(200)).body as { units: { unitId: string; issued: boolean }[] }[];
    const issued = Object.fromEntries(views.flatMap((r) => r.units).map((u) => [u.unitId, u.issued]));
    expect(issued).toEqual({ [byLine.get(l1.externalLineId)!]: false, [byLine.get(l2.externalLineId)!]: true });
  });

  it("R3.2 a unit that fails while a refund request holds it gets its PROVIDER_FAILURE refund once the request is rejected", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 1);
    const o = order({ channel: "WEBSITE", items: [l] });
    const { orderId, units } = await h.buy(o);
    const u = units[0]!;
    const request = refund(o, { status: "REQUESTED", unitIds: [u.id] });
    const { refundId } = await refundsOf(h).requestRefund(request);

    for (let n = 1; n <= 3; n++) {
      await h.post(h.fake.issueWebhook(await h.currentKey(u.id), { code: "5044" }).body);
      expect(await h.events.processPending()).toBe(1); // never fails the event, so it is not retried
      if (n < 3) await h.drain();
    }
    expect(await h.unit(u.id)).toMatchObject({ status: "FAILED", refundHold: true });
    expect(await refundsOfOrder(h, orderId)).toMatchObject([{ id: refundId, status: "REQUESTED", units: [{ unitId: u.id }] }]);

    expect((await admin(h).post(`/admin/refunds/${refundId}/reject`)).status).toBe(200);
    const all = await refundsOfOrder(h, orderId);
    expect(Object.fromEntries(all.map((r) => [r.externalRefundId, [r.status, r.refundCase, r.units.length]]))).toEqual({
      [`provider-failure:${u.id}`]: ["COMPLETED", "PROVIDER_FAILURE", 1],
      [request.externalRefundId]: ["REJECTED", "BEFORE_ACTIVATION", 0],
    });
    expect(await h.unit(u.id)).toMatchObject({ status: "FAILED", refundHold: true });
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
  });

  it("R3.2 the provider-failure sweep records the refund a failed unit is missing, once", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 1, "30.00");
    const o = order({ channel: "SHOPEE", externalOrderId: "PFSWEEP", items: [l] });
    const { orderId } = await h.orders.ingestOrder(o);
    const [u] = await h.unitsOf(orderId);
    // as if the process had stopped right after committing the failure
    vi.spyOn(RefundsService.prototype, "recordProviderFailure").mockResolvedValueOnce(undefined);
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.purchase.purchaseUnit(u!.id);
    expect(await h.unit(u!.id)).toMatchObject({ status: "FAILED", refundHold: false });
    expect(await h.db.refund.count({ where: { orderId } })).toBe(0);
    expect((await h.order(orderId)).status).toBe("RECEIVED");

    expect(await refundsOf(h).recordMissingProviderFailures()).toBe(1);
    expect(await h.unit(u!.id)).toMatchObject({ status: "FAILED", refundHold: true });
    const [pf] = await refundsOfOrder(h, orderId);
    expect(pf).toMatchObject({ externalRefundId: `provider-failure:${u!.id}`, status: "COMPLETED", refundCase: "PROVIDER_FAILURE", units: [{ unitId: u!.id, providerCreditBy: "system" }] });
    expect(pf!.buyerRefundMyr.toFixed(2)).toBe("30.00");
    expect(pf!.units[0]!.providerCreditUsd!.toFixed(2)).toBe("0.00");
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    expect(h.shopee.fulfilment).toEqual([{ op: "cancelLines", externalOrderId: "PFSWEEP", lines: [{ externalLineId: l.externalLineId, quantity: 1 }] }]);

    expect(await refundsOf(h).recordMissingProviderFailures()).toBe(0);
    expect(await h.db.refund.count({ where: { orderId } })).toBe(1);
  });

  it("R4.3 the terminate sweep terminates refunded in-use units that have no terminate result, once", async () => {
    const l = line(h.A, 3);
    const o = order({ channel: "SHOPEE", items: [l] });
    const { units } = await deliveredOrder(h, o);
    await setOrderStatus(h, units[0]!, "INUSE");
    await setOrderStatus(h, units[1]!, "USED"); // units[2]: no provider status, not in use
    const [a, b, c] = await Promise.all(units.map((u) => h.unit(u.id)));
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 3, "75.00")] }));
    expect(h.fake.callsTo("terminate")).toHaveLength(2);
    // as if the process had stopped right after the refund's commit
    await h.db.refundUnit.updateMany({ where: { refundId }, data: { terminateResult: null } });

    // an in-use unit whose refund is only REQUESTED is not terminated
    const ol = line(h.B, 1);
    const other = order({ channel: "LAZADA", items: [ol] });
    const delivered = await deliveredOrder(h, other);
    await setOrderStatus(h, delivered.units[0]!, "INUSE");
    const requested = await refundsOf(h).requestRefund(refund(other, { status: "REQUESTED", lines: [refundLine(ol.externalLineId, 1, "25.00")] }));

    const before = h.fake.callsTo("terminate").length;
    expect(await refundsOf(h).terminatePending()).toBe(2);
    const calls = h.fake.callsTo("terminate").slice(before).map((x) => x.args[0]);
    expect(calls).toHaveLength(2);
    expect(calls).toEqual(expect.arrayContaining([a, b].map((u) => ({ orderNo: u.providerOrderNo, iccid: u.iccid }))));
    const rus = await h.db.refundUnit.findMany({ where: { refundId } });
    expect(Object.fromEntries(rus.map((r) => [r.unitId, r.terminateResult]))).toEqual({ [a.id]: "TERMINATED", [b.id]: "TERMINATED", [c.id]: null });
    expect((await h.db.refundUnit.findFirstOrThrow({ where: { refundId: requested.refundId } })).terminateResult).toBeNull();

    expect(await refundsOf(h).terminatePending()).toBe(0);
    expect(h.fake.callsTo("terminate")).toHaveLength(before + 2);
  });

  it("R4.3 terminate 6001 is recorded as manual follow-up", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 2);
    const o = order({ channel: "LAZADA", items: [l] });
    const { orderId, units } = await deliveredOrder(h, o);
    for (const u of units) await setOrderStatus(h, u, "INUSE");
    const [a, b] = await h.unitsOf(orderId);
    h.fake.script("findOrders", [providerInfo(a!, "INUSE", "activated"), providerInfo(b!, "USED", "activated")]);
    h.fake.script("terminate", [{ ok: false, subCode: "6001" }, new Error("provider timeout")]);

    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 2, "50.00")] }));

    expect(h.fake.callsTo("terminate").map((c) => c.args[0])).toEqual([a, b].map((u) => ({ orderNo: u!.providerOrderNo, iccid: u!.iccid })));
    const rus = await h.db.refundUnit.findMany({ where: { refundId } });
    expect(Object.fromEntries(rus.map((r) => [r.unitId, r.terminateResult]))).toEqual({ [a!.id]: "MANUAL_FOLLOW_UP:6001", [b!.id]: "MANUAL_FOLLOW_UP:ERROR" });
    expect(await h.db.refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "COMPLETED", refundCase: "AFTER_USE" });
    expect((await h.unitsOf(orderId)).map((u) => u.status)).toEqual(["REFUNDED", "REFUNDED"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("manual follow-up"));
  });
});
