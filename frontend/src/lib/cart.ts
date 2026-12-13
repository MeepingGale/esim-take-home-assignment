/** The checkout's limits (backend zod): quantity 1–10 per line, at most 20 lines. */
export const MAX_QTY = 10;
export const MAX_LINES = 20;

/** One cart line. `label` and `priceMyr` are for display only: the server prices the order. */
export interface CartLine {
  productCode: string;
  quantity: number;
  label: string;
  priceMyr: string;
}

const clamp = (n: number) => (Number.isFinite(n) ? Math.min(MAX_QTY, Math.max(1, Math.trunc(n))) : 1);

/** Adds a line, or adds to the existing line of the same product; quantities stay within 1–10, lines within 20. */
export function addToCart(lines: CartLine[], add: CartLine): { lines: CartLine[]; error?: string } {
  const i = lines.findIndex((l) => l.productCode === add.productCode);
  if (i < 0) {
    if (lines.length >= MAX_LINES) return { lines, error: `At most ${MAX_LINES} different eSIMs per order.` };
    return { lines: [...lines, { ...add, quantity: clamp(add.quantity) }] };
  }
  const wanted = lines[i].quantity + clamp(add.quantity);
  const next = lines.map((l, j) => (j === i ? { ...l, quantity: clamp(wanted) } : l));
  return wanted > MAX_QTY ? { lines: next, error: `At most ${MAX_QTY} of one eSIM per order.` } : { lines: next };
}

export const removeFromCart = (lines: CartLine[], productCode: string): CartLine[] => lines.filter((l) => l.productCode !== productCode);

/** The `items` of POST /shop/checkout. */
export const checkoutItems = (lines: CartLine[]) => lines.map(({ productCode, quantity }) => ({ productCode, quantity }));
