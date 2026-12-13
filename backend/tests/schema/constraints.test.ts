import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Prisma } from "../../src/generated/prisma/client.js";
import { createTestApp, type TestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";

async function expectP2002(p: Promise<unknown>, index: string): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  const known = err as Prisma.PrismaClientKnownRequestError;
  expect(known.code).toBe("P2002");
  // the violated constraint must be the named one, not some other unique index
  expect(JSON.stringify(known.meta)).toContain(`\\"${index}\\"`);
}

describe("schema constraints", () => {
  let t: TestApp;
  const db = () => t.db;

  beforeAll(async () => {
    t = await createTestApp();
  });
  afterAll(() => t.close());
  beforeEach(async () => {
    await resetDb(db());
    await db().destination.create({ data: { key: "CN", name: "China", countryCodes: ["CN"] } });
  });

  const product = (productCode: string) => ({
    productCode,
    destinationKey: "CN",
    productType: "DAILY_PACK" as const,
    name: productCode,
    allowanceLabel: "1GB/Day",
    allowanceRank: 1,
    usageDays: 5,
    validityDays: 30,
    netPriceUsd: "1.00",
    raw: {},
    syncedAt: new Date(),
  });

  async function makeListing(title = "China 1GB") {
    return db().listing.create({
      data: { channel: "SHOPEE", destinationKey: "CN", productType: "DAILY_PACK", title, tier1Name: "Data", tier2Name: "Days" },
    });
  }

  const variation = (listingId: string, productCode: string, tier2Value: string, channel: "SHOPEE" | "LAZADA" = "SHOPEE") => ({
    listingId,
    channel,
    productCode,
    tier1Value: "1GB/Day",
    tier2Value,
    priceMyr: "6.00",
  });

  async function makeOrderItem() {
    const order = await db().order.create({
      data: {
        channel: "SHOPEE",
        externalOrderId: `O-${Math.random()}`,
        accessToken: `tok-${Math.random()}`,
        totalPaidMyr: "10.00",
        paidAt: new Date(),
        raw: {},
      },
    });
    const item = await db().orderItem.create({
      data: { orderId: order.id, externalLineId: "L1", productCode: "P1", quantity: 2, unitPriceMyr: "5.00" },
    });
    return { order, item };
  }

  const unit = (orderItemId: string, unitIndex: number) => ({
    orderItemId,
    unitIndex,
    productCode: "P1",
    costUsd: "1.00",
    fxUsdMyr: "4.00000000",
  });

  it("R1.5 a product can be in only one listing per channel", async () => {
    await db().providerProduct.create({ data: product("P1") });
    const a = await makeListing("A");
    const b = await makeListing("B");
    await db().variation.create({ data: variation(a.id, "P1", "5") });
    await expectP2002(db().variation.create({ data: variation(b.id, "P1", "5") }), "Variation_channel_productCode_key");
    // other channel is fine
    const lz = await db().listing.create({
      data: { channel: "LAZADA", destinationKey: "CN", productType: "DAILY_PACK", title: "A", tier1Name: "Data", tier2Name: "Days" },
    });
    await db().variation.create({ data: variation(lz.id, "P1", "5", "LAZADA") });
  });

  it("R1.2 a listing cannot repeat a tier1×tier2 pair", async () => {
    await db().providerProduct.createMany({ data: [product("P1"), product("P2")] });
    const l = await makeListing();
    await db().variation.create({ data: variation(l.id, "P1", "5") });
    await expectP2002(db().variation.create({ data: variation(l.id, "P2", "5") }), "Variation_listingId_tier1Value_tier2Value_key");
  });

  it("R3.3 an external order is stored once per channel", async () => {
    const data = { channel: "SHOPEE" as const, externalOrderId: "X1", totalPaidMyr: "1.00", paidAt: new Date(), raw: {} };
    await db().order.create({ data: { ...data, accessToken: "t1" } });
    await expectP2002(db().order.create({ data: { ...data, accessToken: "t2" } }), "Order_channel_externalOrderId_key");
    await db().order.create({ data: { ...data, channel: "LAZADA", accessToken: "t3" } });
  });

  it("R3.2 an order line has one row per unit index", async () => {
    const { item } = await makeOrderItem();
    await db().esimUnit.create({ data: unit(item.id, 0) });
    await expectP2002(db().esimUnit.create({ data: unit(item.id, 0) }), "EsimUnit_orderItemId_unitIndex_key");
    await db().esimUnit.create({ data: unit(item.id, 1) });
  });

  it("P3 idempotency keys are globally unique", async () => {
    const { item } = await makeOrderItem();
    const u0 = await db().esimUnit.create({ data: unit(item.id, 0) });
    const u1 = await db().esimUnit.create({ data: unit(item.id, 1) });
    await db().purchaseAttempt.create({ data: { unitId: u0.id, attemptNo: 1, idempotencyKey: "K1", channelOrderNo: "C1" } });
    await expectP2002(db().purchaseAttempt.create({ data: { unitId: u1.id, attemptNo: 1, idempotencyKey: "K1", channelOrderNo: "C2" } }), "PurchaseAttempt_idempotencyKey_key");
  });

  it("R4.1 an eSIM unit can be refunded at most once", async () => {
    const { order, item } = await makeOrderItem();
    const u = await db().esimUnit.create({ data: unit(item.id, 0) });
    const mk = (externalRefundId: string) =>
      db().refund.create({
        data: {
          orderId: order.id,
          channel: "SHOPEE",
          externalRefundId,
          status: "REQUESTED",
          refundCase: "BEFORE_ACTIVATION",
          buyerRefundMyr: "5.00",
          requestedAt: new Date(),
          raw: {},
        },
      });
    const r1 = await mk("R1");
    const r2 = await mk("R2");
    await db().refundUnit.create({ data: { refundId: r1.id, unitId: u.id, buyerAmountMyr: "5.00" } });
    await expectP2002(db().refundUnit.create({ data: { refundId: r2.id, unitId: u.id, buyerAmountMyr: "5.00" } }), "RefundUnit_unitId_key");
  });

  it("R3.4 an inbound event is stored once per dedupe key", async () => {
    const data = { source: "PROVIDER" as const, dedupeKey: "D1", kind: "ORDER_STATUS", payload: {}, signatureValid: true };
    await db().inboundEvent.create({ data });
    await expectP2002(db().inboundEvent.create({ data }), "InboundEvent_source_dedupeKey_key");
    await db().inboundEvent.create({ data: { ...data, source: "SHOPEE" } });
  });

  it("R4.2 provider credit keeps null (pending) distinct from 0", async () => {
    const { order, item } = await makeOrderItem();
    const u0 = await db().esimUnit.create({ data: unit(item.id, 0) });
    const u1 = await db().esimUnit.create({ data: unit(item.id, 1) });
    const refund = await db().refund.create({
      data: {
        orderId: order.id,
        channel: "SHOPEE",
        externalRefundId: "R1",
        status: "REQUESTED",
        refundCase: "AFTER_USE",
        buyerRefundMyr: "10.00",
        requestedAt: new Date(),
        raw: {},
      },
    });
    const pending = await db().refundUnit.create({ data: { refundId: refund.id, unitId: u0.id, buyerAmountMyr: "5.00" } });
    const none = await db().refundUnit.create({
      data: { refundId: refund.id, unitId: u1.id, buyerAmountMyr: "5.00", providerCreditUsd: "0" },
    });
    expect((await db().refundUnit.findUniqueOrThrow({ where: { id: pending.id } })).providerCreditUsd).toBeNull();
    const zero = (await db().refundUnit.findUniqueOrThrow({ where: { id: none.id } })).providerCreditUsd;
    expect(zero).not.toBeNull();
    expect(zero!.equals(new Prisma.Decimal("0"))).toBe(true);
  });
});
