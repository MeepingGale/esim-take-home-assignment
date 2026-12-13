/**
 * Walks the brief's scenarios against the RUNNING stack over HTTP only (it never loads Nest modules):
 *
 *   docker compose up -d --build
 *   cd backend && ADMIN_API_KEY=<the value in docker-compose.yml> npm run demo
 *
 * API_URL defaults to http://localhost:8080/api (nginx in front of the api). The stack must run with
 * PROVIDER_MODE=mock, MARKETPLACE_MODE=mock, SIMULATOR_ENABLED=true and MOCK_CHECKOUT_ENABLED=true (compose does).
 * Every run uses fresh order and refund ids, so it can be repeated against the same database.
 */
import { randomUUID } from "node:crypto";

const API = (process.env.API_URL ?? "http://localhost:8080/api").replace(/\/+$/, "");
const ADMIN_KEY = process.env.ADMIN_API_KEY ?? "";
const RUN = Date.now().toString(36);
const BUYER = { email: "demo.buyer@example.com", name: "Demo Buyer" };
const WAIT_MS = 90_000;

type Unit = { id: string; status: string; iccid?: string | null; qrCode?: string | null; deliveredAt?: string | null; refundRequested?: boolean };
type Placed = { orderId: string; accessToken: string; created: boolean };
type TokenView = { id: string; status: string; units: Unit[] };
type AdminOrder = { id: string; channel: string; externalOrderId: string; status: string; units: Unit[] };
type RefundView = { id: string; externalOrderId: string; status: string; refundCase: string; buyerRefundMyr: string; units: { id: string; unitId: string; buyerAmountMyr: string; providerCreditUsd: string | null }[] };
type Profit = { revenueMyr: string; revenueSource: string; revenueFinal: boolean; esimCostMyr: string; providerCreditsMyr: string; providerCreditsPending: number; buyerRefundsMyr: string; profitMyr: string; fxNote: string };
type ShopListing = { destinationKey: string; productType: string; variations: { productCode: string; tier1Value: string; tier2Value: string; priceMyr: string }[] };
type AdminListing = { id: string; title: string; status: string; ratio: string; variations: { id: string; productCode: string; priceMyr: string }[] };
type Report = { rows: { dayMyt: string; channel: string; destinationKey: string; orders: number; unitsOrdered: number; unitsSold: number; unitsFailed: number; unitsRefunded: number; refundRate: string; revenueMyr: string; costMyr: string; creditsMyr: string; profitMyr: string; provisional: boolean }[]; totals: Record<string, unknown> };

class HttpError extends Error {
  constructor(readonly status: number, readonly body: unknown, what: string) {
    super(`${what} → HTTP ${status} ${JSON.stringify(body)}`);
  }
}

async function call<T>(method: string, path: string, body?: unknown, opts: { admin?: boolean } = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(opts.admin ? { "x-admin-key": ADMIN_KEY } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const parsed: unknown = text ? JSON.parse(text) : null;
  if (!res.ok) throw new HttpError(res.status, parsed, `${method} ${path}`);
  return { status: res.status, body: parsed as T };
}
const admin = <T>(method: string, path: string, body?: unknown) => call<T>(method, path, body, { admin: true }).then((r) => r.body);

/** Polls until `probe` returns a value (not undefined), or fails after WAIT_MS. */
async function waitFor<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > until) throw new Error(`timed out after ${WAIT_MS / 1000} s waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

let stepNo = 0;
const step = (title: string) => console.log(`\n== ${++stepNo}. ${title}`);
const say = (line: string) => console.log(`   ${line}`);
/** The LPA string is a secret: the demo prints only its last 6 characters, like the admin views. */
const mask = (qr?: string | null) => (qr ? `…${qr.slice(-6)}` : "hidden");
const units = (us: Unit[]) => us.map((u) => `${u.status}${u.refundRequested && u.status !== "REFUNDED" ? " (refund requested)" : ""} QR ${mask(u.qrCode)}`).join(" | ");
const profitLine = (p: Profit) =>
  `profit ${p.profitMyr} MYR = revenue ${p.revenueMyr} (${p.revenueSource}${p.revenueFinal ? ", final" : ", provisional"}) − eSIM cost ${p.esimCostMyr} + provider credits ${p.providerCreditsMyr}` +
  `${p.providerCreditsPending ? ` (${p.providerCreditsPending} pending)` : ""}; buyer refunds ${p.buyerRefundsMyr}`;
const check = (ok: boolean, what: string) => {
  if (!ok) throw new Error(`check failed: ${what}`);
  say(`ok: ${what}`);
};

const adminOrder = async (channel: string, externalOrderId: string): Promise<AdminOrder[]> =>
  (await admin<AdminOrder[]>("GET", `/admin/orders?channel=${channel}`)).filter((o) => o.externalOrderId === externalOrderId);
const settledOrder = (channel: string, externalOrderId: string, statuses = ["COMPLETED"]) =>
  waitFor(`${channel} order ${externalOrderId} to reach ${statuses.join("/")}`, async () => {
    const [o] = await adminOrder(channel, externalOrderId);
    return o && statuses.includes(o.status) ? o : undefined;
  });
const finalProfit = (orderId: string) =>
  waitFor(`final revenue for order ${orderId}`, async () => {
    const p = await admin<Profit>("GET", `/admin/orders/${orderId}/profit`);
    return p.revenueFinal ? p : undefined;
  });

async function main(): Promise<void> {
  if (ADMIN_KEY.length < 16) {
    console.error("ADMIN_API_KEY is required: use the value from docker-compose.yml, e.g. ADMIN_API_KEY=… npm run demo");
    process.exit(2);
  }
  console.log(`eSIM hub demo against ${API} (run ${RUN})`);
  await call("GET", "/health");

  // The China 5GB / 30 days data plan: 31.44 MYR at the default price (cost 5.24 USD × 1.5 × 4.00).
  const shop = (await call<ShopListing[]>("GET", "/shop/listings")).body;
  const plan = shop.find((l) => l.destinationKey === "CN" && l.productType === "DATA_PACK")?.variations.find((v) => v.tier1Value === "5GB" && v.tier2Value === "30");
  const cheap = shop.find((l) => l.destinationKey === "TH" && l.productType === "DAILY_PACK")?.variations.find((v) => v.tier1Value === "1GB/Day" && v.tier2Value === "1");
  if (!plan || !cheap) throw new Error("seed data missing: expected the CN 5GB/30 days plan and the TH 1GB/Day 1 day pass on the website");

  // ---- website ----
  step(`Website order (mock checkout): 3 × ${plan.productCode} at ${plan.priceMyr} MYR`);
  const checkout = { externalOrderId: `demo-${RUN}-web`, buyer: BUYER, items: [{ productCode: plan.productCode, quantity: 3 }] };
  const placed = await call<Placed>("POST", "/shop/checkout", checkout);
  say(`HTTP ${placed.status}, created=${placed.body.created}, order ${placed.body.orderId}`);
  const token = placed.body.accessToken;
  const delivered = await waitFor("3 delivered eSIMs", async () => {
    const v = (await call<TokenView>("GET", `/orders/by-token/${token}`)).body;
    return v.status === "COMPLETED" && v.units.length === 3 && v.units.every((u) => u.status === "DELIVERED") ? v : undefined;
  });
  say(`buyer view: order ${delivered.status}; ${units(delivered.units)}`);
  check(new Set(delivered.units.map((u) => u.iccid)).size === 3, "one provider purchase (one ICCID) per unit");

  step("The same order arrives again (idempotent replay)");
  const replay = await call<Placed>("POST", "/shop/checkout", checkout);
  say(`HTTP ${replay.status}, created=${replay.body.created}, order ${replay.body.orderId}`);
  check(replay.body.orderId === placed.body.orderId && !replay.body.created, "same order, nothing new created");
  const [afterReplay] = await adminOrder("WEBSITE", checkout.externalOrderId);
  check(afterReplay?.units.length === 3, "still 3 units: no second purchase");

  step("The provider re-sends its last webhook (byte-identical)");
  const before = afterReplay!.units.map((u) => `${u.id}:${u.deliveredAt}`).sort().join(",");
  const resent = await admin<{ status: number }>("POST", "/admin/simulate/provider/replay-last-webhook");
  say(`our webhook answered HTTP ${resent.status}`);
  await new Promise((r) => setTimeout(r, 2000));
  const [afterWebhook] = await adminOrder("WEBSITE", checkout.externalOrderId);
  check(afterWebhook!.units.map((u) => `${u.id}:${u.deliveredAt}`).sort().join(",") === before, "no unit delivered again (deliveredAt unchanged)");

  step("The buyer asks to refund 1 of the 3 eSIMs; an admin completes it with 20.00 MYR; the provider credits 2.00 USD");
  const target = delivered.units[0]!;
  const requested = await call<{ refundId: string; created: boolean }>("POST", `/orders/by-token/${token}/refund-requests`, { externalRefundId: randomUUID(), unitIds: [target.id] });
  say(`refund ${requested.body.refundId} requested (HTTP ${requested.status})`);
  const held = (await call<TokenView>("GET", `/orders/by-token/${token}`)).body;
  say(`buyer view while pending: ${units(held.units)}`);
  const completed = await admin<RefundView>("POST", `/admin/refunds/${requested.body.refundId}/complete`, { buyerAmounts: [{ unitId: target.id, amountMyr: "20.00" }] });
  say(`refund ${completed.status}, case ${completed.refundCase}, buyer got ${completed.buyerRefundMyr} MYR`);
  const credited = await admin<{ providerCreditUsd: string | null }>("PUT", `/admin/refund-units/${completed.units[0]!.id}/provider-credit`, { amountUsd: "2.00" });
  say(`provider credit recorded: ${credited.providerCreditUsd} USD`);
  const after = (await call<TokenView>("GET", `/orders/by-token/${token}`)).body;
  say(`buyer view: ${units(after.units)}`);
  check(after.units.filter((u) => u.qrCode).length === 2 && !after.units.find((u) => u.id === target.id)?.qrCode, "the refunded eSIM is hidden, the other 2 stay visible");
  const webProfit = await admin<Profit>("GET", `/admin/orders/${placed.body.orderId}/profit`);
  say(profitLine(webProfit));
  say(webProfit.fxNote);

  // ---- Shopee ----
  step(`Shopee: publish listings, then an order for 2 × ${plan.productCode}, pushed twice`);
  const published = await admin<{ published: number }>("POST", "/admin/simulate/publish", { channel: "SHOPEE" });
  say(`${published.published} Shopee listing(s) published now (0 = already live from an earlier run)`);
  const { orderSn } = await admin<{ orderSn: string }>("POST", "/admin/simulate/shopee/order", { productCode: plan.productCode, quantity: 2 });
  await admin("POST", "/admin/simulate/shopee/push-again", { orderSn });
  say(`order ${orderSn} pushed, then the identical push again`);
  const shopee = await settledOrder("SHOPEE", orderSn);
  check((await adminOrder("SHOPEE", orderSn)).length === 1 && shopee.units.length === 2, `one order with 2 units (${shopee.status})`);
  say(`before settlement: ${profitLine(await admin<Profit>("GET", `/admin/orders/${shopee.id}/profit`))}`);
  const escrow = await admin<{ escrowAmount: string }>("POST", "/admin/simulate/shopee/complete", { orderSn });
  say(`order completed on Shopee; escrow_amount_after_adjustment ${escrow.escrowAmount} MYR`);
  say(`after settlement: ${profitLine(await finalProfit(shopee.id))}`);

  // ---- Lazada ----
  step(`Lazada: an order for 3 × ${plan.productCode} (arrives as 3 order items)`);
  const lazada = await admin<{ orderId: string; orderItemIds: string[] }>("POST", "/admin/simulate/lazada/order", { productCode: plan.productCode, quantity: 3 });
  const lzd = await settledOrder("LAZADA", lazada.orderId);
  check(lzd.units.length === 3, `3 units delivered (${lzd.status})`);
  const settled = await admin<{ financeRows: number; stored: number }>("POST", "/admin/simulate/lazada/settle", { orderId: lazada.orderId });
  say(`finance transactions: ${settled.financeRows} rows (item price credit, commission, payment fee per item)`);
  say(`after settlement: ${profitLine(await finalProfit(lzd.id))}`);

  // ---- provider failure ----
  step(`Provider failure: the next 3 issue events fail with 5044; website order for 1 × ${cheap.productCode}`);
  await admin("POST", "/admin/simulate/provider/fail-next", { code: "5044", count: 3 });
  const failing = { externalOrderId: `demo-${RUN}-fail`, buyer: BUYER, items: [{ productCode: cheap.productCode, quantity: 1 }] };
  const failed = (await call<Placed>("POST", "/shop/checkout", failing)).body;
  const failedOrder = await settledOrder("WEBSITE", failing.externalOrderId, ["PARTIALLY_FAILED", "CANCELLED"]);
  say(`order ${failedOrder.status}; unit ${failedOrder.units.map((u) => u.status).join(", ")} (each failure retried with a new key, at most 3 attempts: D6)`);
  const pf = (await admin<RefundView[]>("GET", "/admin/refunds")).find((r) => r.externalOrderId === failing.externalOrderId);
  check(pf?.refundCase === "PROVIDER_FAILURE", `automatic ${pf?.refundCase} refund: buyer ${pf?.buyerRefundMyr} MYR, provider credit ${pf?.units[0]?.providerCreditUsd} USD`);
  say(profitLine(await admin<Profit>("GET", `/admin/orders/${failed.orderId}/profit`)));

  // ---- pricing ----
  step("Shopee price override that breaks the 7× rule is rejected");
  const [listing] = await admin<AdminListing[]>("GET", "/admin/listings?channel=SHOPEE");
  const top = listing!.variations[0]!; // 9999.00 is far above 7 × any Shopee listing's cheapest price
  try {
    await admin("PUT", `/admin/variations/${top.id}/price`, { priceMyr: "9999.00" });
    throw new Error("the override was accepted");
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    say(`"${listing!.title}" ${top.productCode} → 9999.00: HTTP ${e.status} ${JSON.stringify(e.body)}`);
    check(e.status === 422, "rejected, price unchanged");
  }

  // ---- report ----
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10); // Asia/Kuala_Lumpur is UTC+8
  step(`Profit report for ${today} (MYT) by channel × destination`);
  const report = await admin<Report>("GET", `/admin/reports/profit?from=${today}&to=${today}`);
  console.table(report.rows.map(({ dayMyt: _d, ...r }) => r));
  say(`totals: ${JSON.stringify(report.totals)}`);
  console.log("\nDemo finished.");
}

main().catch((e: unknown) => {
  console.error(`\nDemo failed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
