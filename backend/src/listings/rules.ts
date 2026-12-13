import { dec, type Decimal } from "../common/money.js";
import type { Channel } from "../generated/prisma/enums.js";

/**
 * Per-channel listing limits (brief, requirement 1). Every listing has exactly two variation tiers:
 * Data (allowance) × Days. `topTier`: "separate" never puts Unlimited / 100GB/Day in a listing with
 * lower tiers; "prefer-separate" allows it but ranks partitions that avoid it first.
 */
export type ChannelRules = {
  channel: Channel;
  maxSkus: number | null;
  maxRatio: Decimal | null;
  maxTiers: 2;
  maxOptionsPerTier: number | null;
  fullGrid: boolean;
  topTier: "separate" | "prefer-separate";
};

export const RULES: Record<Channel, ChannelRules> = {
  SHOPEE: { channel: "SHOPEE", maxSkus: 50, maxRatio: dec(7), maxTiers: 2, maxOptionsPerTier: null, fullGrid: true, topTier: "separate" },
  LAZADA: { channel: "LAZADA", maxSkus: 60, maxRatio: null, maxTiers: 2, maxOptionsPerTier: null, fullGrid: true, topTier: "prefer-separate" },
  WEBSITE: { channel: "WEBSITE", maxSkus: null, maxRatio: null, maxTiers: 2, maxOptionsPerTier: null, fullGrid: true, topTier: "prefer-separate" },
};

const TOP_TIERS = new Set(["Unlimited", "100GB/Day"]);

export const isTopTier = (allowanceLabel: string): boolean => TOP_TIERS.has(allowanceLabel);

/** True when the labels contain a top tier (Unlimited / 100GB/Day) and a lower tier. */
export const mixesTopTier = (allowanceLabels: string[]): boolean =>
  allowanceLabels.some(isTopTier) && !allowanceLabels.every(isTopTier);
