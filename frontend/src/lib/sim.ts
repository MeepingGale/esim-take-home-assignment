type Body = Record<string, unknown>;

/** How the Lazada reverse routes answer. */
const reverse = (b: Body) => `Reverse order ${b.reverseOrderId} (${b.requestType}, ${b.reverseStatus}) for ${b.orderId} pushed`;

/** One readable line per simulator action, keyed by the path the console posted to. */
const SUMMARIES: Record<string, (b: Body) => string> = {
  publish: (b) => `${b.published} ${b.channel} listing(s) published`,
  poll: (b) => `${b.channel} poll: ${b.seen} order(s) seen, ${b.failed} failed`,
  "send-bad-signature": (b) => `Bad signature to ${b.target}: HTTP ${b.status}`,
  "shopee/order": (b) => `Shopee order ${b.orderSn} created${b.pushed ? " and pushed" : ", not pushed (only the poll finds it)"}`,
  "shopee/push-again": (b) => `Push for ${b.orderSn} sent again; the inbox drops the duplicate`,
  "shopee/complete": (b) => `${b.orderSn} completed: escrow ${b.escrowAmount} MYR (buyer refunded ${b.refundedMyr} MYR)`,
  "shopee/return": (b) => `Return ${b.returnSn} for ${b.orderSn} pushed`,
  "shopee/cancel": (b) => `Buyer cancel of ${b.orderSn} pushed: accepted only if nothing was delivered`,
  "shopee/cancelled": (b) => `${b.orderSn} cancelled by Shopee`,
  "lazada/order": (b) => `Lazada order ${b.orderId} created with ${(b.orderItemIds as unknown[]).length} item(s)`,
  "lazada/reverse": reverse,
  "lazada/cancel-item": reverse,
  "lazada/settle": (b) => `${b.orderId} settled: ${b.financeRows} finance row(s), ${b.stored} stored`,
  "provider/fail-next": (b) => (b.failNext === null ? "Fail-next cleared" : `The next ${b.count} issue(s) fail with ${b.failNext}`),
  "provider/drop-next-webhook": () => "The next issuance webhook will be dropped",
  "provider/cost-change": (b) => `${b.productCode} cost ${b.previousNetPriceUsd} → ${b.netPriceUsd} USD; Sync catalogue to reprice`,
  "provider/replay-last-webhook": (b) => {
    const refs = [b.orderNo, b.idempotencyKeyTail ? `key …${b.idempotencyKeyTail}` : null].filter(Boolean).join(", ");
    return `Replayed eventType ${b.eventType}${refs ? ` (${refs})` : ""}: HTTP ${b.status}; same dedupe key, so nothing is processed again`;
  },
  "/admin/catalogue/sync": (b) => {
    const titles = (b.violationTitles as string[] | undefined) ?? [];
    const left = titles.length ? `; left unchanged (would break 7×): ${titles.join("; ")}` : "";
    return `Synced ${b.fetched} products: ${b.created} new, ${b.updated} changed, ${b.offSale} off sale, ${b.repriced} variation(s) repriced${left}`;
  },
  "/admin/units/release-holds": (b) => `${b.released} balance hold(s) released: bought at the worker's next tick`,
};

/** A simulator result in words; the raw JSON for anything without a summary. */
export function simSummary(path: string, body: Body): string {
  const summary = SUMMARIES[path];
  return summary ? summary(body) : JSON.stringify(body);
}
