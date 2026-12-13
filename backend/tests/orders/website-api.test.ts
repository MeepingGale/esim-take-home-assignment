import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { APP_CONFIG } from "../../src/common/tokens.js";
import { PurchaseService } from "../../src/orders/purchase.service.js";
import { drain } from "../support/factories.js";
import { TEST_WEBSITE_KEY, createTestApp } from "../support/app.js";
import { resetDb } from "../support/db.js";
import { runSeed } from "../../prisma/seed.js";
import { FakeProvider } from "../support/fake-provider.js";
import type { TestApp } from "../support/app.js";

describe("website order API", () => {
  let t: TestApp;
  let fake: FakeProvider;
  let codes: string[];

  beforeEach(async () => {
    await t?.close();
    fake = new FakeProvider();
    t = await createTestApp({ provider: fake });
    await resetDb(t.db);
    await runSeed(t.db);
    const vs = await t.db.variation.findMany({ where: { channel: "WEBSITE", listing: { status: "LIVE" }, product: { onSale: true } }, orderBy: { productCode: "asc" }, take: 2 });
    codes = vs.map((v) => v.productCode);
  });
  afterAll(() => t?.close());

  const post = (b: unknown) => t.http.post("/orders").set("x-website-key", TEST_WEBSITE_KEY).send(b as object);
  const body = (over: Record<string, unknown> = {}) => ({
    externalOrderId: "WEB-1",
    buyer: { email: "buyer@example.com", name: "Bea" },
    items: [{ productCode: codes[0], quantity: 2 }],
    paidAt: "2026-12-12T01:00:00Z",
    ...over,
  });

  it("R3.1 places a website order and returns 201 with an access token", async () => {
    const res = await post(body({ items: [{ productCode: codes[0], quantity: 2 }, { productCode: codes[1], quantity: 1 }] }));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ created: true });
    expect(res.body.accessToken.length).toBeGreaterThan(30);
    const order = await t.db.order.findUniqueOrThrow({ where: { id: res.body.orderId }, include: { items: true } });
    expect(order.channel).toBe("WEBSITE");
    expect(order.items).toHaveLength(2);
    expect(await t.db.esimUnit.count()).toBe(3);
    const v = await t.db.variation.findMany({ where: { channel: "WEBSITE", productCode: { in: codes } } });
    const p = (c: string) => v.find((x) => x.productCode === c)!.priceMyr;
    expect(order.totalPaidMyr.toString()).toBe(p(codes[0]!).times(2).plus(p(codes[1]!)).toFixed(2));
  });

  it("R3.3 the same externalOrderId twice returns the same order with 200 and buys nothing extra", async () => {
    const a = await post(body());
    const b = await post(body());
    expect(a.status).toBe(201);
    expect(b.status).toBe(200);
    expect(b.body).toEqual({ orderId: a.body.orderId, accessToken: a.body.accessToken, created: false });
    expect(await t.db.order.count()).toBe(1);
    await drain(t.app.get(PurchaseService));
    expect(fake.callsTo("createOrder")).toHaveLength(2);
  });

  it("R3.3 a replay with identical payload returns the same order and token", async () => {
    const a = await post(body());
    const b = await post(body({ buyer: { email: "BUYER@example.com" }, paidAt: "2026-12-12T02:00:00Z" }));
    expect(b.status).toBe(200);
    expect(b.body).toEqual({ orderId: a.body.orderId, accessToken: a.body.accessToken, created: false });
  });

  it("R3.3 a replay with a different email or items is 409 without the token and buys nothing", async () => {
    const a = await post(body());
    for (const over of [{ buyer: { email: "other@example.com" } }, { items: [{ productCode: codes[1], quantity: 5 }] }, { items: [{ productCode: codes[0], quantity: 3 }] }]) {
      const b = await post(body(over));
      expect(b.status).toBe(409);
      expect(b.body).toEqual({ error: "IDEMPOTENCY_CONFLICT" });
      expect(JSON.stringify(b.body)).not.toContain(a.body.accessToken);
    }
    expect(await t.db.orderItem.count()).toBe(1);
    expect(await t.db.esimUnit.count()).toBe(2);
  });

  it("R3.1 POST /orders without the website key is 401", async () => {
    expect((await t.http.post("/orders").send(body())).status).toBe(401);
    expect((await t.http.post("/orders").set("x-website-key", "wrong").send(body())).status).toBe(401);
    expect(await t.db.order.count()).toBe(0);
  });

  it("R3.1 mock checkout places an order when enabled and is 404 when disabled", async () => {
    const { paidAt: _p, ...b } = body({ externalOrderId: "CHK-1" });
    const res = await t.http.post("/shop/checkout").send({ ...b, paidAt: "2000-01-01T00:00:00Z" });
    expect(res.status).toBe(201);
    const order = await t.db.order.findUniqueOrThrow({ where: { id: res.body.orderId } });
    expect(order.paidAt.getFullYear()).toBeGreaterThan(2020);
    expect(order.channel).toBe("WEBSITE");
    await t.close();
    t = await createTestApp({ provider: fake, mockCheckout: false });
    expect((await t.http.post("/shop/checkout").send(b)).status).toBe(404);
  });

  it("R3.1 rejects unknown productCode, quantity 0 or 11, and a missing email with 400", async () => {
    const bad = [
      body({ items: [{ productCode: "NOPE", quantity: 1 }] }),
      body({ items: [{ productCode: codes[0], quantity: 0 }] }),
      body({ items: [{ productCode: codes[0], quantity: 11 }] }),
      body({ buyer: { name: "x" } }),
      body({ items: [] }),
    ];
    for (const b of bad) {
      const res = await post(b);
      expect(res.status).toBe(400);
    }
    expect((await post(bad[3])).body.error).toBe("VALIDATION");
    expect(await t.db.order.count()).toBe(0);
  });

  it("R3.1 rejects a product that is not on sale or only in a draft website listing with 400", async () => {
    await t.db.providerProduct.update({ where: { productCode: codes[0]! }, data: { onSale: false } });
    expect((await post(body())).status).toBe(400);
    await t.db.providerProduct.update({ where: { productCode: codes[0]! }, data: { onSale: true } });
    await t.db.listing.updateMany({ where: { variations: { some: { channel: "WEBSITE", productCode: codes[0]! } } }, data: { status: "DRAFT" } });
    expect((await post(body())).status).toBe(400);
  });

  it("R2.2 charges the website price even if the client sends a price", async () => {
    const res = await post(body({ totalPaidMyr: "0.01", items: [{ productCode: codes[0], quantity: 2, unitPriceMyr: "0.01", priceMyr: "0.01" }] }));
    expect(res.status).toBe(201);
    const v = await t.db.variation.findUniqueOrThrow({ where: { channel_productCode: { channel: "WEBSITE", productCode: codes[0]! } } });
    const order = await t.db.order.findUniqueOrThrow({ where: { id: res.body.orderId }, include: { items: true } });
    expect(order.items[0]!.unitPriceMyr.toString()).toBe(v.priceMyr.toString());
    expect(order.totalPaidMyr.toString()).toBe(v.priceMyr.times(2).toFixed(2));
  });

  async function seedDelivered() {
    const res = await post(body({ items: [{ productCode: codes[0], quantity: 2 }] }));
    const units = await t.db.esimUnit.findMany({ where: { orderItem: { orderId: res.body.orderId } }, orderBy: { unitIndex: "asc" } });
    await t.db.esimUnit.update({ where: { id: units[0]!.id }, data: { status: "DELIVERED", iccid: "89000000000000000001", qrCode: "LPA:1$rsp.example$AAAAAAABC123", refundHold: false } });
    await t.db.esimUnit.update({ where: { id: units[1]!.id }, data: { status: "DELIVERED", iccid: "89000000000000000002", qrCode: "LPA:1$rsp.example$SECRETXYZ789", refundHold: true } });
    return { ...res.body, units };
  }

  it("R4.3 the token view hides the QR of a refunded unit and shows the others", async () => {
    const o = await seedDelivered();
    const res = await t.http.get(`/orders/by-token/${o.accessToken}`);
    expect(res.status).toBe(200);
    const [u1, u2] = res.body.units;
    expect(u1).toMatchObject({ status: "DELIVERED", iccid: "89000000000000000001", qrCode: "LPA:1$rsp.example$AAAAAAABC123" });
    expect(u2.status).toBe("DELIVERED");
    expect(u2).not.toHaveProperty("qrCode");
    expect(u2).not.toHaveProperty("iccid");
    expect(JSON.stringify(res.body)).not.toContain("SECRETXYZ789");
    expect(res.body.items[0]).toMatchObject({ productCode: codes[0], quantity: 2 });
  });

  it("R4.3 the token view flags units with a pending or completed refund", async () => {
    const o = await seedDelivered();
    const res = await t.http.get(`/orders/by-token/${o.accessToken}`);
    expect(res.body.units.map((u: { refundRequested: boolean }) => u.refundRequested)).toEqual([false, true]);
  });

  it("R4.3 the token view shows no QR for units that are not delivered", async () => {
    const o = await post(body({ items: [{ productCode: codes[0], quantity: 1 }] }));
    await t.db.esimUnit.updateMany({ data: { status: "ISSUED", iccid: "89000000000000000009", qrCode: "LPA:1$x$SECRET" } });
    const res = await t.http.get(`/orders/by-token/${o.body.accessToken}`);
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect(JSON.stringify(res.body)).not.toContain("89000000000000000009");
  });

  it("R4.3 admin order view masks QR codes; /admin/orders without the key is 401", async () => {
    const o = await seedDelivered();
    expect((await t.http.get("/admin/orders")).status).toBe(401);
    expect((await t.http.get(`/admin/orders/${o.orderId}`)).status).toBe(401);
    const key = { "x-admin-key": t.app.get(APP_CONFIG).adminApiKey };
    const detail = await t.http.get(`/admin/orders/${o.orderId}`).set(key);
    expect(detail.status).toBe(200);
    expect(detail.body.units.map((u: { qrCode: string }) => u.qrCode)).toEqual(["…ABC123", "…XYZ789"]);
    expect(JSON.stringify(detail.body)).not.toContain(o.accessToken);
    expect(typeof detail.body.totalPaidMyr).toBe("string");

    const list = await t.http.get("/admin/orders?channel=WEBSITE&status=RECEIVED").set(key);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(o.accessToken);
    expect((await t.http.get("/admin/orders?channel=SHOPEE").set(key)).body).toHaveLength(0);
    expect((await t.http.get("/admin/orders?channel=BOGUS").set(key)).status).toBe(400);
  });

  it("R4.1 the token view names the channel and lists eSIMs in line order, numbered like the admin detail", async () => {
    const many = (await t.db.variation.findMany({ where: { channel: "WEBSITE", listing: { status: "LIVE" }, product: { onSale: true } }, orderBy: { productCode: "asc" }, take: 11 })).map((v) => v.productCode);
    const placed = await post(body({ items: many.map((productCode) => ({ productCode, quantity: 1 })) })).expect(201); // lines "1" … "11"
    const buyer = (await t.http.get(`/orders/by-token/${placed.body.accessToken}`).expect(200)).body as { channel: string; units: { id: string }[] };
    const admin = (await t.http.get(`/admin/orders/${placed.body.orderId}`).set("x-admin-key", t.app.get(APP_CONFIG).adminApiKey).expect(200)).body as { units: { id: string; productCode: string }[] };
    expect(buyer.channel).toBe("WEBSITE"); // the shop page offers "Request refund" only for website orders
    expect(admin.units.map((u) => u.productCode)).toEqual(many); // line 10 after line 9, not after line 1
    expect(buyer.units.map((u) => u.id)).toEqual(admin.units.map((u) => u.id));
  });

  it("R4.2 the buyer's order view names each line's plan, shows the amount refunded per refunded eSIM, and gives money with 2 decimals", async () => {
    const o = await seedDelivered();
    const [u1, u2] = o.units as { id: string }[];
    await t.db.order.update({ where: { id: o.orderId }, data: { totalPaidMyr: "6.60" } });
    await t.db.orderItem.updateMany({ where: { orderId: o.orderId }, data: { unitPriceMyr: "3.30" } });
    await t.db.esimUnit.update({ where: { id: u2!.id }, data: { status: "REFUNDED", costUsd: "1.20" } });
    await t.db.refund.create({
      data: {
        orderId: o.orderId,
        channel: "WEBSITE",
        externalRefundId: "WR-SHOWN",
        status: "COMPLETED",
        refundCase: "BEFORE_ACTIVATION",
        buyerRefundMyr: "2.50",
        requestedAt: new Date(),
        raw: {},
        units: { create: [{ unitId: u2!.id, buyerAmountMyr: "2.50" }] },
      },
    });
    const v = await t.db.variation.findUniqueOrThrow({ where: { channel_productCode: { channel: "WEBSITE", productCode: codes[0]! } }, include: { listing: true } });

    const res = await t.http.get(`/orders/by-token/${o.accessToken}`).expect(200);
    expect(res.body).toMatchObject({ totalPaidMyr: "6.60", items: [{ productCode: codes[0], unitPriceMyr: "3.30", plan: { title: v.listing.title, data: v.tier1Value, days: v.tier2Value } }] });
    expect(res.body.units.map((u: { id: string; refundedMyr: string | null }) => [u.id, u.refundedMyr])).toEqual([
      [u1!.id, null],
      [u2!.id, "2.50"],
    ]);
    const detail = await t.http.get(`/admin/orders/${o.orderId}`).set("x-admin-key", t.app.get(APP_CONFIG).adminApiKey).expect(200);
    expect(detail.body).toMatchObject({ totalPaidMyr: "6.60", items: [{ unitPriceMyr: "3.30" }] });
    expect(detail.body.units.find((u: { id: string }) => u.id === u2!.id).costUsd).toBe("1.20");
  });

  it("R4.3 an unknown order token is 404", async () => {
    expect((await t.http.get("/orders/by-token/does-not-exist")).status).toBe(404);
  });
});
