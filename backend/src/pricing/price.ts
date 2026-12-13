import { type Decimal, round2 } from "../common/money.js";

export const defaultPriceMyr = (netPriceUsd: Decimal, cfg: { markup: Decimal; fxUsdMyr: Decimal }): Decimal =>
  round2(netPriceUsd.mul(cfg.markup).mul(cfg.fxUsdMyr));

/** max ≤ maxRatio × min on unrounded Decimals; empty → true. */
export function withinRatio(prices: Decimal[], maxRatio: Decimal): boolean {
  if (prices.length === 0) return true;
  const min = prices.reduce((a, b) => (b.lt(a) ? b : a));
  const max = prices.reduce((a, b) => (b.gt(a) ? b : a));
  return max.lte(min.mul(maxRatio));
}
