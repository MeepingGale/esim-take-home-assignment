import { readFileSync } from "node:fs";
import type { RawProduct } from "../../src/catalogue/normalize.js";

export const all: RawProduct[] = JSON.parse(readFileSync(new URL("../../data/provider-products.json", import.meta.url), "utf8")).data.list;
export const byCode = (code: string): RawProduct => {
  const p = all.find((x) => x.productCode === code);
  if (!p) throw new Error(`no product ${code}`);
  return p;
};
