import { ApiError } from "../api";

export type BadgeLevel = "ok" | "warn" | "over" | "none";

/** Ratio is the server's 4 dp string; it is a quotient, not money, so a float compare is fine for colouring only. */
export function ratioBadge(ratio: string, max: string | null): { label: string; level: BadgeLevel } {
  const r = Number(ratio);
  const shown = `${r.toFixed(2)}x`;
  if (max === null) return { label: `${shown} (no limit)`, level: "none" };
  const m = Number(max);
  return { label: `${shown} of ${m}x`, level: r > m ? "over" : r >= m * 0.8 ? "warn" : "ok" };
}

/** `CODE {details}` for API errors, so the reason sits next to the control that caused it. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) return e.details === undefined || e.details === null ? e.error : `${e.error} ${JSON.stringify(e.details)}`;
  return e instanceof Error ? e.message : String(e);
}

/** A rejected override in words: SHOPEE_PRICE_RATIO details carry the listing's would-be lowest and highest price. */
export function overrideErrorText(e: unknown): string {
  const d = e instanceof ApiError && e.error === "SHOPEE_PRICE_RATIO" ? (e.details as { min?: string; max?: string } | undefined) : undefined;
  return d?.min && d.max ? `Shopee limit: highest ÷ lowest must be ≤ 7× (would be ${d.max} ÷ ${d.min})` : errorText(e);
}

/** Body for POST /admin/refunds/:id/complete: one entry per unit, the typed amount or else the unit price (the default). Strings only; the server validates. */
export function buyerAmountsPayload(units: { unitId: string; paidMyr: string }[], typed: Record<string, string>): { unitId: string; amountMyr: string }[] {
  return units.map((u) => ({ unitId: u.unitId, amountMyr: (typed[u.unitId] ?? "").trim() || u.paidMyr }));
}

/** A refund unit's provider credit: null is pending (not asked yet), "0.00" is a recorded nothing; an eSIM never bought has none to ask for. */
export function creditText(providerCreditUsd: string | null, issued = true): string {
  if (providerCreditUsd === null) return issued ? "pending" : "n/a (not bought)";
  return /^0+(\.0+)?$/.test(providerCreditUsd) ? `${providerCreditUsd} USD (nothing back)` : `${providerCreditUsd} USD`; // a string test: money never becomes a JS number
}

export interface UsageAtRefund {
  unitStatus: string;
  orderStatus: string | null;
  profileStatus: string | null;
  source: string;
}

/** The provider usage a refund was classified with (`RefundUnit.usageAtRefund`). */
export function usageText(u: UsageAtRefund | null): string {
  if (!u) return "-";
  if (!u.orderStatus) return `${u.unitStatus}, no provider status (${u.source})`;
  return `${u.orderStatus}${u.profileStatus ? ` / ${u.profileStatus}` : ""} (${u.source})`;
}

/** What the admin sees of a replayed POST /shop/checkout: the HTTP status, order id and created flag; never the access token. */
export function replayView(status: number, body: { orderId: string; created: boolean; accessToken?: string }): { status: number; orderId: string; created: boolean } {
  return { status, orderId: body.orderId, created: body.created };
}

/**
 * A unit's holds, shown only while they still keep the eSIM from purchase or delivery: a REFUNDED or FAILED unit is never
 * bought or delivered again (it keeps only the ISSUED_AFTER_REFUND note).
 */
export function holdText(u: { status: string; holdReason: string | null; refundHold: boolean }): string {
  const open = u.status !== "REFUNDED" && u.status !== "FAILED";
  const reason = open || u.holdReason === "ISSUED_AFTER_REFUND" ? u.holdReason : null;
  return [reason, open && u.refundHold ? "refund hold" : null].filter(Boolean).join(", ") || "-";
}

const REVENUE_SOURCES: Record<string, string> = {
  "shopee.escrow_amount_after_adjustment": "Shopee escrow",
  "lazada.finance.transaction_details": "Lazada finance",
};

/** Where an order's revenue comes from (the API's `revenueSource` key), in words. */
export function revenueSourceText(source: string, final: boolean): string {
  if (source === "website.paid_minus_refunds_and_gateway_fee") return "Website: paid − refunds − gateway fee";
  if (source.endsWith(".provisional_paid_minus_refunds")) return "Provisional: paid − refunds";
  const label = REVENUE_SOURCES[source];
  return label ? `${label} (${final ? "final" : "not final yet"})` : source;
}

/** The API's 4-dp ratio ("0.3750") as a percent ("37.50%"), by moving the decimal point: string operations only. */
export function percentText(ratio: string): string {
  const m = /^(\d+)\.(\d\d)(\d\d)$/.exec(ratio);
  return m ? `${`${m[1]}${m[2]}`.replace(/^0+(?=\d)/, "")}.${m[3]}%` : ratio;
}
