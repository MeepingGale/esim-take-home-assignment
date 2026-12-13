import { describe, expect, it } from "vitest";
import { dec } from "../../src/common/money.js";
import type { Channel } from "../../src/generated/prisma/enums.js";
import { ProfitService } from "../../src/profit/profit.service.js";
import { upsertSettlementLines } from "../../src/orders/settlement.js";
import { TEST_ADMIN_KEY } from "../support/app.js";
import { line, order } from "../support/factories.js";
import { issuanceHarness } from "../issuance/helpers.js";
import { deliveredOrder, refund, refundLine, refundsOf } from "../refunds/helpers.js";

describe("profit per order", () => {
  const h = issuanceHarness();
  const profit = (orderId: string) => h.app.get(ProfitService).computeOrderProfit(orderId);

  /** A delivered 3-unit order at 31.44 each (total 94.32) whose units cost 5.24 USD at FX 4.00. */
  async function threeUnits(channel: Channel) {
    const l = line(h.A, 3, "31.44");
    const o = order({ channel, items: [l] });
    const d = await deliveredOrder(h, o);
    await h.db.esimUnit.updateMany({ where: { id: { in: d.units.map((u) => u.id) } }, data: { costUsd: "5.24", fxUsdMyr: "4.00" } });
    return { o, l, ...d };
  }
  const settle = (o: { channel: Channel; externalOrderId: string }, source: "SHOPEE_ESCROW" | "LAZADA_FINANCE", ref: string, amount: string, final: boolean) =>
    upsertSettlementLines(h.db, [{ channel: o.channel as "SHOPEE" | "LAZADA", externalOrderId: o.externalOrderId, source, externalRef: ref, feeName: "x", amountMyr: dec(amount), final, raw: {} }]);

  it("R5.1 website: 3 units at 31.44, cost 5.24 USD @4.00, 1 refunded before activation with full credit", async () => {
    const { o, l, units } = await threeUnits("WEBSITE");
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "31.44")] }));
    const ru = await h.db.refundUnit.findFirstOrThrow({ where: { refundId } });
    await refundsOf(h).recordProviderCredit(ru.id, "5.24", "ops");
    expect(units).toHaveLength(3);
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    const p = await profit(orderId);
    // revenue 94.32 − 31.44 = 62.88; cost 3 × 20.96 = 62.88; credit 20.96 → profit 20.96
    expect(p).toMatchObject({ channel: "WEBSITE", currency: "MYR", revenueMyr: "62.88", esimCostMyr: "62.88", providerCreditsMyr: "20.96", buyerRefundsMyr: "31.44", profitMyr: "20.96", revenueFinal: true, providerCreditsPending: 0, revenueSource: "website.paid_minus_refunds_and_gateway_fee" });
    expect(p.fxNote).toContain("4.00000000");
    const res = await h.http.get(`/admin/orders/${orderId}/profit`).set("x-admin-key", TEST_ADMIN_KEY).expect(200);
    expect(res.body.profitMyr).toBe("20.96");
    await h.http.get(`/admin/orders/${orderId}/profit`).expect(401);
    await h.http.get(`/admin/orders/00000000-0000-4000-8000-000000000000/profit`).set("x-admin-key", TEST_ADMIN_KEY).expect(404);
  });

  it("R5.1 at FX 4.37 each figure is rounded to the cent first, so revenue − cost + credits equals the profit shown", async () => {
    const l = line(h.A, 1, "10.00");
    const o = order({ channel: "SHOPEE", items: [l] });
    const { orderId, units } = await deliveredOrder(h, o);
    await h.db.esimUnit.update({ where: { id: units[0]!.id }, data: { costUsd: "1.20", fxUsdMyr: "4.37" } });
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "4.13")] }));
    const ru = await h.db.refundUnit.findFirstOrThrow({ where: { refundId } });
    await refundsOf(h).recordProviderCredit(ru.id, "0.80", "ops");
    await settle(o, "SHOPEE_ESCROW", "E1", "5.87", true);
    // cost 1.20 × 4.37 = 5.244 → 5.24; credit 0.80 × 4.37 = 3.496 → 3.50; 5.87 − 5.24 + 3.50 = 4.13 (unrounded: 4.122)
    const p = await profit(orderId);
    expect(p).toMatchObject({ revenueMyr: "5.87", esimCostMyr: "5.24", providerCreditsMyr: "3.50", profitMyr: "4.13" });
    expect(p.fxNote).toContain("4.37000000");
  });

  it("R5.1 website gateway fee is a fraction of the amount paid", async () => {
    const { o } = await threeUnits("WEBSITE");
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    Object.assign(h.config, { websiteGatewayFeePct: dec("0.03") });
    expect((await profit(orderId)).revenueMyr).toBe("91.49"); // 94.32 − 2.8296
  });

  it("R5.1 shopee: uses escrow_amount_after_adjustment and does not subtract refunds again", async () => {
    const { o, l } = await threeUnits("SHOPEE");
    await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "31.44")] }));
    await settle(o, "SHOPEE_ESCROW", "E1", "55.00", true);
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    expect(await profit(orderId)).toMatchObject({ revenueMyr: "55.00", revenueSource: "shopee.escrow_amount_after_adjustment", revenueFinal: true, buyerRefundsMyr: "31.44", esimCostMyr: "62.88", providerCreditsMyr: "0.00", providerCreditsPending: 1, profitMyr: "-7.88" });
  });

  it("R5.1 lazada: sums finance rows including reversal lines", async () => {
    const { o } = await threeUnits("LAZADA");
    await settle(o, "LAZADA_FINANCE", "F1", "94.32", true);
    await settle(o, "LAZADA_FINANCE", "F2", "-9.43", true);
    await settle(o, "LAZADA_FINANCE", "F3", "-31.44", false);
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    expect(await profit(orderId)).toMatchObject({ revenueMyr: "53.45", revenueSource: "lazada.finance.transaction_details", revenueFinal: false, profitMyr: "-9.43" });
  });

  it("R5.1 provisional revenue before settlement is flagged not final", async () => {
    const { o, l } = await threeUnits("SHOPEE");
    await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "31.44")] }));
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    expect(await profit(orderId)).toMatchObject({ revenueMyr: "62.88", revenueSource: "shopee.provisional_paid_minus_refunds", revenueFinal: false });
  });

  it("R5.1 a never-issued unit costs nothing", async () => {
    const l = line(h.A, 2, "10.00");
    const o = order({ channel: "WEBSITE", items: [l] });
    const { orderId, units } = await h.buy(o);
    await h.issue(units[0]!.id); // the second unit stays AWAITING_ISSUE
    await h.db.esimUnit.updateMany({ where: { id: { in: units.map((u) => u.id) } }, data: { costUsd: "5.00", fxUsdMyr: "4.00" } });
    expect(await profit(orderId)).toMatchObject({ esimCostMyr: "20.00", revenueMyr: "20.00", profitMyr: "0.00" });
  });

  it("R4.2 pending provider credit is excluded and counted; 0 credit is included", async () => {
    const { o, l } = await threeUnits("WEBSITE");
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 2, "62.88")] }));
    const [a, b] = await h.db.refundUnit.findMany({ where: { refundId }, orderBy: { id: "asc" } });
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    expect(await profit(orderId)).toMatchObject({ providerCreditsMyr: "0.00", providerCreditsPending: 2 });
    await refundsOf(h).recordProviderCredit(a!.id, "0", "ops");
    expect(await profit(orderId)).toMatchObject({ providerCreditsMyr: "0.00", providerCreditsPending: 1 });
    await refundsOf(h).recordProviderCredit(b!.id, "1.00", "ops");
    expect(await profit(orderId)).toMatchObject({ providerCreditsMyr: "4.00", providerCreditsPending: 0 });
  });

  it("R5.1 credits convert at the unit's snapshotted FX, not today's config", async () => {
    const { o, l, units } = await threeUnits("WEBSITE");
    const { refundId } = await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l.externalLineId, 1, "31.44")] }));
    const ru = await h.db.refundUnit.findFirstOrThrow({ where: { refundId } });
    await h.db.esimUnit.update({ where: { id: ru.unitId }, data: { fxUsdMyr: "4.50" } });
    await refundsOf(h).recordProviderCredit(ru.id, "5.24", "ops");
    await h.db.pricingConfig.update({ where: { id: 1 }, data: { fxUsdMyr: "9.99" } });
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    const p = await profit(orderId);
    expect(units).toHaveLength(3);
    expect(p).toMatchObject({ providerCreditsMyr: "23.58", esimCostMyr: "65.50" }); // 5.24×4.5 = 23.58; 2×20.96 + 23.58
    expect(p.fxNote).toContain("per-unit");
  });

  it("R5.1 a REQUESTED (not completed) refund does not reduce revenue", async () => {
    const { o, l } = await threeUnits("WEBSITE");
    await refundsOf(h).requestRefund(refund(o, { status: "REQUESTED", lines: [refundLine(l.externalLineId, 1, "31.44")] }));
    const orderId = (await h.db.order.findFirstOrThrow({ where: { externalOrderId: o.externalOrderId } })).id;
    expect(await profit(orderId)).toMatchObject({ buyerRefundsMyr: "0.00", revenueMyr: "94.32", esimCostMyr: "62.88", profitMyr: "31.44" });
  });

  it("R5.1 a unit issued after its refund (ISSUED_AFTER_REFUND) still costs money", async () => {
    const l = line(h.A, 1, "25.00");
    const o = order({ channel: "WEBSITE", items: [l] });
    const { orderId, units } = await h.buy(o);
    const u = units[0]!;
    await refundsOf(h).requestRefund(refund(o, { unitIds: [u.id] }));
    await h.db.esimUnit.update({ where: { id: u.id }, data: { costUsd: "5.00", fxUsdMyr: "4.00" } });
    expect((await profit(orderId)).esimCostMyr).toBe("0.00"); // never issued yet
    await h.issue(u.id);
    expect(await h.unit(u.id)).toMatchObject({ status: "REFUNDED", holdReason: "ISSUED_AFTER_REFUND" });
    expect(await profit(orderId)).toMatchObject({ esimCostMyr: "20.00", revenueMyr: "0.00", buyerRefundsMyr: "25.00" });
  });

  it("R5.1 shopee provisional revenue: an absorbed provider-failure refund is not subtracted twice", async () => {
    const [l1, l2] = [line(h.A, 1, "30.00"), line(h.B, 1, "25.00")];
    const o = order({ channel: "SHOPEE", items: [l1, l2] });
    const { orderId } = await h.orders.ingestOrder(o);
    const byLine = new Map((await h.unitsOf(orderId)).map((u) => [u.orderItem.externalLineId, u.id]));
    h.fake.script("createOrder", [{ kind: "DEFINITIVE", code: "4013" }]);
    await h.purchase.purchaseUnit(byLine.get(l1.externalLineId)!); // fails for good: PROVIDER_FAILURE refund of 30.00
    await h.purchase.purchaseUnit(byLine.get(l2.externalLineId)!);
    await h.issue(byLine.get(l2.externalLineId)!);
    // the marketplace refund for the failed line is absorbed into that refund, replacing its figure
    await refundsOf(h).requestRefund(refund(o, { lines: [refundLine(l1.externalLineId, 1, "29.50")] }));
    expect(await profit(orderId)).toMatchObject({ buyerRefundsMyr: "29.50", revenueMyr: "25.50", revenueSource: "shopee.provisional_paid_minus_refunds", revenueFinal: false });
  });
});
