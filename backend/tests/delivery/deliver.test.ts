import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { ConsoleNotifier } from "../../src/delivery/notifier.js";
import type { Channel } from "../../src/generated/prisma/enums.js";
import { line, order } from "../support/factories.js";
import { sortedLineIds } from "../support/fake-gateway.js";
import { issuanceHarness, MIN, orderInfoOf } from "../issuance/helpers.js";

describe("delivery and order completion", () => {
  const h = issuanceHarness();

  it("R3.2 2 of 3 issued + 1 failed: 2 delivered, order PARTIALLY_FAILED, the failed line cancelled and the others shipped", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const lines = [line(h.A, 1), line(h.B, 1), line(h.C, 1)];
    const [okA, okB, bad] = lines.map((l) => l.externalLineId);
    const { orderId } = await h.orders.ingestOrder(order({ externalOrderId: "PARTIAL1", items: lines }));
    const byLine = new Map((await h.unitsOf(orderId)).map((u) => [u.orderItem.externalLineId, u.id]));

    for (const lineId of [okA!, okB!]) {
      await h.purchase.purchaseUnit(byLine.get(lineId)!);
      await h.issue(byLine.get(lineId)!);
    }
    expect(h.notifier.sent.map((s) => s.unitId).sort()).toEqual([byLine.get(okA!), byLine.get(okB!)].sort());
    expect((await h.order(orderId)).status).toBe("RECEIVED");
    expect(h.shopee.fulfilment).toHaveLength(0);

    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.purchase.purchaseUnit(byLine.get(bad!)!); // the last unit fails definitively

    expect((await h.unit(byLine.get(bad!)!)).status).toBe("FAILED");
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    expect(h.notifier.sent).toHaveLength(2);
    expect(sortedLineIds(h.shopee.fulfilment)).toEqual([
      { op: "cancelLines", externalOrderId: "PARTIAL1", lines: [{ externalLineId: bad, quantity: 1 }] },
      { op: "ship", externalOrderId: "PARTIAL1", fulfilledLineIds: [okA, okB].sort() },
    ]);
    const cancelled = Object.fromEntries((await h.db.orderItem.findMany({ where: { orderId } })).map((i) => [i.externalLineId, i.cancelledQuantity]));
    expect(cancelled).toEqual({ [okA!]: 0, [okB!]: 0, [bad!]: 1 });
  });

  it("R3.2 a line of 3 with 2 units delivered and 1 failed is shipped, and only the failed quantity is cancelled", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const l = line(h.A, 3);
    const { orderId } = await h.orders.ingestOrder(order({ externalOrderId: "MIXEDLINE", items: [l] }));
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.drain();
    const units = await h.unitsOf(orderId);
    for (const u of units.filter((x) => x.status !== "FAILED")) await h.issue(u.id);

    expect((await h.unitsOf(orderId)).map((u) => u.status).sort()).toEqual(["DELIVERED", "DELIVERED", "FAILED"]);
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    expect(h.shopee.fulfilment).toEqual([
      { op: "cancelLines", externalOrderId: "MIXEDLINE", lines: [{ externalLineId: l.externalLineId, quantity: 1 }] },
      { op: "ship", externalOrderId: "MIXEDLINE", fulfilledLineIds: [l.externalLineId] },
    ]);
  });

  it("R3.1 the marketplace is told exactly once per marketplace order", async () => {
    const orders: Record<Channel, { orderId: string; lineId: string }> = {} as never;
    for (const channel of ["SHOPEE", "LAZADA", "WEBSITE"] as const) {
      const l = line(h.A, 2);
      const { orderId, units } = await h.buy(order({ channel, externalOrderId: `ONCE-${channel}`, items: [l] }));
      for (const u of units) await h.post(h.fake.issueWebhook(await h.currentKey(u.id)).body);
      orders[channel] = { orderId, lineId: l.externalLineId };
    }
    const events = await h.db.inboundEvent.findMany();
    expect(events).toHaveLength(6);

    // every event processed by 3 racing workers, then completion re-checked 5× concurrently, then every webhook replayed
    await Promise.all(events.flatMap((e) => [1, 2, 3].map(() => h.events.process(e.id))));
    await Promise.all(Object.values(orders).flatMap(({ orderId }) => Array.from({ length: 5 }, () => h.delivery.completeOrderIfDone(orderId))));
    for (const e of events) await h.post(e.payload as Record<string, unknown>);
    await h.events.processPending();

    expect(h.notifier.sent).toHaveLength(6);
    expect(h.shopee.fulfilment).toEqual([{ op: "ship", externalOrderId: "ONCE-SHOPEE", fulfilledLineIds: [orders.SHOPEE.lineId] }]);
    expect(h.lazada.fulfilment).toEqual([{ op: "ship", externalOrderId: "ONCE-LAZADA", fulfilledLineIds: [orders.LAZADA.lineId] }]);
    for (const { orderId } of Object.values(orders)) expect((await h.order(orderId)).status).toBe("COMPLETED");
  });

  it("R4.3 a failed buyer notification leaves the unit ISSUED for retry", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { orderId, units } = await h.buy(order({ items: [line(h.A, 1)] }));
    const unit = units[0]!;
    h.notifier.failNext(1);

    await h.post(h.fake.issueWebhook(await h.currentKey(unit.id)).body);
    expect(await h.events.processPending()).toBe(0);
    expect(await h.unit(unit.id)).toMatchObject({ status: "ISSUED", deliveredAt: null });
    expect((await h.unit(unit.id)).qrCode).not.toBeNull();
    expect(h.notifier.sent).toHaveLength(0);
    expect((await h.order(orderId)).status).toBe("RECEIVED");
    expect(h.shopee.fulfilment).toHaveLength(0);
    expect(await h.db.inboundEvent.findMany()).toMatchObject([{ processedAt: null, attempts: 1, lastError: "notifier unavailable" }]);

    expect(await h.events.processPending()).toBe(1); // the inbox retries the event, which re-attempts delivery
    expect(await h.unit(unit.id)).toMatchObject({ status: "DELIVERED", deliveredAt: h.now });
    expect(h.notifier.sent).toHaveLength(1);
    expect((await h.order(orderId)).status).toBe("COMPLETED");
    expect(h.shopee.fulfilment).toHaveLength(1);
  });

  it("R4.3 the delivery sweep delivers an ISSUED unit whose notification failed after reconciliation, never a refund-held one", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { orderId, units } = await h.buy(order({ items: [line(h.A, 2)] }));
    const [unit, held] = units;
    // one unit is issued while a refund request holds it
    await h.db.esimUnit.update({ where: { id: held!.id }, data: { refundHold: true } });
    await h.issue(held!.id);
    expect(await h.unit(held!.id)).toMatchObject({ status: "ISSUED", refundHold: true });

    // the other is recovered by reconciliation while the notifier is down: issued, not delivered, and no event to retry it
    const [attempt] = await h.attemptsOf(unit!.id);
    const info = orderInfoOf(h.fake.issueWebhook(attempt!.idempotencyKey).body);
    h.fake.script("findOrders", [[{ orderNo: info.orderNo, channelOrderNo: attempt!.channelOrderNo, orderStatus: "NOTACTIVE", qrCode: info.qrCode, cardInfo: { iccid: info.iccid } }]]);
    h.advance(31 * MIN);
    h.notifier.failNext(1);
    await h.reconcile.reconcileStaleUnits();
    expect(await h.unit(unit!.id)).toMatchObject({ status: "ISSUED", deliveredAt: null, iccid: info.iccid });
    expect(h.notifier.sent).toHaveLength(0);

    expect(await h.delivery.deliverPending()).toBe(1);
    expect(await h.unit(unit!.id)).toMatchObject({ status: "DELIVERED", deliveredAt: h.now });
    expect(await h.unit(held!.id)).toMatchObject({ status: "ISSUED", deliveredAt: null });
    expect(h.notifier.sent.map((s) => s.unitId)).toEqual([unit!.id]);
    expect(await h.delivery.deliverPending()).toBe(0);
    expect(h.notifier.sent).toHaveLength(1);
    expect((await h.order(orderId)).status).toBe("RECEIVED"); // the held unit is still open
  });

  it("R3.1 a failed ship hands the order back and the completion sweep retries it once", async () => {
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const l = line(h.A, 1);
    const { orderId, units } = await h.buy(order({ externalOrderId: "FULFILRETRY", items: [l] }));
    const ship = h.shopee.ship.bind(h.shopee);
    let outages = 1;
    h.shopee.ship = async (o) => {
      if (outages-- > 0) throw new Error("shopee unavailable");
      return ship(o);
    };

    await h.issue(units[0]!.id);
    expect((await h.unit(units[0]!.id)).status).toBe("DELIVERED");
    expect((await h.order(orderId)).status).toBe("RECEIVED"); // claim given back
    expect(h.shopee.fulfilment).toHaveLength(0);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("SHOPEE cancel/ship failed for order FULFILRETRY"));
    expect(await h.db.inboundEvent.count({ where: { processedAt: null } })).toBe(0);

    // three racing sweeps: one completes the order, the marketplace is told once
    const counts = await Promise.all([1, 2, 3].map(() => h.delivery.completePending()));
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect((await h.order(orderId)).status).toBe("COMPLETED");
    expect(h.shopee.fulfilment).toEqual([{ op: "ship", externalOrderId: "FULFILRETRY", fulfilledLineIds: [l.externalLineId] }]);
    expect(await h.delivery.completePending()).toBe(0);
    expect(h.shopee.fulfilment).toHaveLength(1);
  });

  it("R3.1 an unmapped line is reported as failed so the marketplace cancels it", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {}); // ingest warns about each unmapped SKU
    const mapped = line(h.A, 1);
    const unmapped = line("NO-SUCH-SKU", 2);
    const { orderId, units } = await h.buy(order({ externalOrderId: "UNMAPPED1", items: [mapped, unmapped] }));
    expect(units).toHaveLength(1);
    await h.issue(units[0]!.id);
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    expect(h.shopee.fulfilment).toEqual([
      { op: "cancelLines", externalOrderId: "UNMAPPED1", lines: [{ externalLineId: unmapped.externalLineId, quantity: 2 }] },
      { op: "ship", externalOrderId: "UNMAPPED1", fulfilledLineIds: [mapped.externalLineId] },
    ]);

    // an order with no mapped line buys nothing; the completion sweep still tells the marketplace
    const only = line("NO-SUCH-SKU", 1);
    const { orderId: nothingBought, units: none } = await h.buy(order({ externalOrderId: "UNMAPPED2", items: [only] }));
    expect(none).toHaveLength(0);
    expect(await h.delivery.completePending()).toBe(1);
    expect((await h.order(nothingBought)).status).toBe("PARTIALLY_FAILED");
    expect(h.shopee.fulfilment.slice(2)).toEqual([{ op: "cancelLines", externalOrderId: "UNMAPPED2", lines: [{ externalLineId: only.externalLineId, quantity: 1 }] }]); // nothing to ship
    expect(await h.delivery.completePending()).toBe(0);
  });

  it("R4.1 a cancel is recorded only if the line's cancelledQuantity is still the value read, so it is never counted twice", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {}); // ingest warns about the unmapped SKU
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const only = line("NO-SUCH-SKU", 2);
    const { orderId } = await h.buy(order({ externalOrderId: "RACEDCANCEL", items: [only] }));
    const cancelLines = h.shopee.cancelLines.bind(h.shopee);
    h.shopee.cancelLines = async (o) => {
      // another writer records a cancel of the line between the read and the write (cannot happen while the claim is held)
      await h.db.orderItem.updateMany({ where: { orderId }, data: { cancelledQuantity: 1 } });
      return cancelLines(o);
    };

    expect(await h.delivery.completePending()).toBe(1);
    expect(h.shopee.fulfilment).toEqual([{ op: "cancelLines", externalOrderId: "RACEDCANCEL", lines: [{ externalLineId: only.externalLineId, quantity: 2 }] }]);
    expect((await h.db.orderItem.findFirstOrThrow({ where: { orderId } })).cancelledQuantity).toBe(1); // neither overwritten (2) nor added to (3)
    expect(alert).toHaveBeenCalledWith(expect.stringContaining(`SHOPEE line ${only.externalLineId} of order RACEDCANCEL changed while being cancelled`));
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
  });

  it("R4.3 the console notifier never logs the order token or QR", async () => {
    const logged = (["log", "warn", "error", "debug", "verbose", "fatal"] as const).map((m) => vi.spyOn(Logger.prototype, m).mockImplementation(() => {}));
    const consoleNotifier = new ConsoleNotifier();
    h.notifier.sendEsim = (a) => consoleNotifier.sendEsim(a); // the real stub, fed by a real delivery
    const { orderId, accessToken, units } = await h.buy(order({ items: [line(h.A, 1)] }));
    const { iccid, qrCode } = orderInfoOf(await h.issue(units[0]!.id));
    expect((await h.unit(units[0]!.id)).status).toBe("DELIVERED");

    const output = logged.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" "))).join("\n");
    expect(output).not.toContain(accessToken);
    expect(output).not.toContain(qrCode);
    expect(output).not.toContain("buyer@example.com");
    expect(output).toContain(iccid);
    expect(output).toContain(orderId);
  });
});
