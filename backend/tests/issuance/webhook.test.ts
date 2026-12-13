import { createHash, randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { line, order } from "../support/factories.js";
import { ACK, issuanceHarness, MIN, orderInfoOf, resign, SEC, type CreateRequest } from "./helpers.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

describe("provider webhook", () => {
  const h = issuanceHarness();

  /** One Shopee unit bought and AWAITING_ISSUE, with its current key. */
  async function awaitingUnit(externalOrderId?: string) {
    const l = line(h.A, 1);
    const { orderId, accessToken, units } = await h.buy(order({ ...(externalOrderId ? { externalOrderId } : {}), items: [l] }));
    const unit = units[0]!;
    return { orderId, accessToken, unit, lineId: l.externalLineId, key: await h.currentKey(unit.id) };
  }

  it("P1 replies exactly {code:'0000',msg:'success'} before any outbound call", async () => {
    const { unit, key } = await awaitingUnit();
    const providerCalls = h.fake.calls.length;

    const res = await h.post(h.fake.issueWebhook(key).body);
    expect(res.status).toBe(200);
    expect(res.text).toBe(ACK);
    // stored, nothing processed or sent at reply time
    expect(h.notifier.sent).toHaveLength(0);
    expect(h.fake.calls).toHaveLength(providerCalls);
    expect(h.shopee.fulfilment).toHaveLength(0);
    expect((await h.unit(unit.id)).status).toBe("AWAITING_ISSUE");
    expect(await h.db.inboundEvent.findMany()).toMatchObject([{ source: "PROVIDER", kind: "eventType:1", dedupeKey: `1|${key}|0000`, signatureValid: true, processedAt: null, attempts: 0 }]);

    expect(await h.events.processPending()).toBe(1);
    expect(h.notifier.sent).toHaveLength(1);
  });

  it("P1 replies success for an unknown idempotencyKey and keeps the event", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const res = await h.post(h.fake.issueWebhook(randomUUID()).body);
    expect(res.status).toBe(200);
    expect(res.text).toBe(ACK);

    expect(await h.events.processPending()).toBe(0);
    expect(await h.db.inboundEvent.findMany()).toMatchObject([{ signatureValid: true, processedAt: null, attempts: 1, lastError: "UNKNOWN_KEY" }]);
    expect(h.notifier.sent).toHaveLength(0);

    // later sweeps retry it, at most 10 tries in all
    for (let i = 0; i < 12; i++) await h.events.processPending();
    expect(await h.db.inboundEvent.findMany()).toMatchObject([{ processedAt: null, attempts: 10, lastError: "UNKNOWN_KEY" }]);
  });

  it("P2 an invalid signature gets 401, is stored as invalid and changes nothing", async () => {
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const { orderId, unit, key } = await awaitingUnit();
    const wrongSign = { ...h.fake.issueWebhook(key).body, sign: "0".repeat(32) };
    const tampered = h.fake.issueWebhook(key).body;
    orderInfoOf(tampered).qrCode = "LPA:1$attacker.example$X"; // signed body, content changed afterwards

    for (const body of [wrongSign, tampered]) {
      const res = await h.post(body);
      expect(res.status).toBe(401);
      expect(res.text).toBe('{"code":"4001","msg":"invalid sign"}');
    }
    const stored = await h.db.inboundEvent.findMany({ orderBy: { receivedAt: "asc" } });
    expect(stored.map((e) => e.dedupeKey).sort()).toEqual([`invalid:${sha256(JSON.stringify(wrongSign))}`, `invalid:${sha256(JSON.stringify(tampered))}`].sort());
    expect(stored.every((e) => !e.signatureValid && e.processedAt === null)).toBe(true);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("invalid signature"));

    expect(await h.events.processPending()).toBe(0);
    for (const e of stored) await h.events.process(e.id);
    expect(await h.unit(unit.id)).toMatchObject({ status: "AWAITING_ISSUE", iccid: null, qrCode: null });
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "ACCEPTED" }]);
    expect((await h.order(orderId)).status).toBe("RECEIVED");
    expect(h.notifier.sent).toHaveLength(0);
    expect(await h.db.inboundEvent.count({ where: { processedAt: { not: null } } })).toBe(0);
  });

  it("R3.4 success stores iccid, LPA string and orderNo on the right unit and delivers once", async () => {
    const { orderId, accessToken, units } = await h.buy(order({ items: [line(h.A, 2)] }));
    const [other, target] = units;
    const body = h.fake.issueWebhook(await h.currentKey(target!.id)).body;
    const info = orderInfoOf(body);
    info.latestActivationTime = "2027-02-10T00:00:00Z";

    await h.post(resign(body));
    expect(await h.events.processPending()).toBe(1);

    expect(await h.unit(target!.id)).toMatchObject({
      status: "DELIVERED",
      iccid: info.iccid,
      qrCode: info.qrCode,
      providerOrderNo: info.orderNo,
      latestActivationTime: new Date("2027-02-10T00:00:00Z"),
      issuedAt: h.now,
      deliveredAt: h.now,
    });
    expect(info.qrCode).toMatch(/^LPA:1\$/);
    expect(await h.unit(other!.id)).toMatchObject({ status: "AWAITING_ISSUE", iccid: null, qrCode: null });
    expect(await h.attemptsOf(target!.id)).toMatchObject([{ status: "ACCEPTED", providerOrderNo: info.orderNo }]);
    expect(h.notifier.sent).toEqual([
      { orderId, unitId: target!.id, channel: "SHOPEE", buyer: { email: "buyer@example.com", ref: "buyer-1" }, iccid: info.iccid, orderLink: `${h.config.publicBaseUrl}/?order=${accessToken}` },
    ]);
    expect(JSON.stringify(h.notifier.sent)).not.toContain(info.qrCode);
    expect(await h.db.inboundEvent.findMany()).toMatchObject([{ attempts: 1, lastError: null, processedAt: h.now }]);
  });

  it("R3.4 the same success webhook twice (and 5× concurrently) delivers once", async () => {
    const { orderId, units } = await h.buy(order({ items: [line(h.A, 2)] }));
    const [u1, u2] = units;

    const first = h.fake.issueWebhook(await h.currentKey(u1!.id)).body;
    for (let i = 0; i < 2; i++) expect((await h.post(first)).text).toBe(ACK);
    expect(await h.db.inboundEvent.count()).toBe(1);
    expect(await h.events.processPending()).toBe(1);
    expect((await h.post(first)).text).toBe(ACK); // replay after processing
    expect(await h.events.processPending()).toBe(0);
    expect(h.notifier.sent.map((s) => s.unitId)).toEqual([u1!.id]);

    const second = h.fake.issueWebhook(await h.currentKey(u2!.id)).body;
    const replies = await Promise.all(Array.from({ length: 5 }, () => h.post(second)));
    expect(replies.map((r) => [r.status, r.text])).toEqual(Array(5).fill([200, ACK]));
    expect(await h.db.inboundEvent.count()).toBe(2);
    const ev = await h.db.inboundEvent.findFirstOrThrow({ where: { processedAt: null } });
    await Promise.all(Array.from({ length: 5 }, () => h.events.process(ev.id)));

    expect(h.notifier.sent.map((s) => s.unitId)).toEqual([u1!.id, u2!.id]);
    expect((await h.unit(u2!.id)).status).toBe("DELIVERED");
    expect((await h.order(orderId)).status).toBe("COMPLETED");
    expect(h.shopee.fulfilment).toHaveLength(1);
    expect(await h.db.inboundEvent.count({ where: { processedAt: null } })).toBe(0);
  });

  it("R3.4 a success webhook arriving before the create response is not regressed by it", async () => {
    const { orderId } = await h.orders.ingestOrder(order({ items: [line(h.A, 1)] }));
    const [unit] = await h.unitsOf(orderId);
    const real = h.fake.createOrder.bind(h.fake);
    let orderNo = "";
    h.fake.createOrder = async (r: CreateRequest) => {
      const accepted = await real(r); // the provider took the order...
      if (accepted.kind !== "ACCEPTED") throw new Error("expected the fake to accept");
      orderNo = accepted.orderNo;
      // ...and its success webhook is received and processed while our HTTP call is still open
      expect((await h.post(h.fake.issueWebhook(r.idempotencyKey).body)).text).toBe(ACK);
      expect(await h.events.processPending()).toBe(1);
      expect((await h.unit(unit!.id)).status).toBe("DELIVERED");
      return accepted; // then the create response lands
    };
    expect(await h.drain()).toBe(1);

    const u = await h.unit(unit!.id);
    expect(u).toMatchObject({ status: "DELIVERED", providerOrderNo: orderNo });
    expect(u.iccid).not.toBeNull();
    expect(await h.attemptsOf(unit!.id)).toMatchObject([{ status: "ACCEPTED", providerOrderNo: orderNo, sendCount: 1 }]);
    expect(h.notifier.sent).toHaveLength(1);
    h.advance(60 * MIN);
    expect(await h.drain()).toBe(0);
    expect(await h.reconcile.reconcileStaleUnits()).toBe(0);
    expect((await h.unit(unit!.id)).status).toBe("DELIVERED");
    expect(h.createCalls()).toHaveLength(1);
  });

  it("R3.4 a create response landing after a failure webhook re-queued the unit does not revive the failed attempt", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { orderId } = await h.orders.ingestOrder(order({ items: [line(h.A, 1)] }));
    const [unit] = await h.unitsOf(orderId);
    const real = h.fake.createOrder.bind(h.fake);
    let lateOrderNo = "";
    h.fake.createOrder = async (r: CreateRequest) => {
      h.fake.createOrder = real; // only this call is intercepted
      const accepted = await real(r);
      if (accepted.kind !== "ACCEPTED") throw new Error("expected the fake to accept");
      lateOrderNo = accepted.orderNo;
      // the provider fails the issue (5044) and that webhook is processed while our HTTP call is still open
      expect((await h.post(h.fake.issueWebhook(r.idempotencyKey, { code: "5044" }).body)).text).toBe(ACK);
      expect(await h.events.processPending()).toBe(1);
      return accepted; // then the create response lands, late
    };
    await h.purchase.purchaseUnit(unit!.id);

    expect(lateOrderNo).not.toBe("");
    const [first, second] = await h.attemptsOf(unit!.id);
    expect(first).toMatchObject({ attemptNo: 1, status: "FAILED", errorCode: "5044", providerOrderNo: null });
    expect(second).toMatchObject({ attemptNo: 2, status: "SENT", providerOrderNo: null });
    expect(await h.unit(unit!.id)).toMatchObject({ status: "PENDING", providerOrderNo: null, nextAttemptAt: h.now });

    // attempt 2 goes out with its own key and records its own order number
    expect(await h.drain()).toBe(1);
    expect(h.createCalls().map((c) => c.idempotencyKey)).toEqual([first!.idempotencyKey, second!.idempotencyKey]);
    const u = await h.unit(unit!.id);
    expect(u.status).toBe("AWAITING_ISSUE");
    expect(u.providerOrderNo).not.toBeNull();
    expect(u.providerOrderNo).not.toBe(lateOrderNo);
  });

  it("R3.4 a failure webhook (5044) retries with a new key; after 3 attempts the unit fails; nothing delivered", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { orderId, unit, lineId } = await awaitingUnit("FAIL5044");

    for (let n = 1; n <= 3; n++) {
      await h.post(h.fake.issueWebhook(await h.currentKey(unit.id), { code: "5044" }).body);
      expect(await h.events.processPending()).toBe(1);
      if (n === 3) break;
      expect(await h.unit(unit.id)).toMatchObject({ status: "PENDING", providerOrderNo: null, holdReason: null, nextAttemptAt: h.now });
      expect(await h.attemptsOf(unit.id)).toHaveLength(n + 1);
      expect(await h.drain()).toBe(1); // attempt n+1 goes out at once
      expect((await h.unit(unit.id)).status).toBe("AWAITING_ISSUE");
    }

    const attempts = await h.attemptsOf(unit.id);
    expect(attempts).toMatchObject([1, 2, 3].map((n) => ({ attemptNo: n, status: "FAILED", errorCode: "5044", channelOrderNo: `SHP-FAIL5044-0-0-${n}` })));
    expect(new Set(attempts.map((a) => a.idempotencyKey)).size).toBe(3);
    expect(h.createCalls().map((c) => c.idempotencyKey)).toEqual(attempts.map((a) => a.idempotencyKey));
    expect(await h.unit(unit.id)).toMatchObject({ status: "FAILED", deliveredAt: null });
    expect(h.notifier.sent).toHaveLength(0);
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    expect(h.shopee.fulfilment).toEqual([{ op: "cancelLines", externalOrderId: "FAIL5044", lines: [{ externalLineId: lineId, quantity: 1 }] }]);

    h.advance(60 * MIN);
    expect(await h.drain()).toBe(0);
    expect(h.createCalls()).toHaveLength(3);
  });

  it("P7 a 4010 failure webhook holds the unit 15 minutes with a new key", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const { unit, key } = await awaitingUnit("HOLD4010");
    await h.post(h.fake.issueWebhook(key, { code: "4010" }).body);
    expect(await h.events.processPending()).toBe(1);

    expect(await h.unit(unit.id)).toMatchObject({ status: "PENDING", holdReason: "BALANCE_LOW", providerOrderNo: null, nextAttemptAt: new Date(h.now.getTime() + 15 * MIN) });
    const attempts = await h.attemptsOf(unit.id);
    expect(attempts).toMatchObject([
      { attemptNo: 1, status: "FAILED", errorCode: "4010" },
      { attemptNo: 2, status: "SENT", channelOrderNo: "SHP-HOLD4010-0-0-2" },
    ]);
    expect(attempts[1]!.idempotencyKey).not.toBe(key);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("ALERT provider balance too low (4010)"));

    h.advance(15 * MIN - 1 * SEC);
    expect(await h.drain()).toBe(0); // still held
    h.advance(1 * SEC);
    expect(await h.drain()).toBe(1);
    expect(h.createCalls().map((c) => c.idempotencyKey)).toEqual([key, attempts[1]!.idempotencyKey]);
    expect(await h.unit(unit.id)).toMatchObject({ status: "AWAITING_ISSUE", holdReason: null });
  });

  it("P7 balance holds do not count toward the 3-attempt cap", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const { orderId, unit } = await awaitingUnit();
    const failIssue = async (code: string) => {
      await h.post(h.fake.issueWebhook(await h.currentKey(unit.id), { code }).body);
      expect(await h.events.processPending()).toBe(1);
    };
    const resend = async (wait: number) => {
      h.advance(wait);
      expect(await h.drain()).toBe(1);
      expect((await h.unit(unit.id)).status).toBe("AWAITING_ISSUE");
    };

    // webhook 4010, then a synchronous 4010 on the re-send, then webhook 4010, 5044, 5044: three holds, two issue failures
    await failIssue("4010");
    h.advance(15 * MIN);
    h.fake.script("createOrder", [{ kind: "BALANCE_HOLD", code: "4010" }]);
    expect(await h.drain()).toBe(1);
    expect(await h.unit(unit.id)).toMatchObject({ status: "PENDING", holdReason: "BALANCE_LOW" });
    await resend(15 * MIN);
    await failIssue("4010");
    await resend(15 * MIN);
    await failIssue("5044");
    await resend(0);
    await failIssue("5044");
    await resend(0); // still retrying

    await failIssue("5044"); // the third issue failure reaches the cap
    expect((await h.unit(unit.id)).status).toBe("FAILED");
    expect((await h.attemptsOf(unit.id)).map((a) => [a.attemptNo, a.status, a.errorCode])).toEqual([
      [1, "FAILED", "4010"],
      [2, "FAILED", "4010"],
      [3, "FAILED", "4010"],
      [4, "FAILED", "5044"],
      [5, "FAILED", "5044"],
      [6, "FAILED", "5044"],
    ]);
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    h.advance(60 * MIN);
    expect(await h.drain()).toBe(0);
    expect(h.createCalls()).toHaveLength(6);
  });

  it("R3.4 a non-retryable failure webhook (4013) fails the unit on the first attempt", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { orderId, unit, key } = await awaitingUnit();
    await h.post(h.fake.issueWebhook(key, { code: "4013" }).body);
    expect(await h.events.processPending()).toBe(1);

    expect((await h.unit(unit.id)).status).toBe("FAILED");
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ attemptNo: 1, status: "FAILED", errorCode: "4013" }]);
    expect((await h.order(orderId)).status).toBe("PARTIALLY_FAILED");
    expect(await h.drain()).toBe(0);
  });

  it("R3.4 an event for a superseded attempt only updates that attempt", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const { unit, key: firstKey } = await awaitingUnit();
    await h.post(h.fake.issueWebhook(firstKey, { code: "5044" }).body);
    await h.events.processPending();
    await h.drain(); // attempt 2 accepted
    const secondKey = await h.currentKey(unit.id);
    const before = await h.unit(unit.id);

    // a late success for attempt 1 must not issue attempt 1's eSIM onto the unit
    const late = h.fake.issueWebhook(firstKey).body;
    await h.post(late);
    expect(await h.events.processPending()).toBe(1);
    expect(await h.unit(unit.id)).toMatchObject({ status: "AWAITING_ISSUE", iccid: null, providerOrderNo: before.providerOrderNo });
    expect(await h.attemptsOf(unit.id)).toMatchObject([
      { attemptNo: 1, status: "ACCEPTED", providerOrderNo: orderInfoOf(late).orderNo },
      { attemptNo: 2, status: "ACCEPTED" },
    ]);
    expect(h.notifier.sent).toHaveLength(0);
    // a second eSIM was paid for: an ALERT for the admin (never the QR)
    expect(alert).toHaveBeenCalledWith(expect.stringMatching(/^ALERT .*superseded attempt 1 .*PVFAKE/));
    expect(alert.mock.calls.flat().join(" ")).not.toContain(orderInfoOf(late).qrCode);

    const body = await h.issue(unit.id);
    expect(await h.currentKey(unit.id)).toBe(secondKey);
    expect(await h.unit(unit.id)).toMatchObject({ status: "DELIVERED", iccid: orderInfoOf(body).iccid });
    expect(h.notifier.sent).toHaveLength(1);
  });

  it("R3.4 an older order-status event does not overwrite a newer one", async () => {
    const { unit } = await awaitingUnit();
    await h.issue(unit.id);
    const u = await h.unit(unit.id);
    const status = (orderStatus: string, statusChangeTime: string) =>
      h.fake.statusWebhook({ orderNo: u.providerOrderNo!, iccid: u.iccid!, orderStatus, statusChangeTime }).body;

    await h.post(status("INUSE", "2026-12-12T10:30:00Z"));
    await h.post(status("NOTACTIVE", "2026-12-12T10:00:00Z")); // older, arrives later
    expect(await h.events.processPending()).toBe(2);
    expect(await h.unit(unit.id)).toMatchObject({ providerOrderStatus: "INUSE", providerStatusAt: new Date("2026-12-12T10:30:00Z") });

    await h.post(status("USED", "2026-12-13T08:00:00Z"));
    expect(await h.events.processPending()).toBe(1);
    expect(await h.unit(unit.id)).toMatchObject({ providerOrderStatus: "USED", providerStatusAt: new Date("2026-12-13T08:00:00Z") });
    const keys = (await h.db.inboundEvent.findMany({ where: { kind: "eventType:5" } })).map((e) => e.dedupeKey);
    expect(keys).toHaveLength(3);
    expect(keys).toContain(`5|${u.providerOrderNo}|INUSE|2026-12-12T10:30:00Z`);
  });

  it("R3.4 an older profile-state event does not overwrite a newer one", async () => {
    const { unit } = await awaitingUnit();
    await h.issue(unit.id);
    const { iccid } = await h.unit(unit.id);
    const profile = (state: string, updateTime: string) =>
      resign({ code: "0000", msg: "success", timestamp: updateTime, data: { eventType: 4, businessType: "ESIM", data: [{ iccid, state, installDevice: "iPhone 16 Pro", updateTime }] } });

    await h.post(profile("Enabled", "2026-12-12T09:05:00Z"));
    await h.post(profile("Installed", "2026-12-12T09:00:00Z"));
    expect(await h.events.processPending()).toBe(2);
    expect(await h.unit(unit.id)).toMatchObject({ profileState: "Enabled", profileStateAt: new Date("2026-12-12T09:05:00Z") });
    expect((await h.db.inboundEvent.findMany({ where: { kind: "eventType:4" } })).map((e) => e.dedupeKey).sort()).toEqual(
      [`4|${iccid}|Enabled|2026-12-12T09:05:00Z`, `4|${iccid}|Installed|2026-12-12T09:00:00Z`].sort(),
    );
  });

  it("R4.3 a success webhook for a refunded unit stores the QR but never delivers it", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const { unit, key } = await awaitingUnit();
    // refunded before the eSIM was issued (in the app, RefundsService does this)
    await h.db.esimUnit.update({ where: { id: unit.id }, data: { status: "REFUNDED", refundHold: true } });

    const body = h.fake.issueWebhook(key).body;
    await h.post(body);
    expect(await h.events.processPending()).toBe(1);

    const info = orderInfoOf(body);
    expect(await h.unit(unit.id)).toMatchObject({
      status: "REFUNDED",
      holdReason: "ISSUED_AFTER_REFUND",
      iccid: info.iccid,
      qrCode: info.qrCode,
      providerOrderNo: info.orderNo,
      deliveredAt: null,
    });
    expect(await h.delivery.deliverUnit(unit.id)).toBe("SKIPPED");
    expect(h.notifier.sent).toHaveLength(0);
  });
});

describe("provider webhook with background kicks", () => {
  const h = issuanceHarness({ backgroundKicks: true });

  it("P1 the reply does not wait for processing; the event is processed right after", async () => {
    const { orderId } = await h.orders.ingestOrder(order({ items: [line(h.A, 1)] }));
    const [unit] = await h.unitsOf(orderId);
    await vi.waitFor(async () => expect((await h.unit(unit!.id)).status).toBe("AWAITING_ISSUE"));

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let sendStarted = false;
    const send = h.notifier.sendEsim.bind(h.notifier);
    h.notifier.sendEsim = async (a) => {
      sendStarted = true;
      await gate;
      return send(a);
    };

    const res = await h.post(h.fake.issueWebhook(await h.currentKey(unit!.id)).body);
    expect(res.status).toBe(200);
    expect(res.text).toBe(ACK);
    expect(h.notifier.sent).toHaveLength(0);

    await vi.waitFor(() => expect(sendStarted).toBe(true)); // processing runs after the reply, unprompted
    release();
    await vi.waitFor(async () => expect(await h.db.inboundEvent.count({ where: { processedAt: null } })).toBe(0));
    expect(h.notifier.sent).toHaveLength(1);
    expect((await h.unit(unit!.id)).status).toBe("DELIVERED");
  });
});
