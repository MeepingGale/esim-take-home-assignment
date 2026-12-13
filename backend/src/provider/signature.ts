import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Array rule (the provider API leaves it open): elements are flattened with their index as a path segment
 * (`data.data.0.iccid`); empty arrays contribute nothing; scalars are rendered with String(v).
 * Only eventType 4/5 webhooks contain arrays; issuance (eventType 1) has none.
 */
function flatten(value: unknown, path: string, out: string[]): void {
  if (value === null || value === undefined || value === "") return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => flatten(v, `${path}.${i}`, out));
  } else if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) flatten(v, `${path}.${k}`, out);
  } else {
    out.push(path + String(value));
  }
}

/** The sorted, joined `key+value` string (provider API §7.5 steps 1-4, without the secret). */
export function providerSignBase(body: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(body)) {
    if (k === "sign") continue;
    flatten(v, k, parts);
  }
  return parts.sort().join("");
}

export function signProvider(body: Record<string, unknown>, secret: string): string {
  return createHash("md5").update(secret + providerSignBase(body) + secret).digest("hex");
}

export function verifyProviderSignature(body: Record<string, unknown>, secret: string): boolean {
  const given = body.sign;
  if (typeof given !== "string") return false;
  const a = Buffer.from(given.toLowerCase());
  const b = Buffer.from(signProvider(body, secret));
  return a.length === b.length && timingSafeEqual(a, b);
}
