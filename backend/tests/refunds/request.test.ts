import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { dec } from "../../src/common/money.js";
import type { CreateOrderResult } from "../../src/provider/client.js";
import { line, order } from "../support/factories.js";
import { issuanceHarness, orderInfoOf } from "../issuance/helpers.js";
import { admin, CHANNELS, deliveredOrder, refund, refundLine, refundsOf, refundsOfOrder, refundUnitOf, setOrderStatus, tokenView } from "./helpers.js";

describe("refund requests", () => {
  const h = issuanceHarness();

  it("R4.1 the same refund delivered twice records one refund", async () => {
    const l = line(h.A, 2);
    const o = order({ channel: "LAZADA", items: [l] });
    const { orderId } = await deliveredOrder(h, o);
    const r = refund(o, { status: "REQUESTED", lines: [refundLine(l.externalLineId, 1, "25.00")] });

    const first = await refundsOf(h).requestRefund(r);
    const again = await refundsOf(h).requestRefund(r);
    expect(first.created).toBe(true);
    expect(again).toEqual({ refundId: first.refundId, created: false });
    let stored = await refundsOfOrder(h, orderId);
    expect(stored).toMatchObject([{ status: "REQUESTED", units: [{}] }]);
    const held = stored[0]!.units[0]!.unitId;
    expect(await h.unit(held)).toMatchObject({ status: "DELIVERED", refundHold: true });

    // the marketplace reports it completed twice: it moves once; a stale REQUESTED or a later REJECTED never moves it back
    for (const status of ["COMPLETED", "COMPLETED", "REQUESTED", "REJECTED"] as const) {
      expect(await refundsOf(h).requestRefund({ ...r, status })).toEqual({ refundId: first.refundId, created: false });
    }
    stored = await refundsOfOrder(h, orderId);
    expect(stored).toMatchObject([{ id: first.refundId, status: "COMPLETED", units: [{ unitId: held }] }]);
    expect(await h.unit(held)).toMatchObject({ status: "REFUNDED", refundHold: true });

    // the same new refund delivered 3× at once: one is created, on the other unit
    const racing = await Promise.all([1, 2, 3].map(() => refundsOf(h).requestRefund(refund(o, { externalRefundId: "RACE-1", lines: [refundLine(l.externalLineId, 1, "25.00")] }))));
    expect(racing.filter((x) => x.created)).toHaveLength(1);
    expect(new Set(racing.map((x) => x.refundId)).size).toBe(1);
    stored = await refundsOfOrder(h, orderId);
    expect(stored).toHaveLength(2);
    expect(stored.flatMap((s) => s.units.map((u) => u.unitId)).sort()).toEqual((await h.unitsOf(orderId)).map((u) => u.id).sort());
  });

  it("R4.1 requireUndelivered rolls the whole refund back once any unit was delivered, and refunds an undelivered order", async () => {
    const l = line(h.A, 2);
    const delivered = order({ channel: "SHOPEE", items: [l] });
    const { orderId } = await deliveredOrder(h, delivered);
    const r = refund(delivered, { lines: [refundLine(l.externalLineId, 2, "50.00")], requireUndelivered: true });
    await expect(refundsOf(h).requestRefund(r)).rejects.toThrow("ALREADY_DELIVERED");
    expect(await refundsOfOrder(h, orderId)).toEqual([]);
    expect((await h.unitsOf(orderId)).every((u) => u.status === "DELIVERED" && !u.refundHold)).toBe(true);

    const fresh = order({ channel: "SHOPEE", items: [line(h.A, 2)] });
    const bought = await h.buy(fresh);
    const ok = await refundsOf(h).requestRefund(refund(fresh, { lines: [refundLine(fresh.items[0]!.externalLineId, 2, "50.00")], requireUndelivered: true }));
    expect(ok.created).toBe(true);
    expect((await refundsOfOrder(h, bought.orderId))[0]!.units).toHaveLength(2);
  });

  it("R4.1 two concurrent refunds never claim the same unit", async () => {
    for (let round = 0; round < 5; round++) {
      const l = line(h.A, 2);
      const o = order({ channel: CHANNELS[round % 3], items: [l] });
      const { orderId } = await h.buy(o);

      const results = await Promise.allSettled([1, 2, 3].map(() => refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "25.00")] }))));

      expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(2);
      expect(results.flatMap((x) => (x.status === "rejected" ? [(x.reason as Error).message] : []))).toEqual(["NO_REFUNDABLE_UNIT"]);
      const claimed = await h.db.refundUnit.findMany({ where: { unit: { orderItem: { orderId } } } });
      expect(claimed).toHaveLength(2);
      expect(new Set(claimed.map((c) => c.unitId)).size).toBe(2);
      expect(new Set(claimed.map((c) => c.refundId)).size).toBe(2);
      expect((await h.unitsOf(orderId)).map((u) => [u.status, u.refundHold])).toEqual([
        ["REFUNDED", true],
        ["REFUNDED", true],
      ]);
      expect((await h.order(orderId)).status).toBe("CANCELLED");
    }
  });

  it("R4.1 without unitIds, picks undelivered units first, then NOTACTIVE, then the lowest index", async () => {
    const l = line(h.A, 4);
    const o = order({ channel: "SHOPEE", items: [l] });
    const { units } = await h.buy(o);
    for (const i of [0, 1, 3]) await h.issue(units[i]!.id);
    await setOrderStatus(h, await h.unit(units[3]!.id), "NOTACTIVE");

    const picked: string[] = [];
    for (let n = 0; n < 4; n++) {
      const { refundId } = await refundsOf(h).requestRefund(refund(o, { status: "REQUESTED", lines: [refundLine(l.externalLineId, 1, "25.00")] }));
      const rus = await h.db.refundUnit.findMany({ where: { refundId } });
      picked.push(rus[0]!.unitId);
    }
    expect(picked).toEqual([2, 3, 0, 1].map((i) => units[i]!.id));
    await expect(refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "25.00")] }))).rejects.toThrow("NO_REFUNDABLE_UNIT");
  });

  it("R4.3 refund before the success webhook: QR stored later, never delivered or shown", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 1);
    const o = order({ channel: "WEBSITE", items: [l] });
    const { orderId, accessToken, units } = await h.buy(o);
    const u = units[0]!;
    expect(u.status).toBe("AWAITING_ISSUE");

    const { refundId } = await refundsOf(h).requestRefund(refund(o, { unitIds: [u.id] }));
    expect(await h.unit(u.id)).toMatchObject({ status: "REFUNDED", refundHold: true, qrCode: null });
    expect(await h.db.refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "COMPLETED", refundCase: "BEFORE_ACTIVATION" });
    const ru = (await refundUnitOf(h, u.id))!;
    expect(ru.buyerAmountMyr.toFixed(2)).toBe("25.00"); // no amounts given: the price paid for the unit
    expect(JSON.parse(ru.usageAtRefund!)).toMatchObject({ unitStatus: "AWAITING_ISSUE" });
    expect((await h.order(orderId)).status).toBe("CANCELLED");

    const info = orderInfoOf(await h.issue(u.id));
    expect(await h.unit(u.id)).toMatchObject({ status: "REFUNDED", holdReason: "ISSUED_AFTER_REFUND", iccid: info.iccid, qrCode: info.qrCode, deliveredAt: null });
    expect(await h.delivery.deliverPending()).toBe(0);
    expect(h.notifier.sent).toHaveLength(0);
    const view = await tokenView(h, accessToken);
    expect(view.units).toEqual([{ id: u.id, orderItemId: u.orderItemId, status: "REFUNDED", refundRequested: true, refundedMyr: "25.00" }]);
    expect(JSON.stringify(view)).not.toContain(info.qrCode);
  });

  it("R4.3 refund and success webhook racing (20 runs): never delivered after the refund committed; QR hidden after", { timeout: 120_000 }, async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    for (let run = 0; run < 20; run++) {
      // COMPLETED refunds move the unit to REFUNDED; REQUESTED ones only hold it, so the hold alone must stop delivery
      const status = run % 2 === 0 ? "COMPLETED" : "REQUESTED";
      const o = order({ channel: CHANNELS[run % 3], items: [line(h.A, 1)] });
      const { accessToken, units } = await h.buy(o);
      const u = units[0]!;
      await h.post(h.fake.issueWebhook(await h.currentKey(u.id)).body);
      const [event] = await h.db.inboundEvent.findMany({ where: { processedAt: null } });
      const sentBefore = h.notifier.sent.length;

      await Promise.all([refundsOf(h).requestRefund(refund(o, { status, unitIds: [u.id] })), h.events.process(event!.id)]);

      const after = await h.unit(u.id);
      expect(after.refundHold).toBe(true);
      expect(after.qrCode).not.toBeNull();
      // The refund transaction saw the unit's state under its row lock. Only a delivery claim that committed before it
      // (state DELIVERED) may have notified the buyer; in every other ordering the unit was never delivered.
      const statusAtRefund = JSON.parse((await refundUnitOf(h, u.id))!.usageAtRefund!).unitStatus as string;
      const sent = h.notifier.sent.slice(sentBefore);
      if (statusAtRefund === "DELIVERED") {
        expect(sent.map((s) => s.unitId)).toEqual([u.id]);
        expect(after.deliveredAt).not.toBeNull();
      } else {
        expect(sent).toHaveLength(0);
        expect(after.deliveredAt).toBeNull();
      }
      expect(after.status).toBe(status === "COMPLETED" ? "REFUNDED" : statusAtRefund === "DELIVERED" ? "DELIVERED" : "ISSUED");
      // from the refund on: QR hidden, and nothing delivers the unit again
      expect((await tokenView(h, accessToken)).units).toEqual([{ id: u.id, orderItemId: u.orderItemId, status: after.status, refundRequested: true, refundedMyr: status === "COMPLETED" && o.channel === "WEBSITE" ? "25.00" : null }]);
      expect(await h.delivery.deliverUnit(u.id)).toBe("SKIPPED");
      expect(await h.delivery.deliverPending()).toBe(0);
      expect(h.notifier.sent.slice(sentBefore)).toEqual(sent);
    }
  });

  it("R4.3 refunding a SUBMITTING unit fences out the in-flight purchase result", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 2);
    const o = order({ channel: "SHOPEE", items: [l] });
    const { orderId } = await h.orders.ingestOrder(o);
    const [a, b] = await h.unitsOf(orderId);

    /** Starts the unit's purchase and holds the provider call open until `finish` releases it with a result. */
    async function inFlight(unitId: string) {
      let release!: (r: CreateOrderResult) => void;
      let entered!: () => void;
      const reached = new Promise<void>((resolve) => (entered = resolve));
      vi.spyOn(h.fake, "createOrder").mockImplementationOnce(() => {
        entered();
        return new Promise<CreateOrderResult>((resolve) => (release = resolve));
      });
      const purchase = h.purchase.purchaseUnit(unitId);
      await reached;
      expect((await h.unit(unitId)).status).toBe("SUBMITTING");
      return async (r: CreateOrderResult) => {
        release(r);
        await purchase;
      };
    }

    // a definitive error arriving after the refund neither fails the unit nor adds a provider-failure refund
    const finishA = await inFlight(a!.id);
    await refundsOf(h).requestRefund(refund(o, { unitIds: [a!.id] }));
    expect(await h.unit(a!.id)).toMatchObject({ status: "REFUNDED", refundHold: true });
    await finishA({ kind: "DEFINITIVE", code: "4013" });
    expect(await h.unit(a!.id)).toMatchObject({ status: "REFUNDED", refundHold: true });

    // an acceptance arriving after the refund keeps it REFUNDED; the eSIM issued later is stored, never delivered
    const finishB = await inFlight(b!.id);
    await refundsOf(h).requestRefund(refund(o, { unitIds: [b!.id] }));
    await finishB({ kind: "ACCEPTED", orderNo: "PVGATED000001" });
    expect(await h.unit(b!.id)).toMatchObject({ status: "REFUNDED", providerOrderNo: "PVGATED000001" });
    const info = orderInfoOf(await h.issue(b!.id));
    expect(await h.unit(b!.id)).toMatchObject({ status: "REFUNDED", qrCode: info.qrCode, deliveredAt: null, holdReason: "ISSUED_AFTER_REFUND" });

    const refunds = await refundsOfOrder(h, orderId);
    expect(refunds.map((r) => [r.status, r.refundCase, r.units.map((u) => u.unitId)])).toEqual(
      expect.arrayContaining([
        ["COMPLETED", "BEFORE_ACTIVATION", [a!.id]],
        ["COMPLETED", "BEFORE_ACTIVATION", [b!.id]],
      ]),
    );
    expect(refunds).toHaveLength(2); // no provider-failure refund
    expect(h.notifier.sent).toHaveLength(0);
    expect((await h.order(orderId)).status).toBe("CANCELLED");
    expect(h.shopee.fulfilment).toHaveLength(0);
  });

  it("R4.3 a rejected website refund request releases and redelivers the unit", async () => {
    const l = line(h.A, 1);
    const o = order({ channel: "WEBSITE", items: [l] });
    const { orderId, accessToken, units } = await h.buy(o);
    const u = units[0]!;
    const request = () => h.http.post(`/orders/by-token/${accessToken}/refund-requests`).send({ externalRefundId: "WR-1", unitIds: [u.id] });

    const res = await request();
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ refundId: expect.any(String), created: true });
    const id = res.body.refundId as string;
    const replay = await request();
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ refundId: id, created: false });
    const stored = await h.db.refund.findUniqueOrThrow({ where: { id }, include: { units: true } });
    expect(stored).toMatchObject({ channel: "WEBSITE", externalRefundId: "WR-1", status: "REQUESTED" });
    expect(stored.units.map((x) => [x.unitId, x.buyerAmountMyr.toFixed(2)])).toEqual([[u.id, "25.00"]]);

    // issued while the request is open: held, not delivered, QR hidden
    await h.issue(u.id);
    expect(await h.unit(u.id)).toMatchObject({ status: "ISSUED", refundHold: true });
    expect(h.notifier.sent).toHaveLength(0);
    expect((await tokenView(h, accessToken)).units[0]).not.toHaveProperty("qrCode");

    expect((await h.http.post(`/admin/refunds/${id}/reject`)).status).toBe(401);
    const rejected = await admin(h).post(`/admin/refunds/${id}/reject`);
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ id, status: "REJECTED", buyerRefundMyr: "0.00", units: [] });

    const unit = await h.unit(u.id);
    expect(unit).toMatchObject({ status: "DELIVERED", refundHold: false });
    expect(await h.db.refundUnit.count()).toBe(0);
    expect(h.notifier.sent.map((s) => s.unitId)).toEqual([u.id]);
    expect((await tokenView(h, accessToken)).units[0]).toMatchObject({ status: "DELIVERED", qrCode: unit.qrCode });
    expect((await h.order(orderId)).status).toBe("COMPLETED");

    // a rejected refund stays rejected
    const late = await admin(h).post(`/admin/refunds/${id}/complete`, { buyerAmounts: [] });
    expect(late.status).toBe(422);
    expect(late.body.error).toBe("REFUND_NOT_REQUESTED");
  });

  it("R4.1 a website refund above the paid price is rejected", async () => {
    const l = line(h.A, 2, "25.00");
    const o = order({ channel: "WEBSITE", items: [l] });
    const { orderId, units } = await deliveredOrder(h, o);

    await expect(refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "25.01")] }))).rejects.toThrow("REFUND_EXCEEDS_PAID");
    expect(await h.db.refund.count()).toBe(0);
    expect((await h.unitsOf(orderId)).map((u) => [u.status, u.refundHold])).toEqual([
      ["DELIVERED", false],
      ["DELIVERED", false],
    ]);

    // the admin completing a buyer request: above the unit price is refused, at most the price is accepted
    const unitId = units[0]!.id;
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { status: "REQUESTED", unitIds: [unitId] }));
    const over = await admin(h).post(`/admin/refunds/${refundId}/complete`, { buyerAmounts: [{ unitId, amountMyr: "25.01" }] });
    expect(over.status).toBe(422);
    expect(over.body.error).toBe("REFUND_EXCEEDS_PAID");
    expect(await h.db.refund.findUniqueOrThrow({ where: { id: refundId } })).toMatchObject({ status: "REQUESTED" });
    const ok = await admin(h).post(`/admin/refunds/${refundId}/complete`, { buyerAmounts: [{ unitId, amountMyr: "20.00" }] });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ id: refundId, status: "COMPLETED", buyerRefundMyr: "20.00", units: [{ unitId, buyerAmountMyr: "20.00", paidMyr: "25.00", exceedsPaid: false }] });
    expect(await h.unit(unitId)).toMatchObject({ status: "REFUNDED" });

    // a marketplace refund above the paid price is recorded as reported and flagged
    const s = line(h.B, 1, "25.00");
    const so = order({ channel: "SHOPEE", items: [s] });
    await deliveredOrder(h, so);
    const { refundId: sid } = await refundsOf(h).requestRefund(refund(so, { lines: [refundLine(s.externalLineId, 1, "27.50")] }));
    const list = await admin(h).get("/admin/refunds?status=COMPLETED");
    expect(list.status).toBe(200);
    expect(list.body.map((r: { id: string }) => r.id).sort()).toEqual([refundId, sid].sort());
    expect(list.body.find((r: { id: string }) => r.id === sid)).toMatchObject({ channel: "SHOPEE", buyerRefundMyr: "27.50", units: [{ buyerAmountMyr: "27.50", paidMyr: "25.00", exceedsPaid: true }] });
  });

  it("R4.1 a refund repeated as COMPLETED takes the buyer amounts from the final report", async () => {
    const l = line(h.A, 2, "25.00");
    const o = order({ channel: "SHOPEE", items: [l] });
    await deliveredOrder(h, o);
    const r = refund(o, { status: "REQUESTED", lines: [refundLine(l.externalLineId, 2, "40.00")] });
    const { refundId } = await refundsOf(h).requestRefund(r);
    const amounts = async () =>
      (await h.db.refundUnit.findMany({ where: { refundId }, orderBy: { unit: { unitIndex: "asc" } } })).map((ru) => ru.buyerAmountMyr.toFixed(2));
    const total = async () => (await h.db.refund.findUniqueOrThrow({ where: { id: refundId } })).buyerRefundMyr.toFixed(2);
    expect(await amounts()).toEqual(["20.00", "20.00"]);

    // the final report restates the amount: re-split per unit, the last unit takes the cent remainder
    expect(await refundsOf(h).requestRefund({ ...r, status: "COMPLETED", lines: [refundLine(l.externalLineId, 2, "45.01")] })).toEqual({ refundId, created: false });
    expect((await h.db.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("COMPLETED");
    expect(await amounts()).toEqual(["22.50", "22.51"]);
    expect(await total()).toBe("45.01");

    // once completed, a later report changes nothing
    await refundsOf(h).requestRefund({ ...r, status: "COMPLETED", lines: [refundLine(l.externalLineId, 2, "1.00")] });
    expect(await amounts()).toEqual(["22.50", "22.51"]);
    expect(await total()).toBe("45.01");
  });

  it("R4.1 a refund line for an unmapped SKU is recorded without units (PROVIDER_FAILURE) and never takes another line's unit", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {}); // ingest warns about each unmapped SKU
    const stored = (id: string) => h.db.refund.findUniqueOrThrow({ where: { id }, include: { units: true } });

    // only the unmapped line: no unit held, amount as reported; a REQUESTED → COMPLETED repeat restates it
    const [bad, good] = [line("NO-SUCH-SKU", 2, "30.00"), line(h.A, 1)];
    const o = order({ channel: "SHOPEE", items: [bad, good] });
    const { units } = await h.buy(o);
    const r = refund(o, { status: "REQUESTED", lines: [refundLine(bad.externalLineId, 2, "60.00")] });
    const first = await refundsOf(h).requestRefund(r);
    expect(first.created).toBe(true);
    let x = await stored(first.refundId);
    expect(x).toMatchObject({ status: "REQUESTED", refundCase: "PROVIDER_FAILURE", units: [] });
    expect(x.buyerRefundMyr.toFixed(2)).toBe("60.00");
    expect(await refundsOf(h).requestRefund({ ...r, status: "COMPLETED", lines: [refundLine(bad.externalLineId, 2, "58.00")] })).toEqual({ refundId: first.refundId, created: false });
    x = await stored(first.refundId);
    expect(x).toMatchObject({ status: "COMPLETED", refundCase: "PROVIDER_FAILURE", units: [] });
    expect(x.buyerRefundMyr.toFixed(2)).toBe("58.00");
    expect(await h.unit(units[0]!.id)).toMatchObject({ status: "AWAITING_ISSUE", refundHold: false });

    // an unmapped line with a mapped one: only the mapped line's unit is taken; the total includes both lines, and an
    // admin changing the unit's amount keeps the unmapped line's part
    const [bad2, good2] = [line("NO-SUCH-SKU-2", 1, "30.00"), line(h.B, 1, "25.00")];
    const o2 = order({ channel: "LAZADA", items: [bad2, good2] });
    const bought = await h.buy(o2);
    const mixed = await refundsOf(h).requestRefund(refund(o2, { status: "REQUESTED", lines: [refundLine(bad2.externalLineId, 1, "30.00"), refundLine(good2.externalLineId, 1, "25.00")] }));
    x = await stored(mixed.refundId);
    expect(x).toMatchObject({ status: "REQUESTED", refundCase: "BEFORE_ACTIVATION", units: [{ unitId: bought.units[0]!.id }] });
    expect(x.buyerRefundMyr.toFixed(2)).toBe("55.00");
    await refundsOf(h).complete(mixed.refundId, [{ unitId: bought.units[0]!.id, amountMyr: "20.00" }]);
    x = await stored(mixed.refundId);
    expect(x.status).toBe("COMPLETED");
    expect(x.buyerRefundMyr.toFixed(2)).toBe("50.00");
    expect(x.units[0]!.buyerAmountMyr.toFixed(2)).toBe("20.00");
    expect(await h.unit(bought.units[0]!.id)).toMatchObject({ status: "REFUNDED", refundHold: true });
  });

  it("R4.1 a marketplace refund for a line we cancelled after a provider failure consumes the failed unit and counts the buyer refund once", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const refundsTotal = async (orderId: string) => (await refundsOfOrder(h, orderId)).reduce((s, r) => s.plus(r.buyerRefundMyr), dec(0)).toFixed(2);
    const pfOf = async (unitId: string) => {
      const ru = (await refundUnitOf(h, unitId))!;
      const pf = await h.db.refund.findUniqueOrThrow({ where: { id: ru.refundId } });
      return { refundCase: pf.refundCase, refund: pf.buyerRefundMyr.toFixed(2), unit: ru.buyerAmountMyr.toFixed(2), credit: ru.providerCreditUsd?.toFixed(2) };
    };

    // quantity 1: the line's only unit failed for good; we reported it failed and the marketplace refunds the line
    const [l1, l2] = [line(h.A, 1, "30.00"), line(h.B, 1, "25.00")];
    const o = order({ channel: "SHOPEE", externalOrderId: "PFCANCEL1", items: [l1, l2] });
    const { orderId } = await h.orders.ingestOrder(o);
    const byLine = new Map((await h.unitsOf(orderId)).map((u) => [u.orderItem.externalLineId, u.id]));
    const [failed, ok] = [byLine.get(l1.externalLineId)!, byLine.get(l2.externalLineId)!];
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.purchase.purchaseUnit(failed);
    await h.purchase.purchaseUnit(ok);
    await h.issue(ok);
    expect(h.shopee.fulfilment).toEqual([
      { op: "cancelLines", externalOrderId: "PFCANCEL1", lines: [{ externalLineId: l1.externalLineId, quantity: 1 }] },
      { op: "ship", externalOrderId: "PFCANCEL1", fulfilledLineIds: [l2.externalLineId] },
    ]);
    expect(await pfOf(failed)).toEqual({ refundCase: "PROVIDER_FAILURE", refund: "30.00", unit: "30.00", credit: "0.00" });

    // requested: the failed unit is absorbed (no new RefundUnit), the channel's figure replaces ours; a rejection gives ours back
    const requested = refund(o, { status: "REQUESTED", lines: [refundLine(l1.externalLineId, 1, "29.50")] });
    const { refundId: rid } = await refundsOf(h).requestRefund(requested);
    expect(await h.db.refund.findUniqueOrThrow({ where: { id: rid }, include: { units: true } })).toMatchObject({ refundCase: "PROVIDER_FAILURE", units: [] });
    expect(await pfOf(failed)).toMatchObject({ refund: "0.00", unit: "0.00" });
    expect(await refundsTotal(orderId)).toBe("29.50");
    await refundsOf(h).requestRefund({ ...requested, status: "REJECTED" });
    expect(await pfOf(failed)).toMatchObject({ refund: "30.00", unit: "30.00" });
    expect(await refundsTotal(orderId)).toBe("30.00");

    // completed: absorbed again; the event completes and the buyer refund counts once, at the channel's figure
    const cancel = refund(o, { lines: [refundLine(l1.externalLineId, 1, "29.50")] });
    const { refundId, created } = await refundsOf(h).requestRefund(cancel);
    expect(created).toBe(true);
    const stored = await h.db.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
    expect(stored).toMatchObject({ status: "COMPLETED", refundCase: "PROVIDER_FAILURE", units: [] });
    expect(stored.buyerRefundMyr.toFixed(2)).toBe("29.50");
    expect(await pfOf(failed)).toEqual({ refundCase: "PROVIDER_FAILURE", refund: "0.00", unit: "0.00", credit: "0.00" });
    expect(await refundsTotal(orderId)).toBe("29.50");
    expect(await refundsOf(h).requestRefund(cancel)).toEqual({ refundId, created: false });
    expect(await refundsTotal(orderId)).toBe("29.50");
    expect(await h.unit(failed)).toMatchObject({ status: "FAILED", refundHold: true });
    expect(await h.unit(ok)).toMatchObject({ status: "DELIVERED", refundHold: false });

    // quantity 3 with 1 failed, the marketplace refunds 1: the failed unit is consumed, the delivered units stay DELIVERED
    const l = line(h.C, 3, "25.00");
    const o3 = order({ channel: "SHOPEE", externalOrderId: "PFCANCEL3", items: [l] });
    const { orderId: id3, accessToken } = await h.orders.ingestOrder(o3);
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.drain();
    const bought = await h.unitsOf(id3);
    const failed3 = bought.find((u) => u.status === "FAILED")!;
    const others = bought.filter((u) => u.id !== failed3.id);
    for (const u of others) await h.issue(u.id);
    expect((await h.unitsOf(id3)).map((u) => u.status).sort()).toEqual(["DELIVERED", "DELIVERED", "FAILED"]);
    expect(await refundsTotal(id3)).toBe("25.00");

    const { refundId: rid3 } = await refundsOf(h).requestRefund(refund(o3, { lines: [refundLine(l.externalLineId, 1, "25.00")] }));
    expect(await h.db.refund.findUniqueOrThrow({ where: { id: rid3 }, include: { units: true } })).toMatchObject({ status: "COMPLETED", refundCase: "PROVIDER_FAILURE", units: [] });
    expect(await pfOf(failed3.id)).toMatchObject({ refund: "0.00", unit: "0.00" });
    expect(await refundsTotal(id3)).toBe("25.00");
    for (const u of others) expect(await h.unit(u.id)).toMatchObject({ status: "DELIVERED", refundHold: false });
    const visible = (await tokenView(h, accessToken)).units.filter((v) => v.qrCode);
    expect(visible.map((v) => v.id).sort()).toEqual(others.map((u) => u.id).sort());
  });

  it("R4.3 a buyer cancellation after a partial provider failure holds the remaining unit: never delivered or shown, buyer refunds equal the paid amount", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 2, "25.00");
    const o = order({ channel: "SHOPEE", externalOrderId: "PFTHENCANCEL", items: [l] });
    const { orderId, accessToken } = await h.orders.ingestOrder(o);
    await h.drain(); // both units AWAITING_ISSUE
    const [u0, u1] = await h.unitsOf(orderId);
    // unit 0 fails for good: FAILED + its PROVIDER_FAILURE refund (25.00); unit 1 is still waiting for its eSIM
    await h.post(h.fake.issueWebhook(await h.currentKey(u0!.id), { code: "4013" }).body);
    await h.events.processPending();
    expect(await h.unit(u0!.id)).toMatchObject({ status: "FAILED", refundHold: true });

    expect(await refundsOf(h).cancelOrderIfUndelivered("SHOPEE", o.externalOrderId, `cancel:${o.externalOrderId}`)).toBe(true);
    expect(await h.unit(u1!.id)).toMatchObject({ status: "REFUNDED", refundHold: true });

    // the eSIM of unit 1 arrives afterwards: stored, never delivered, its QR never shown
    await h.issue(u1!.id);
    expect(await h.unit(u1!.id)).toMatchObject({ status: "REFUNDED", refundHold: true, holdReason: "ISSUED_AFTER_REFUND", deliveredAt: null });
    expect(h.notifier.sent).toHaveLength(0);
    expect((await tokenView(h, accessToken)).units.filter((v) => v.qrCode)).toEqual([]);

    // buyer refunds recorded = what the platform refunds for the cancelled order (2 × 25.00)
    const refunds = await refundsOfOrder(h, orderId);
    expect(refunds.map((r) => ({ id: r.externalRefundId, status: r.status, amount: r.buyerRefundMyr.toFixed(2), units: r.units.map((u) => [u.unitId, u.buyerAmountMyr.toFixed(2)]) }))).toEqual([
      { id: `cancel:${o.externalOrderId}`, status: "COMPLETED", amount: "25.00", units: [[u1!.id, "25.00"]] },
      { id: `provider-failure:${u0!.id}`, status: "COMPLETED", amount: "25.00", units: [[u0!.id, "25.00"]] },
    ]);
    // the buyer cancelled the whole order: CANCELLED, nothing marked fulfilled on Shopee
    expect((await h.order(orderId)).status).toBe("CANCELLED");
    expect(h.shopee.fulfilment).toEqual([]);
  });

  it("R4.1 a refund first seen as REJECTED is recorded with nothing held; one for an unknown order is refused", async () => {
    const l = line(h.A, 1);
    const o = order({ channel: "SHOPEE", items: [l] });
    const { orderId, units } = await deliveredOrder(h, o);
    const r = refund(o, { status: "REJECTED", lines: [refundLine(l.externalLineId, 1, "25.00")] });

    const { refundId, created } = await refundsOf(h).requestRefund(r);
    expect(created).toBe(true);
    expect(await refundsOfOrder(h, orderId)).toMatchObject([{ id: refundId, status: "REJECTED", units: [] }]);
    expect(await h.unit(units[0]!.id)).toMatchObject({ status: "DELIVERED", refundHold: false });
    expect(await refundsOf(h).requestRefund({ ...r, status: "COMPLETED" })).toEqual({ refundId, created: false });
    expect((await h.db.refund.findUniqueOrThrow({ where: { id: refundId } })).status).toBe("REJECTED");

    await expect(refundsOf(h).requestRefund(refund({ channel: "SHOPEE", externalOrderId: "NO-SUCH-ORDER" }, { lines: [refundLine("L1", 1, "1.00")] }))).rejects.toThrow("ORDER_NOT_FOUND");
  });

  it("R4.1 a buyer can request refunds only for units of their own website order", async () => {
    const mine = await h.buy(order({ channel: "WEBSITE", items: [line(h.A, 1)] }));
    const other = await h.buy(order({ channel: "WEBSITE", items: [line(h.B, 1)] }));
    const shopee = await h.buy(order({ channel: "SHOPEE", items: [line(h.C, 1)] }));
    const post = (token: string, body: object) => h.http.post(`/orders/by-token/${token}/refund-requests`).send(body);

    expect((await post("not-a-token", { externalRefundId: "X1", unitIds: [mine.units[0]!.id] })).status).toBe(404);
    expect((await post(mine.accessToken, { externalRefundId: "", unitIds: [] })).status).toBe(400);
    const foreign = await post(mine.accessToken, { externalRefundId: "X1", unitIds: [other.units[0]!.id] });
    expect([foreign.status, foreign.body.error]).toEqual([422, "UNIT_NOT_IN_ORDER"]);
    const marketplace = await post(shopee.accessToken, { externalRefundId: "X2", unitIds: [shopee.units[0]!.id] });
    expect([marketplace.status, marketplace.body.error]).toEqual([422, "REFUND_VIA_MARKETPLACE"]);

    // reusing another order's refund id never returns that refund
    expect((await post(other.accessToken, { externalRefundId: "X3", unitIds: [other.units[0]!.id] })).status).toBe(201);
    const reuse = await post(mine.accessToken, { externalRefundId: "X3", unitIds: [mine.units[0]!.id] });
    expect([reuse.status, reuse.body.error]).toEqual([422, "REFUND_ID_CONFLICT"]);
    expect(reuse.body).not.toHaveProperty("refundId");
    expect(await h.db.refund.count()).toBe(1);
    expect((await h.unit(mine.units[0]!.id)).refundHold).toBe(false);
  });
});
