import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import type { CreateOrderResult } from "../../src/provider/client.js";
import { TEST_ADMIN_KEY } from "../support/app.js";
import { line, order } from "../support/factories.js";
import { ordersHarness, type CreateRequest } from "./helpers.js";

const SEC = 1000;
const MIN = 60 * SEC;
const TIMEOUT: CreateOrderResult = { kind: "RETRY_SAME_KEY", code: "TIMEOUT" };
/** The order number the fake provider gives `key` (the same for every call with that key). */
const orderNoFor = (h: ReturnType<typeof ordersHarness>, key: string) => (h.fake.issueWebhook(key).body.data as { orderInfo: { orderNo: string } }).orderInfo.orderNo;

describe("purchase engine", () => {
  const h = ordersHarness();

  /** Ingests a one-unit order; returns the unit and its first attempt. */
  async function oneUnitOrder(externalOrderId?: string) {
    const { orderId } = await h.orders.ingestOrder(order({ ...(externalOrderId ? { externalOrderId } : {}), items: [line(h.A, 1)] }));
    const [unit] = await h.unitsOf(orderId);
    const [attempt] = await h.attemptsOf(unit!.id);
    return { orderId, unit: unit!, attempt: attempt! };
  }
  const reload = (unitId: string) => h.db.esimUnit.findUniqueOrThrow({ where: { id: unitId } });
  const keysSent = () => h.createCalls().map((c) => c.idempotencyKey);

  it("P3 a timeout is retried with the same key: 2 calls, 1 key, 1 unit", async () => {
    h.fake.script("createOrder", [TIMEOUT]);
    const { unit, attempt } = await oneUnitOrder();
    expect(await h.drain()).toBe(1);

    let u = await reload(unit.id);
    expect(u.status).toBe("PENDING");
    expect(u.nextAttemptAt.getTime() - h.now.getTime()).toBe(5 * SEC);
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "SENT", errorCode: "TIMEOUT", sendCount: 1 }]);
    expect(await h.drain()).toBe(0); // backing off

    h.advance(5 * SEC);
    expect(await h.drain()).toBe(1);
    expect(keysSent()).toEqual([attempt.idempotencyKey, attempt.idempotencyKey]);
    u = await reload(unit.id);
    expect(u.status).toBe("AWAITING_ISSUE");
    expect(u.providerOrderNo).toMatch(/^PVFAKE/);
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "ACCEPTED", providerOrderNo: u.providerOrderNo, sendCount: 2 }]);
    expect(await h.db.esimUnit.count()).toBe(1);
  });

  it("P3 a provider client exception is an unknown outcome: same key, unit pending, sweep continues", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    h.fake.script("createOrder", [new Error("socket hang up")]);
    const first = await oneUnitOrder();
    const second = await oneUnitOrder();
    expect(await h.drain()).toBe(2); // the throw did not abort the sweep

    const [thrown, ok] = h.createCalls()[0]!.idempotencyKey === first.attempt.idempotencyKey ? [first, second] : [second, first];
    expect((await reload(thrown.unit.id)).status).toBe("PENDING");
    expect(await h.attemptsOf(thrown.unit.id)).toMatchObject([{ status: "SENT", errorCode: "CLIENT_ERROR", sendCount: 1 }]);
    expect((await reload(ok.unit.id)).status).toBe("AWAITING_ISSUE");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("socket hang up"));

    h.advance(5 * SEC);
    expect(await h.drain()).toBe(1);
    expect(keysSent().filter((k) => k === thrown.attempt.idempotencyKey)).toHaveLength(2);
    expect((await reload(thrown.unit.id)).status).toBe("AWAITING_ISSUE");
    expect(await h.db.purchaseAttempt.count()).toBe(2);
  });

  it("P3 a timeout result arriving after the success webhook does not regress the unit", async () => {
    const { unit } = await oneUnitOrder();
    const real = h.fake.createOrder.bind(h.fake);
    h.fake.createOrder = async (r: CreateRequest) => {
      const accepted = await real(r); // the provider took the order...
      if (accepted.kind !== "ACCEPTED") throw new Error("expected the fake to accept");
      // ...and its success webhook lands while our HTTP call is still waiting
      await h.db.purchaseAttempt.update({ where: { idempotencyKey: r.idempotencyKey }, data: { status: "ACCEPTED", providerOrderNo: accepted.orderNo } });
      await h.db.esimUnit.update({
        where: { id: unit.id },
        data: { status: "ISSUED", providerOrderNo: accepted.orderNo, iccid: "89852342714020000001", qrCode: "LPA:1$rsp.fake.example$X", issuedAt: h.now },
      });
      return TIMEOUT; // then our call times out
    };
    await h.drain();

    const u = await reload(unit.id);
    expect(u.status).toBe("ISSUED");
    expect(u.iccid).toBe("89852342714020000001");
    expect(u.providerOrderNo).toMatch(/^PVFAKE/);
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "ACCEPTED", providerOrderNo: u.providerOrderNo, errorCode: "TIMEOUT", sendCount: 1 }]);
    h.advance(60 * MIN);
    expect(await h.drain()).toBe(0);
    expect(h.createCalls()).toHaveLength(1);
  });

  it("P4 'still processing' (5000/5000) keeps the unit pending with the same key", async () => {
    h.fake.script("createOrder", [{ kind: "RETRY_SAME_KEY", code: "5000", subCode: "5000" }]);
    const { unit, attempt } = await oneUnitOrder();
    expect(await h.drain()).toBe(1);

    let u = await reload(unit.id);
    expect(u.status).toBe("PENDING");
    expect(u.holdReason).toBeNull();
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "SENT", errorCode: "5000/5000", sendCount: 1 }]);

    h.advance(5 * SEC);
    expect(await h.drain()).toBe(1);
    expect(keysSent()).toEqual([attempt.idempotencyKey, attempt.idempotencyKey]);
    u = await reload(unit.id);
    expect(u.status).toBe("AWAITING_ISSUE");
    expect(await h.db.purchaseAttempt.count()).toBe(1);
  });

  it("P6 an unknown outcome keeps the same key and backs off, flagging NEEDS_REVIEW after 12 sends", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    h.fake.script("createOrder", Array.from({ length: 12 }, () => TIMEOUT));
    const { unit, attempt } = await oneUnitOrder();

    const backoffSec = [5, 10, 20, 40, 80, 160, 320, 640, 900, 900, 900];
    for (const sec of backoffSec) {
      expect(await h.drain()).toBe(1);
      const u = await reload(unit.id);
      expect(u.status).toBe("PENDING");
      expect(u.holdReason).toBeNull();
      expect(u.nextAttemptAt.getTime() - h.now.getTime()).toBe(sec * SEC);
      h.advance(sec * SEC);
    }
    expect(warn).not.toHaveBeenCalled();

    expect(await h.drain()).toBe(1); // 12th send, still unknown
    let u = await reload(unit.id);
    expect(u.status).toBe("PENDING");
    expect(u.holdReason).toBe("NEEDS_REVIEW");
    expect(u.nextAttemptAt.getTime() - h.now.getTime()).toBe(60 * MIN);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(unit.id));
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "SENT", errorCode: "TIMEOUT", sendCount: 12 }]);

    h.advance(60 * MIN - 1);
    expect(await h.drain()).toBe(0);
    h.advance(1);
    expect(await h.drain()).toBe(1); // 13th send is accepted
    expect(keysSent()).toEqual(Array.from({ length: 13 }, () => attempt.idempotencyKey));
    u = await reload(unit.id);
    expect(u.status).toBe("AWAITING_ISSUE");
    expect(u.holdReason).toBeNull();
    expect(await h.db.purchaseAttempt.count()).toBe(1);
  });

  it("P7 4010 holds the unit without failing it, then resumes with a new key", async () => {
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    h.fake.script("createOrder", [{ kind: "BALANCE_HOLD", code: "4010" }]);
    const { unit, attempt } = await oneUnitOrder("HOLD1");
    expect(await h.drain()).toBe(1);

    let u = await reload(unit.id);
    expect(u.status).toBe("PENDING");
    expect(u.holdReason).toBe("BALANCE_LOW");
    expect(u.nextAttemptAt.getTime() - h.now.getTime()).toBe(15 * MIN);
    expect(alert).toHaveBeenCalledWith(expect.stringContaining("4010"));
    let attempts = await h.attemptsOf(unit.id);
    expect(attempts).toMatchObject([
      { attemptNo: 1, status: "FAILED", errorCode: "4010", sendCount: 1 },
      { attemptNo: 2, status: "SENT", sendCount: 0, channelOrderNo: "SHP-HOLD1-0-0-2" },
    ]);
    expect(attempts[1]!.idempotencyKey).not.toBe(attempt.idempotencyKey);

    h.advance(15 * MIN - 1);
    expect(await h.drain()).toBe(0); // still held
    h.advance(1);
    expect(await h.drain()).toBe(1);
    expect(keysSent()).toEqual([attempt.idempotencyKey, attempts[1]!.idempotencyKey]);
    u = await reload(unit.id);
    expect(u.status).toBe("AWAITING_ISSUE");
    expect(u.holdReason).toBeNull();
    attempts = await h.attemptsOf(unit.id);
    expect(attempts.map((a) => a.status)).toEqual(["FAILED", "ACCEPTED"]);
  });

  it("P7 after a top-up an admin releases balance holds: held units are due at once with their new key, nothing else moves", async () => {
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    h.fake.script("createOrder", [{ kind: "BALANCE_HOLD", code: "4010" }]);
    const held = await oneUnitOrder("HOLD2");
    expect(await h.drain()).toBe(1);
    const before = await reload(held.unit.id);
    expect(before).toMatchObject({ status: "PENDING", holdReason: "BALANCE_LOW" });
    // another unit waiting for a different reason (an unknown outcome under review) is not a balance hold
    const review = await oneUnitOrder("REVIEW1");
    await h.db.esimUnit.update({ where: { id: review.unit.id }, data: { holdReason: "NEEDS_REVIEW", nextAttemptAt: new Date(h.now.getTime() + 60 * MIN) } });
    expect(await h.drain()).toBe(0); // both still wait

    const release = (body: object) => h.http.post("/admin/units/release-holds").set("x-admin-key", TEST_ADMIN_KEY).send(body);
    await h.http.post("/admin/units/release-holds").send({}).expect(401);
    await release({ reason: "NEEDS_REVIEW" }).expect(400);
    expect((await release({}).expect(200)).body).toEqual({ released: 1 });
    expect(await reload(held.unit.id)).toMatchObject({ status: "PENDING", holdReason: "BALANCE_LOW", nextAttemptAt: h.now, claimVersion: before.claimVersion });
    expect((await reload(review.unit.id)).nextAttemptAt).toEqual(new Date(h.now.getTime() + 60 * MIN));
    expect((await release({ reason: "BALANCE_LOW" }).expect(200)).body).toEqual({ released: 0 }); // already due

    expect(await h.drain()).toBe(1);
    const attempts = await h.attemptsOf(held.unit.id);
    expect(keysSent()).toEqual([held.attempt.idempotencyKey, attempts[1]!.idempotencyKey]);
    expect(await reload(held.unit.id)).toMatchObject({ status: "AWAITING_ISSUE", holdReason: null });
    expect(attempts.map((a) => a.status)).toEqual(["FAILED", "ACCEPTED"]);
  });

  it("P7 a 4010 for a unit that already has a provider order number opens no new key", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const { unit, attempt } = await oneUnitOrder();
    const real = h.fake.createOrder.bind(h.fake);
    h.fake.createOrder = async (r: CreateRequest) => {
      h.fake.calls.push({ method: "createOrder", args: [r] });
      // an earlier call with this key was accepted while this one was in flight: the unit already holds its order number
      await h.db.esimUnit.update({ where: { id: unit.id }, data: { providerOrderNo: "PVEARLIER" } });
      return { kind: "BALANCE_HOLD", code: "4010" };
    };
    expect(await h.drain()).toBe(1);

    const u = await reload(unit.id);
    expect(u).toMatchObject({ status: "SUBMITTING", holdReason: null, providerOrderNo: "PVEARLIER" });
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ attemptNo: 1, status: "SENT", errorCode: "4010" }]); // not failed: the key is still live
    expect(alert).not.toHaveBeenCalled();

    // the stale sweep re-sends the same key, which the provider answers with the existing order
    h.fake.createOrder = real;
    h.advance(5 * MIN + 1 * SEC);
    expect(await h.drain()).toBe(1);
    expect(keysSent()).toEqual([attempt.idempotencyKey, attempt.idempotencyKey]);
    expect((await reload(unit.id)).status).toBe("AWAITING_ISSUE");
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ attemptNo: 1, status: "ACCEPTED" }]);
    expect(await h.db.purchaseAttempt.count()).toBe(1);
  });

  it("P7 a definitive error (4013) fails the unit and does not retry", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    const { unit } = await oneUnitOrder();
    expect(await h.drain()).toBe(1);

    expect((await reload(unit.id)).status).toBe("FAILED");
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ status: "FAILED", errorCode: "4013", sendCount: 1 }]);
    h.advance(24 * 60 * MIN);
    expect(await h.drain()).toBe(0);
    expect(h.createCalls()).toHaveLength(1);
    expect(await h.db.purchaseAttempt.count()).toBe(1);
  });

  it("P3 a unit stuck in SUBMITTING after a crash is resent with the same key", async () => {
    const { unit, attempt } = await oneUnitOrder();
    const real = h.fake.createOrder.bind(h.fake);
    // the process dies mid-call: the request may have reached the provider, the result never comes back
    h.fake.createOrder = (r: CreateRequest) => {
      h.fake.calls.push({ method: "createOrder", args: [r] });
      return new Promise<never>(() => {});
    };
    void h.purchase.purchaseUnit(unit.id);
    await vi.waitFor(() => expect(h.createCalls()).toHaveLength(1));
    expect((await reload(unit.id)).status).toBe("SUBMITTING");
    h.fake.createOrder = real;

    h.advance(1 * MIN);
    expect(await h.drain()).toBe(0); // not stale yet
    expect(h.createCalls()).toHaveLength(1);

    h.advance(4 * MIN + 1 * SEC); // 5 min 1 s after the claim
    expect(await h.drain()).toBe(1);
    expect(keysSent()).toEqual([attempt.idempotencyKey, attempt.idempotencyKey]);
    expect((await reload(unit.id)).status).toBe("AWAITING_ISSUE");
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ attemptNo: 1, status: "ACCEPTED", sendCount: 2 }]);
  });

  // Call 1 is still out when the unit is re-claimed and the same key re-sent; call 1's 4010 then arrives late.
  // `supersede` makes the re-claim and returns the re-claiming work, which ends once the re-send (held open) is released.
  it.each([
    {
      how: "stale sweep, 5 min later",
      sameInstant: false,
      supersede: async () => {
        h.advance(5 * MIN + 1 * SEC);
        return { reclaimed: h.purchase.runPurchaseSweep() };
      },
    },
    {
      how: "re-queued, re-claimed same instant",
      sameInstant: true,
      supersede: async (unitId: string) => {
        // stands in for any other path that re-queues a SUBMITTING unit; the frozen clock gives the re-claim the same claimedAt
        await h.db.esimUnit.update({ where: { id: unitId }, data: { status: "PENDING" } });
        return { reclaimed: h.purchase.purchaseUnit(unitId) };
      },
    },
  ])("P3 a late 4010 from a superseded claim opens no new key ($how): one key ever sent", async ({ sameInstant, supersede }) => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const { unit, attempt } = await oneUnitOrder();
    const real = h.fake.createOrder.bind(h.fake);
    let releaseResend!: () => void;
    const resendMayFinish = new Promise<void>((resolve) => (releaseResend = resolve));
    let resendInFlight = false;
    let first!: Awaited<ReturnType<typeof reload>>;
    let reclaimed!: Promise<unknown>;
    h.fake.createOrder = async (r: CreateRequest) => {
      if (h.createCalls().length === 0) {
        h.fake.calls.push({ method: "createOrder", args: [r] });
        first = await reload(unit.id);
        ({ reclaimed } = await supersede(unit.id));
        await vi.waitFor(() => expect(resendInFlight).toBe(true));
        return { kind: "BALANCE_HOLD", code: "4010" }; // call 1's result arrives while the re-send is still in flight
      }
      resendInFlight = true;
      await resendMayFinish;
      return real(r);
    };

    await h.purchase.purchaseUnit(unit.id);
    // the late 4010 belongs to a superseded claim: the unit stays with the re-send, no attempt #2, no new key
    const u = await reload(unit.id);
    expect(u.status).toBe("SUBMITTING");
    expect([first.claimVersion, u.claimVersion]).toEqual([1, 2]);
    expect(u.claimedAt!.getTime() === first.claimedAt!.getTime()).toBe(sameInstant);
    expect(await h.attemptsOf(unit.id)).toHaveLength(1);
    expect(alert).not.toHaveBeenCalled();

    releaseResend();
    await reclaimed;
    expect((await reload(unit.id)).status).toBe("AWAITING_ISSUE");
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ attemptNo: 1, status: "ACCEPTED", sendCount: 2 }]);
    h.advance(15 * MIN);
    expect(await h.drain()).toBe(0);
    expect(keysSent()).toEqual([attempt.idempotencyKey, attempt.idempotencyKey]);
    expect(await h.db.purchaseAttempt.count()).toBe(1);
  });

  // The same race for the other results: call 1 is still out when the unit is re-queued and re-claimed (same instant, so only
  // claimVersion tells the claims apart) and the same key re-sent; call 1's result then arrives while the re-send is in flight.
  it.each([
    { kind: "ACCEPTED", late: (key: string, h: ReturnType<typeof ordersHarness>) => ({ kind: "ACCEPTED" as const, orderNo: orderNoFor(h, key) }) },
    { kind: "RETRY_SAME_KEY", late: () => TIMEOUT },
    { kind: "DEFINITIVE", late: () => ({ kind: "DEFINITIVE" as const, code: "4013" }) },
  ])("P3 a late $kind from a superseded claim leaves the unit to the claim that holds it", async ({ kind, late }) => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    const alert = vi.spyOn(Logger.prototype, "error").mockImplementation(() => {});
    const { unit, attempt } = await oneUnitOrder();
    const real = h.fake.createOrder.bind(h.fake);
    let releaseResend!: () => void;
    const resendMayFinish = new Promise<void>((resolve) => (releaseResend = resolve));
    let resendInFlight = false;
    let first!: Awaited<ReturnType<typeof reload>>;
    let reclaimed!: Promise<unknown>;
    h.fake.createOrder = async (r: CreateRequest) => {
      if (h.createCalls().length === 0) {
        h.fake.calls.push({ method: "createOrder", args: [r] });
        first = await reload(unit.id);
        await h.db.esimUnit.update({ where: { id: unit.id }, data: { status: "PENDING" } }); // re-queued …
        reclaimed = h.purchase.purchaseUnit(unit.id); // … and claimed again at the same instant
        await vi.waitFor(() => expect(resendInFlight).toBe(true));
        return late(r.idempotencyKey, h);
      }
      resendInFlight = true;
      await resendMayFinish;
      return real(r);
    };

    await h.purchase.purchaseUnit(unit.id);
    // the late result belongs to claim 1: the unit stays with claim 2 (SUBMITTING, its version, no hold, no reschedule)
    const u = await reload(unit.id);
    expect([first.claimVersion, u.claimVersion]).toEqual([1, 2]);
    expect(u).toMatchObject({ status: "SUBMITTING", holdReason: null, nextAttemptAt: first.nextAttemptAt, claimedAt: first.claimedAt });
    const attempts = await h.attemptsOf(unit.id);
    expect(attempts).toHaveLength(1); // no new key
    if (kind === "ACCEPTED") {
      // the same key's order number is recorded (on the attempt, and on the unit that has none): it is the re-send's order too
      expect(attempts[0]).toMatchObject({ status: "ACCEPTED", providerOrderNo: orderNoFor(h, attempt.idempotencyKey) });
      expect(u.providerOrderNo).toBe(orderNoFor(h, attempt.idempotencyKey));
    } else {
      // the error is noted, but the attempt is not failed: the claim that holds the unit may still get it accepted
      expect(attempts[0]).toMatchObject({ status: "SENT", errorCode: kind === "DEFINITIVE" ? "4013" : "TIMEOUT" });
      expect(u.providerOrderNo).toBeNull();
    }
    expect(await h.db.refund.count()).toBe(0); // no provider-failure refund
    expect(alert).not.toHaveBeenCalled();

    releaseResend();
    await reclaimed;
    expect(await reload(unit.id)).toMatchObject({ status: "AWAITING_ISSUE", providerOrderNo: orderNoFor(h, attempt.idempotencyKey) });
    expect(await h.attemptsOf(unit.id)).toMatchObject([{ attemptNo: 1, status: "ACCEPTED", sendCount: 2 }]);
    expect(keysSent()).toEqual([attempt.idempotencyKey, attempt.idempotencyKey]);
    expect(await h.db.refund.count()).toBe(0);
  });
});
