import { describe, expect, it } from "vitest";
import { addToCart, checkoutItems, MAX_LINES, removeFromCart, type CartLine } from "./cart";

const line = (productCode: string, quantity: number): CartLine => ({ productCode, quantity, label: productCode, priceMyr: "10.00" });

describe("R3.2 shop cart", () => {
  it("R3.2 merges the same product into one line and keeps different products apart", () => {
    let r = addToCart([], line("A", 2));
    r = addToCart(r.lines, line("B", 1));
    r = addToCart(r.lines, line("A", 3));
    expect(r.error).toBeUndefined();
    expect(checkoutItems(r.lines)).toEqual([{ productCode: "A", quantity: 5 }, { productCode: "B", quantity: 1 }]);
  });

  it("R3.2 keeps every line's quantity between 1 and 10", () => {
    const r = addToCart([line("A", 8)], line("A", 5));
    expect(r.lines).toEqual([line("A", 10)]);
    expect(r.error).toMatch(/10/);
    expect(addToCart([], line("B", 0)).lines).toEqual([line("B", 1)]);
    expect(addToCart([], line("C", 2.7)).lines).toEqual([line("C", 2)]);
    expect(addToCart([], line("D", Number.NaN)).lines).toEqual([line("D", 1)]);
  });

  it("R3.2 refuses a 21st line but still merges into an existing one", () => {
    const full = Array.from({ length: MAX_LINES }, (_, i) => line(`P${i}`, 1));
    const refused = addToCart(full, line("NEW", 1));
    expect(refused.lines).toBe(full);
    expect(refused.error).toMatch(/20/);
    expect(addToCart(full, line("P3", 1)).lines[3].quantity).toBe(2);
  });

  it("R3.2 removes a line", () => {
    expect(removeFromCart([line("A", 1), line("B", 2)], "A")).toEqual([line("B", 2)]);
  });
});
