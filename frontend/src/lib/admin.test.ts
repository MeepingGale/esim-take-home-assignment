import { describe, expect, it } from "vitest";
import { ApiError } from "../api";
import { buyerAmountsPayload, creditText, errorText, holdText, overrideErrorText, percentText, ratioBadge, replayView, revenueSourceText, usageText } from "./admin";

describe("R1.3 ratio badge", () => {
  it("R1.3 shows the ratio against the Shopee 7x limit", () => {
    expect(ratioBadge("5.9600", "7")).toEqual({ label: "5.96x of 7x", level: "warn" });
    expect(ratioBadge("3.0000", "7")).toEqual({ label: "3.00x of 7x", level: "ok" });
    expect(ratioBadge("7.2000", "7")).toEqual({ label: "7.20x of 7x", level: "over" });
  });
  it("R1.3 shows no limit for channels without a ratio rule", () => {
    expect(ratioBadge("12.5000", null)).toEqual({ label: "12.50x (no limit)", level: "none" });
  });
});

describe("R1.3 error text", () => {
  it("R1.3 puts the API code and details together", () => {
    expect(errorText(new ApiError(422, "SHOPEE_PRICE_RATIO", { min: "10.00", max: "80.00" }))).toBe('SHOPEE_PRICE_RATIO {"min":"10.00","max":"80.00"}');
    expect(errorText(new ApiError(422, "CREDIT_OUT_OF_RANGE"))).toBe("CREDIT_OUT_OF_RANGE");
    expect(errorText(new Error("boom"))).toBe("boom");
  });
});

describe("R1.3 override error text", () => {
  it("R1.3 states the Shopee 7× limit with the would-be highest and lowest price", () => {
    expect(overrideErrorText(new ApiError(422, "SHOPEE_PRICE_RATIO", { listingId: "l1", min: "5.00", max: "40.08" }))).toBe("Shopee limit: highest ÷ lowest must be ≤ 7× (would be 40.08 ÷ 5.00)");
    expect(overrideErrorText(new ApiError(422, "INVALID_AMOUNT"))).toBe("INVALID_AMOUNT");
  });
});

describe("R4.2 website refund amounts", () => {
  const units = [{ unitId: "u1", paidMyr: "31.44" }, { unitId: "u2", paidMyr: "10.00" }];
  it("R4.2 defaults every unit to its price and sends typed amounts as trimmed strings", () => {
    expect(buyerAmountsPayload(units, {})).toEqual([{ unitId: "u1", amountMyr: "31.44" }, { unitId: "u2", amountMyr: "10.00" }]);
    expect(buyerAmountsPayload(units, { u2: " 7.50 ", u1: "  " })).toEqual([{ unitId: "u1", amountMyr: "31.44" }, { unitId: "u2", amountMyr: "7.50" }]);
  });
});

describe("R4.2 refund unit text", () => {
  it("R4.2 tells a pending provider credit from a recorded 0", () => {
    expect(creditText(null)).toBe("pending");
    expect(creditText("0.00")).toBe("0.00 USD (nothing back)");
    expect(creditText("2.50")).toBe("2.50 USD");
    expect(creditText("0.05")).toBe("0.05 USD");
  });
  it("R4.2 a never-bought eSIM has no provider credit to wait for", () => {
    expect(creditText(null, false)).toBe("n/a (not bought)");
    expect(creditText(null, true)).toBe("pending");
    expect(creditText("0.00", false)).toBe("0.00 USD (nothing back)");
  });
  it("R4.3 shows a hold only while it keeps an eSIM from purchase or delivery", () => {
    expect(holdText({ status: "DELIVERED", holdReason: null, refundHold: true })).toBe("refund hold");
    expect(holdText({ status: "REFUNDED", holdReason: null, refundHold: true })).toBe("-");
    expect(holdText({ status: "FAILED", holdReason: null, refundHold: true })).toBe("-");
    expect(holdText({ status: "PENDING", holdReason: "BALANCE_LOW", refundHold: false })).toBe("BALANCE_LOW");
    expect(holdText({ status: "REFUNDED", holdReason: "ISSUED_AFTER_REFUND", refundHold: true })).toBe("ISSUED_AFTER_REFUND");
    expect(holdText({ status: "REFUNDED", holdReason: "BALANCE_LOW", refundHold: true })).toBe("-"); // refunded while held: it is never bought
  });
  it("R4.1 shows the provider usage the refund saw", () => {
    expect(usageText({ unitStatus: "DELIVERED", orderStatus: "INUSE", profileStatus: "Enabled", source: "live" })).toBe("INUSE / Enabled (live)");
    expect(usageText({ unitStatus: "PENDING", orderStatus: null, profileStatus: null, source: "stored" })).toBe("PENDING, no provider status (stored)");
    expect(usageText(null)).toBe("-");
  });
});

describe("R3.3 checkout replay", () => {
  it("R3.3 keeps the order id and created flag, never the buyer's access token", () => {
    const view = replayView(200, { orderId: "o1", accessToken: "secret-token", created: false });
    expect(view).toEqual({ status: 200, orderId: "o1", created: false });
    expect(JSON.stringify(view)).not.toContain("secret-token");
  });
});

describe("R5.1 revenue source", () => {
  it("R5.1 names where the revenue figure comes from and whether it is final", () => {
    expect(revenueSourceText("shopee.escrow_amount_after_adjustment", true)).toBe("Shopee escrow (final)");
    expect(revenueSourceText("lazada.finance.transaction_details", false)).toBe("Lazada finance (not final yet)");
    expect(revenueSourceText("website.paid_minus_refunds_and_gateway_fee", true)).toBe("Website: paid − refunds − gateway fee");
    expect(revenueSourceText("lazada.provisional_paid_minus_refunds", false)).toBe("Provisional: paid − refunds");
    expect(revenueSourceText("something.new", true)).toBe("something.new");
  });
});

describe("R6.1 refund rate", () => {
  it("R6.1 shows the API's 4-dp ratio as a percent by moving the decimal point", () => {
    expect(percentText("0.3750")).toBe("37.50%");
    expect(percentText("0.0050")).toBe("0.50%");
    expect(percentText("1.0000")).toBe("100.00%");
    expect(percentText("0.0000")).toBe("0.00%");
    expect(percentText("n/a")).toBe("n/a");
  });
});
