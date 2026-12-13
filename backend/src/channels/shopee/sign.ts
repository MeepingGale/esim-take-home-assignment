import { createHmac, timingSafeEqual } from "node:crypto";

export type ShopeeSignConfig = { partnerId: string; partnerKey: string; shopId: string };

const hmac = (key: string, data: string | Buffer) => createHmac("sha256", key).update(data).digest("hex");

/**
 * Open Platform v2 request signature: hex HMAC-SHA256(partner_key, partner_id + api_path + timestamp [+ access_token + shop_id]).
 * With an access token this is a shop API call (token and shop id included); without, a public API call.
 */
export function shopeeSign(path: string, ts: number, cfg: ShopeeSignConfig, accessToken?: string): string {
  const base = `${cfg.partnerId}${path}${ts}`;
  return hmac(cfg.partnerKey, accessToken === undefined ? base : `${base}${accessToken}${cfg.shopId}`);
}

/** What the platform sends as `Authorization` on a push (the simulator signs with it): hex HMAC-SHA256(partner_key, push_url + "|" + raw body). */
export const signShopeePush = (rawBody: Buffer | string, cfg: { partnerKey: string; pushUrl: string }): string => hmac(cfg.partnerKey, Buffer.concat([Buffer.from(`${cfg.pushUrl}|`), Buffer.from(rawBody)]));

/** Push check: `Authorization` = hex HMAC-SHA256(partner_key, push_url + "|" + raw body bytes), compared in constant time. */
export function verifyShopeePush(rawBody: Buffer, authHeader: string, cfg: { partnerKey: string; pushUrl: string }): boolean {
  if (!cfg.partnerKey) return false; // an unset key must not turn into a forgeable empty-key HMAC
  const expected = Buffer.from(signShopeePush(rawBody, cfg));
  const given = Buffer.from(authHeader.trim().toLowerCase());
  return given.length === expected.length && timingSafeEqual(given, expected);
}
