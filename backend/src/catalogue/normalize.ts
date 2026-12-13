import { dec, type Decimal } from "../common/money.js";

export type RawProduct = {
  productCode: string;
  productName: string;
  productType: string;
  countryCodeList: string[];
  netPrice: number;
  usagePeriod: number;
  validityPeriod: number;
  dataLimited?: string;
  highSpeed?: string;
  dataTotal?: number;
  dataUnit?: string;
  ruleDesc?: string;
  activeType?: string;
  cardType?: string;
  [extra: string]: unknown;
};

export type NormalizedProduct = {
  productCode: string;
  destinationKey: string;
  destinationName: string;
  countryCodes: string[];
  productType: "DAILY_PACK" | "DATA_PACK";
  allowanceLabel: string;
  allowanceRank: number;
  usageDays: number;
  validityDays: number;
  netPriceUsd: Decimal;
  raw: RawProduct;
};

const UNLIMITED_RANK = 1000;

/** "[eSIM] Hong Kong & Macau 1GB/Day 13 Days (...)" -> "Hong Kong & Macau". Never reads the product code. */
function destinationName(productName: string): string {
  const m = /^\[eSIM\]\s+(.*?)\s+(?:Unlimited\/Day\b|\d)/.exec(productName);
  if (!m?.[1]) throw new Error(`cannot derive destination from "${productName}"`);
  return m[1];
}

export function normalizeProduct(p: RawProduct): NormalizedProduct {
  let productType: NormalizedProduct["productType"];
  let allowanceLabel: string;
  let allowanceRank: number;
  if (p.productType === "DAILY_PACK") {
    productType = "DAILY_PACK";
    if (p.highSpeed) {
      allowanceLabel = `${p.highSpeed}/Day`;
      allowanceRank = Number.parseInt(p.highSpeed, 10);
    } else if (p.dataLimited === "N") {
      allowanceLabel = "Unlimited";
      allowanceRank = UNLIMITED_RANK;
    } else throw new Error(`unrecognised daily allowance for ${p.productCode}`);
  } else if (p.productType === "DATA_PACK") {
    if (p.dataTotal === undefined) throw new Error(`data pack without dataTotal: ${p.productCode}`);
    productType = "DATA_PACK";
    allowanceLabel = `${p.dataTotal}GB`;
    allowanceRank = p.dataTotal;
  } else throw new Error(`unknown productType ${p.productType}`);
  const countryCodes = [...p.countryCodeList].sort();
  return {
    productCode: p.productCode,
    destinationKey: countryCodes.join("-"),
    destinationName: destinationName(p.productName),
    countryCodes,
    productType,
    allowanceLabel,
    allowanceRank,
    usageDays: p.usagePeriod,
    validityDays: p.validityPeriod,
    netPriceUsd: dec(p.netPrice),
    raw: p,
  };
}
