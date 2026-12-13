import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { round2 } from "../../src/common/money.js";
import { cancellationRefundId } from "../../src/refunds/types.js";
import { line, order } from "../support/factories.js";
import { sortedLineIds } from "../support/fake-gateway.js";
import { issuanceHarness } from "../issuance/helpers.js";
import { CHANNELS, deliveredOrder, providerInfo, refund, refundLine, refundsOf, refundsOfOrder, setOrderStatus, tokenView } from "./helpers.js";

describe("refund matrix", () => {
  const h = issuanceHarness();

  describe.each(CHANNELS)("R4.1 %s", (channel) => {
    it("R4.1 case 1: refund before activation → REFUNDED, case BEFORE_ACTIVATION, credit pending", async () => {
      const l = line(h.A, 1);
      const o = order({ channel, items: [l] });
      const { orderId, accessToken, units } = await deliveredOrder(h, o);
      const u = units[0]!;
      expect(u.status).toBe("DELIVERED");
      h.fake.script("findOrders", [providerInfo(u, "NOTACTIVE", "nodownload")]);

      const r = refund(o, { lines: [refundLine(l.externalLineId, 1, "25.00")] });
      const { refundId, created } = await refundsOf(h).requestRefund(r);

      expect(created).toBe(true);
      expect(h.fake.callsTo("findOrders").map((c) => c.args[0])).toEqual([{ orderNo: u.providerOrderNo }]);
      const stored = await h.db.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
      expect(stored).toMatchObject({ orderId, channel, externalRefundId: r.externalRefundId, status: "COMPLETED", refundCase: "BEFORE_ACTIVATION" });
      expect(stored.buyerRefundMyr.toFixed(2)).toBe("25.00");
      expect(stored.units).toMatchObject([{ unitId: u.id, providerCreditUsd: null, providerCreditAt: null, providerCreditBy: null, terminateResult: null }]);
      expect(stored.units[0]!.buyerAmountMyr.toFixed(2)).toBe("25.00");
      expect(JSON.parse(stored.units[0]!.usageAtRefund!)).toEqual({ unitStatus: "DELIVERED", orderStatus: "NOTACTIVE", profileStatus: "nodownload", source: "live" });
      expect(await h.unit(u.id)).toMatchObject({ status: "REFUNDED", refundHold: true });
      expect(h.fake.callsTo("terminate")).toHaveLength(0);
      // the amount only on the website; on a marketplace the platform pays the buyer, so the page says only "Refunded"
      const refundedMyr = channel === "WEBSITE" ? "25.00" : null;
      expect((await tokenView(h, accessToken)).units).toEqual([{ id: u.id, orderItemId: u.orderItemId, status: "REFUNDED", refundRequested: true, refundedMyr }]);
    });

    it("R4.1 case 2: refund after use → case AFTER_USE, terminate attempted, admin records partial credit", async () => {
      const l = line(h.A, 1);
      const o = order({ channel, items: [l] });
      const { units } = await deliveredOrder(h, o);
      await setOrderStatus(h, units[0]!, "INUSE");
      const u = await h.unit(units[0]!.id);
      expect(u.providerOrderStatus).toBe("INUSE");
      h.fake.script("findOrders", [providerInfo(u, "INUSE", "activated")]);

      const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "10.00")] }));

      const stored = await h.db.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
      expect(stored).toMatchObject({ status: "COMPLETED", refundCase: "AFTER_USE" });
      expect(h.fake.callsTo("terminate").map((c) => c.args[0])).toEqual([{ orderNo: u.providerOrderNo, iccid: u.iccid }]);
      const ru = stored.units[0]!;
      expect(ru).toMatchObject({ unitId: u.id, terminateResult: "TERMINATED", providerCreditUsd: null });
      expect(JSON.parse(ru.usageAtRefund!)).toEqual({ unitStatus: "DELIVERED", orderStatus: "INUSE", profileStatus: "activated", source: "live" });
      expect(await h.unit(u.id)).toMatchObject({ status: "REFUNDED", refundHold: true });

      // the provider credits back only part of the cost; the admin records it
      const partial = round2(u.costUsd.div(2));
      expect(partial.gt(0) && partial.lt(u.costUsd)).toBe(true);
      h.advance(60_000);
      const credited = await refundsOf(h).recordProviderCredit(ru.id, partial.toFixed(2), "ops@example.com");
      expect(credited.providerCreditUsd!.toFixed(2)).toBe(partial.toFixed(2));
      expect(credited).toMatchObject({ id: ru.id, providerCreditAt: h.now, providerCreditBy: "ops@example.com" });
      expect(credited.buyerAmountMyr.toFixed(2)).toBe("10.00");
    });

    it("R4.1 case 3: partial — 1 of 3 refunded, the other 2 stay DELIVERED with QR visible", async () => {
      const l = line(h.A, 3);
      const o = order({ channel, items: [l] });
      const { orderId, accessToken } = await deliveredOrder(h, o);
      expect((await h.order(orderId)).status).toBe("COMPLETED");

      const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "25.00")] }));

      const after = await h.unitsOf(orderId);
      // all three delivered with no activation info: the lowest unitIndex is refunded
      expect(after.map((u) => [u.unitIndex, u.status, u.refundHold])).toEqual([
        [0, "REFUNDED", true],
        [1, "DELIVERED", false],
        [2, "DELIVERED", false],
      ]);
      const view = await tokenView(h, accessToken);
      expect(view.units.map((v) => [v.id, v.status, v.qrCode])).toEqual([
        [after[0]!.id, "REFUNDED", undefined],
        [after[1]!.id, "DELIVERED", after[1]!.qrCode],
        [after[2]!.id, "DELIVERED", after[2]!.qrCode],
      ]);
      expect(after[1]!.qrCode).toMatch(/^LPA:1\$/);
      // delivered with no activation info (no live answer, nothing stored): the system suggests AFTER_USE
      const stored = await h.db.refund.findUniqueOrThrow({ where: { id: refundId }, include: { units: true } });
      expect(stored).toMatchObject({ status: "COMPLETED", refundCase: "AFTER_USE" });
      expect(stored.buyerRefundMyr.toFixed(2)).toBe("25.00");
      expect(stored.units).toMatchObject([{ unitId: after[0]!.id, providerCreditUsd: null }]);
      expect(stored.units[0]!.buyerAmountMyr.toFixed(2)).toBe("25.00");
      expect(await h.db.refundUnit.count()).toBe(1);
      expect((await h.order(orderId)).status).toBe("COMPLETED");
    });
  });

  it("R4.1 a repeated Shopee IN_CANCEL refund (cancel:<order_sn>) records one refund", async () => {
    const lines = [line(h.A, 1), line(h.B, 2)];
    const o = order({ channel: "SHOPEE", items: lines });
    const { orderId } = await h.buy(o);
    const cancel = refund(o, {
      externalRefundId: cancellationRefundId(o.externalOrderId),
      lines: lines.map((l) => refundLine(l.externalLineId, l.quantity, l.unitPriceMyr.times(l.quantity).toFixed(2))),
    });

    const first = await refundsOf(h).requestRefund(cancel);
    const again = await refundsOf(h).requestRefund(cancel);

    expect(first.created).toBe(true);
    expect(again).toEqual({ refundId: first.refundId, created: false });
    const stored = await refundsOfOrder(h, orderId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ externalRefundId: `cancel:${o.externalOrderId}`, status: "COMPLETED", refundCase: "BEFORE_ACTIVATION" });
    expect(stored[0]!.buyerRefundMyr.toFixed(2)).toBe("75.00");
    expect(stored[0]!.units).toHaveLength(3);
    expect((await h.unitsOf(orderId)).map((u) => u.status)).toEqual(["REFUNDED", "REFUNDED", "REFUNDED"]);
  });

  describe("order outcome with refunds", () => {
    it("R4.1 a fully refunded undelivered order is CANCELLED and never marked fulfilled", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      // (a) a cancellation refunds every unit before any is issued: cancelled in the refund's transaction
      const lines = [line(h.A, 1), line(h.B, 2)];
      const o = order({ channel: "SHOPEE", items: lines });
      const { orderId, units } = await h.buy(o);
      await refundsOf(h).requestRefund(refund(o, { externalRefundId: cancellationRefundId(o.externalOrderId), lines: lines.map((l) => refundLine(l.externalLineId, l.quantity, "0.00")) }));
      expect((await h.order(orderId)).status).toBe("CANCELLED");

      // late success webhooks store the eSIMs but deliver nothing; completion never touches a CANCELLED order
      for (const u of units) await h.issue(u.id);
      expect(await h.delivery.deliverPending()).toBe(0);
      expect(await h.delivery.completePending()).toBe(0);
      await h.delivery.completeOrderIfDone(orderId);
      expect(h.notifier.sent).toHaveLength(0);
      expect(h.shopee.fulfilment).toHaveLength(0);
      expect((await h.order(orderId)).status).toBe("CANCELLED");
    });

    it("R4.1 an order with a refunded-undelivered line and a failed line reports the failed line to the marketplace", async () => {
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
      // one line refunded before purchase, the other fails for good
      const [l1, l2] = [line(h.A, 1), line(h.B, 1)];
      const o = order({ channel: "LAZADA", externalOrderId: "REFFAIL", items: [l1, l2] });
      const { orderId } = await h.orders.ingestOrder(o);
      const byLine = new Map((await h.unitsOf(orderId)).map((u) => [u.orderItem.externalLineId, u.id]));
      await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l1.externalLineId, 1, "25.00")] }));
      expect(await h.unit(byLine.get(l1.externalLineId)!)).toMatchObject({ status: "REFUNDED" });
      expect((await h.order(orderId)).status).toBe("RECEIVED");

      h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
      expect(await h.drain()).toBe(1); // only l2's unit was still pending
      expect(await h.unit(byLine.get(l2.externalLineId)!)).toMatchObject({ status: "FAILED" });
      expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
      expect(h.lazada.fulfilment).toEqual([{ op: "cancelLines", externalOrderId: "REFFAIL", lines: [{ externalLineId: l2.externalLineId, quantity: 1 }] }]);
      expect(await h.delivery.completePending()).toBe(0);

      // an unmapped line next to a line refunded before delivery: not CANCELLED, the unmapped line is reported failed
      const [bad, good] = [line("NO-SUCH-SKU", 1), line(h.C, 1)];
      const o2 = order({ channel: "SHOPEE", externalOrderId: "REFUNMAPPED", items: [bad, good] });
      const { orderId: id2 } = await h.buy(o2);
      await refundsOf(h).requestRefund(refund(o2, { lines: [refundLine(good.externalLineId, 1, "25.00")] }));
      expect((await h.order(id2)).status).toBe("PARTIALLY_FAILED");
      expect(h.shopee.fulfilment).toEqual([{ op: "cancelLines", externalOrderId: "REFUNMAPPED", lines: [{ externalLineId: bad.externalLineId, quantity: 1 }] }]);
    });

    it("R4.1 a line refunded before any delivery is neither cancelled nor shipped; a line refunded after delivery is shipped", async () => {
      const [l1, l2] = [line(h.A, 1), line(h.B, 1)];
      const o = order({ channel: "SHOPEE", externalOrderId: "NEITHER1", items: [l1, l2] });
      const { orderId, units } = await h.buy(o);
      const u2 = units.find((u) => u.orderItem.externalLineId === l2.externalLineId)!;
      await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l1.externalLineId, 1, "25.00")] }));
      await h.issue(u2.id);
      expect((await h.order(orderId)).status).toBe("COMPLETED");
      expect(h.shopee.fulfilment).toEqual([{ op: "ship", externalOrderId: "NEITHER1", fulfilledLineIds: [l2.externalLineId] }]);

      const [m1, m2] = [line(h.A, 1), line(h.B, 1)];
      const o2 = order({ channel: "SHOPEE", externalOrderId: "NEITHER2", items: [m1, m2] });
      const bought = await h.buy(o2);
      const [v1, v2] = [m1, m2].map((m) => bought.units.find((u) => u.orderItem.externalLineId === m.externalLineId)!);
      await h.issue(v1!.id);
      await refundsOf(h).requestRefund(refund(o2, { lines: [refundLine(m1.externalLineId, 1, "25.00")] }));
      expect(await h.unit(v1!.id)).toMatchObject({ status: "REFUNDED" });
      await h.issue(v2!.id);
      expect((await h.order(bought.orderId)).status).toBe("COMPLETED");
      expect(sortedLineIds(h.shopee.fulfilment.slice(1))).toEqual([{ op: "ship", externalOrderId: "NEITHER2", fulfilledLineIds: [m1.externalLineId, m2.externalLineId].sort() }]);
    });

    it("R4.1 an order whose units were all refunded after delivery completes with those lines fulfilled", async () => {
      vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
      const [l1, l2] = [line(h.A, 1), line(h.B, 2)];
      const o = order({ channel: "LAZADA", externalOrderId: "ALLREFUNDED", items: [l1, l2] });
      // the marketplace is down when the last unit is delivered: the order is handed back and stays open
      const ship = h.lazada.ship.bind(h.lazada);
      let outages = 1;
      h.lazada.ship = async (x) => {
        if (outages-- > 0) throw new Error("lazada unavailable");
        return ship(x);
      };
      const { orderId } = await deliveredOrder(h, o);
      expect((await h.order(orderId)).status).toBe("RECEIVED");
      expect(h.lazada.fulfilment).toHaveLength(0);

      // every unit refunded after delivery: the order completes (not CANCELLED) and both lines are reported fulfilled
      await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l1.externalLineId, 1, "25.00"), refundLine(l2.externalLineId, 2, "50.00")] }));
      expect((await h.unitsOf(orderId)).map((u) => [u.status, u.deliveredAt !== null])).toEqual([
        ["REFUNDED", true],
        ["REFUNDED", true],
        ["REFUNDED", true],
      ]);
      expect((await h.order(orderId)).status).toBe("COMPLETED");
      expect(sortedLineIds(h.lazada.fulfilment)).toEqual([{ op: "ship", externalOrderId: "ALLREFUNDED", fulfilledLineIds: [l1.externalLineId, l2.externalLineId].sort() }]);
    });
  });
});
