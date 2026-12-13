import { describe, expect, it } from "vitest";
import { assertMoneyInput, dec } from "../../src/common/money.js";
import { defaultPriceMyr, withinRatio } from "../../src/pricing/price.js";

const cfg = { markup: dec("1.5"), fxUsdMyr: dec("4.00") };

describe("pricing", () => {
  it("R2.1 default price is cost × 1.5 × 4.00", () =>
    expect(defaultPriceMyr(dec("2.88"), cfg).toFixed(2)).toBe("17.28"));
  it("R2.1 reproduces the brief's China example prices", () => {
    expect(defaultPriceMyr(dec("18.98"), cfg).toFixed(2)).toBe("113.88");
    expect(defaultPriceMyr(dec("9.14"), cfg).toFixed(2)).toBe("54.84");
    expect(defaultPriceMyr(dec("58.50"), cfg).toFixed(2)).toBe("351.00");
    expect(defaultPriceMyr(dec("1.22"), cfg).toFixed(2)).toBe("7.32");
  });
  it("R2.1 rounds half-up to 2 dp under a non-default FX", () =>
    expect(defaultPriceMyr(dec("1.11"), { markup: dec("1.5"), fxUsdMyr: dec("4.37") }).toFixed(2)).toBe("7.28")); // 7.27605
  it("R2.1 parses JSON numbers without float error", () =>
    expect(dec(0.1).plus(dec(0.2)).toString()).toBe("0.3"));
  it("R1.3 ratio exactly 7 is allowed, above 7 is not", () => {
    expect(withinRatio([dec("10.00"), dec("70.00")], dec(7))).toBe(true);
    expect(withinRatio([dec("10.00"), dec("70.01")], dec(7))).toBe(false);
  });
  it("R1.3 an empty price list is within any ratio", () => expect(withinRatio([], dec(7))).toBe(true));
  it("R2.2 rejects zero, negative and 3-decimal admin prices", () => {
    for (const v of ["0", "-1.00", "12.345"]) expect(() => assertMoneyInput(v)).toThrow("INVALID_PRICE");
  });
  it("R2.2 rejects non-numeric admin prices", () => {
    for (const v of ["", "abc", "1e2"]) expect(() => assertMoneyInput(v)).toThrow("INVALID_PRICE");
  });
  it("R2.2 accepts 12.30, 12.3 and 12", () => {
    expect(assertMoneyInput("12.30").toFixed(2)).toBe("12.30");
    expect(assertMoneyInput("12.3").toFixed(2)).toBe("12.30");
    expect(assertMoneyInput("12").toFixed(2)).toBe("12.00");
  });
});
