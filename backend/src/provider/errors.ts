import type { CreateOrderResult } from "./client.js";

export class ProviderValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderValidationError";
  }
}

/** The provider answered with a non-"0000" envelope. */
export class ProviderApiError extends Error {
  constructor(
    public code: string,
    public subCode?: string,
    msg?: string,
  ) {
    super(`provider ${code}${subCode ? `/${subCode}` : ""}${msg ? `: ${msg}` : ""}`);
    this.name = "ProviderApiError";
  }
}

/** No usable answer: timeout or network failure. */
export class ProviderTransportError extends Error {
  constructor(public reason: "TIMEOUT" | "NETWORK") {
    super(reason);
    this.name = "ProviderTransportError";
  }
}

const DEFINITIVE = new Set(["1003", "4001", "4009", "4013", "5013"]);

/** Provider API §1 / §5.1. Unknown errors are retried with the same idempotency key (§5.1). */
export function classifyCreateError(e: { code: string; subCode?: string } | "TIMEOUT" | "NETWORK"): CreateOrderResult["kind"] {
  if (typeof e === "string") return "RETRY_SAME_KEY";
  const codes = [e.code, e.subCode];
  if (codes.includes("4010")) return "BALANCE_HOLD";
  if (codes.some((c) => c !== undefined && DEFINITIVE.has(c))) return "DEFINITIVE";
  return "RETRY_SAME_KEY";
}

/** Issue failures (eventType-1 webhook) retried with a new key; only these count toward the purchase attempt cap. */
export const ISSUE_RETRY_CODES = ["5044", "4000"];

/**
 * Failure carried by an eventType-1 webhook: balance too low (4010) is held and retried with a new key outside the attempt
 * cap, like the synchronous 4010; transient provider-side failures get a new key within the cap; the rest are final.
 */
export function classifyIssueFailure(code: string): "BALANCE_HOLD" | "RETRY_NEW_KEY" | "FINAL" {
  if (code === "4010") return "BALANCE_HOLD";
  return ISSUE_RETRY_CODES.includes(code) ? "RETRY_NEW_KEY" : "FINAL";
}
