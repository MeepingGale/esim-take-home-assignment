import { dec } from "../../src/common/money.js";
import type { Channel } from "../../src/generated/prisma/enums.js";
import type { NormalizedOrder } from "../../src/orders/types.js";
import type { ProviderOrderInfo } from "../../src/provider/client.js";
import { RefundsService } from "../../src/refunds/refunds.service.js";
import type { NormalizedRefund } from "../../src/refunds/types.js";
import { TEST_ADMIN_KEY } from "../support/app.js";
import type { issuanceHarness } from "../issuance/helpers.js";

export type Harness = ReturnType<typeof issuanceHarness>;
export const CHANNELS: Channel[] = ["WEBSITE", "SHOPEE", "LAZADA"];

let seq = 0;

export const refundsOf = (h: Harness) => h.app.get(RefundsService);

/** A refund of `o` (unique externalRefundId unless given); COMPLETED with no lines unless overridden. */
export function refund(o: { channel: Channel; externalOrderId: string }, over: Partial<NormalizedRefund> = {}): NormalizedRefund {
  return { channel: o.channel, externalOrderId: o.externalOrderId, externalRefundId: `RF-${++seq}`, status: "COMPLETED", lines: [], raw: { source: "test" }, ...over };
}

/** One refund line. */
export const refundLine = (externalLineId: string, quantity: number, buyerAmountMyr: string) => ({ externalLineId, quantity, buyerAmountMyr: dec(buyerAmountMyr) });

/** Ingests, buys and delivers every unit through success webhooks. */
export async function deliveredOrder(h: Harness, o: NormalizedOrder) {
  const { orderId, accessToken, units } = await h.buy(o);
  for (const u of units) await h.issue(u.id);
  return { orderId, accessToken, units: await h.unitsOf(orderId) };
}

/** A findOrders answer for a stored unit. */
export function providerInfo(u: { providerOrderNo: string | null; iccid: string | null }, orderStatus: string, profileStatus: string): ProviderOrderInfo[] {
  return [{ orderNo: u.providerOrderNo!, orderStatus, profileStatus, cardInfo: { iccid: u.iccid ?? undefined } }];
}

/** Moves the unit's stored provider order status through a signed eventType-5 webhook. */
export async function setOrderStatus(h: Harness, u: { providerOrderNo: string | null; iccid: string | null }, orderStatus: string) {
  await h.post(h.fake.statusWebhook({ orderNo: u.providerOrderNo!, iccid: u.iccid!, orderStatus, statusChangeTime: "2026-12-12T01:00:00Z" }).body);
  await h.events.processPending();
}

/** The buyer's order view (GET /orders/by-token/:token) body. */
export async function tokenView(h: Harness, token: string) {
  const res = await h.http.get(`/orders/by-token/${token}`).expect(200);
  return res.body as { status: string; units: { id: string; status: string; refundRequested: boolean; iccid?: string; qrCode?: string }[] };
}

export const admin = (h: Harness) => ({
  get: (path: string) => h.http.get(path).set("x-admin-key", TEST_ADMIN_KEY),
  post: (path: string, body: object = {}) => h.http.post(path).set("x-admin-key", TEST_ADMIN_KEY).send(body),
  put: (path: string, body: object) => h.http.put(path).set("x-admin-key", TEST_ADMIN_KEY).send(body),
});

export const refundUnitOf = (h: Harness, unitId: string) => h.db.refundUnit.findUnique({ where: { unitId } });
export const refundsOfOrder = (h: Harness, orderId: string) => h.db.refund.findMany({ where: { orderId }, include: { units: true }, orderBy: { externalRefundId: "asc" } });
