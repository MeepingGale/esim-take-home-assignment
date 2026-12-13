import { describe, expect, it } from "vitest";
import type { ProviderOrderInfo } from "../../src/provider/client.js";
import { line, order } from "../support/factories.js";
import { issuanceHarness, MIN, orderInfoOf, SEC } from "./helpers.js";

describe("reconciliation", () => {
  const h = issuanceHarness();

  it("R3.4 reconciliation recovers an eSIM whose webhook never arrived", async () => {
    const { orderId, units } = await h.buy(order({ items: [line(h.A, 1)] }));
    const unit = units[0]!;
    const [attempt] = await h.attemptsOf(unit.id);
    const webhook = h.fake.issueWebhook(attempt!.idempotencyKey).body; // built, never sent (yet)
    const info = orderInfoOf(webhook);
    const pending: ProviderOrderInfo = { orderNo: info.orderNo, channelOrderNo: attempt!.channelOrderNo, orderStatus: "NOTACTIVE" };
    const issued: ProviderOrderInfo = { ...pending, qrCode: info.qrCode, cardInfo: { iccid: info.iccid }, latestActivationTime: "2027-02-10T00:00:00Z" };

    h.advance(30 * MIN); // exactly 30 min after the send: not stale yet
    expect(await h.reconcile.reconcileStaleUnits()).toBe(0);
    expect(h.fake.callsTo("findOrders")).toHaveLength(0);

    h.advance(1 * SEC);
    h.fake.script("findOrders", [[pending], [issued]]);
    expect(await h.reconcile.reconcileStaleUnits()).toBe(0); // the provider has no eSIM for it yet
    expect((await h.unit(unit.id)).status).toBe("AWAITING_ISSUE");
    expect(await h.reconcile.reconcileStaleUnits()).toBe(1);
    expect(h.fake.callsTo("findOrders").map((c) => c.args[0])).toEqual([{ channelOrderNo: attempt!.channelOrderNo }, { channelOrderNo: attempt!.channelOrderNo }]);

    expect(await h.unit(unit.id)).toMatchObject({
      status: "DELIVERED",
      providerOrderNo: info.orderNo,
      iccid: info.iccid,
      qrCode: info.qrCode,
      latestActivationTime: new Date("2027-02-10T00:00:00Z"),
      issuedAt: h.now,
    });
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "ACCEPTED", providerOrderNo: info.orderNo }]);
    expect(h.notifier.sent).toMatchObject([{ unitId: unit.id, iccid: info.iccid }]);
    expect((await h.order(orderId)).status).toBe("COMPLETED");
    expect(h.shopee.fulfilment).toHaveLength(1);

    // nothing left to reconcile, and the webhook arriving late delivers nothing new
    expect(await h.reconcile.reconcileStaleUnits()).toBe(0);
    await h.post(webhook);
    expect(await h.events.processPending()).toBe(1);
    expect(h.notifier.sent).toHaveLength(1);
    expect(h.shopee.fulfilment).toHaveLength(1);
  });
});
