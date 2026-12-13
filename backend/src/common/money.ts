import { Prisma } from "../generated/prisma/client.js";
import { DomainError } from "./domain-error.js";

export type Decimal = Prisma.Decimal;

/** Numbers go through String() so JSON floats never leak binary error. */
export const dec = (v: string | number | Decimal): Decimal => new Prisma.Decimal(typeof v === "number" ? String(v) : v);

export const round2 = (d: Decimal): Decimal => d.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/** Admin-entered price: positive, at most 2 decimal places. */
export function assertMoneyInput(v: string): Decimal {
  if (!/^\d+(\.\d+)?$/.test(v.trim())) throw new DomainError("INVALID_PRICE");
  const d = dec(v.trim());
  if (d.lte(0) || d.decimalPlaces() > 2) throw new DomainError("INVALID_PRICE");
  return d;
}
