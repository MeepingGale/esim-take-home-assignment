import { createHmac, timingSafeEqual } from "node:crypto";

const hmac = (key: string, data: string | Buffer) => createHmac("sha256", key).update(data);

/** Open Platform API signature: params (except `sign`) sorted by name, `key+value` concatenated, prefixed with the API path, HMAC-SHA256(app_secret), UPPERCASE hex. */
export function lazadaSign(apiPath: string, params: Record<string, string | undefined>, secret: string): string {
  const base = Object.keys(params)
    .filter((k) => k !== "sign" && params[k] !== undefined)
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join("");
  return hmac(secret, `${apiPath}${base}`).digest("hex").toUpperCase();
}

/** What the platform sends as `Authorization` on a push (the simulator signs with it): hex HMAC-SHA256(app_secret, app_key + raw body). */
export const signLazadaPush = (rawBody: Buffer | string, cfg: { appKey: string; appSecret: string }): string => hmac(cfg.appSecret, cfg.appKey).update(rawBody).digest("hex");

/** Push check: `Authorization` = hex HMAC-SHA256(app_secret, app_key + raw body bytes), compared case-insensitively and in constant time. */
export function verifyLazadaPush(rawBody: Buffer, authHeader: string, cfg: { appKey: string; appSecret: string }): boolean {
  if (!cfg.appSecret) return false; // an unset secret must not turn into a forgeable empty-key HMAC
  const expected = Buffer.from(signLazadaPush(rawBody, cfg));
  const given = Buffer.from(authHeader.trim().toLowerCase());
  return given.length === expected.length && timingSafeEqual(given, expected);
}
