import { describe, expect, it } from "vitest";
import { orderStatusText, planText } from "./order";

describe("R3.2 buyer order page", () => {
  it("R3.2 names each eSIM's plan", () => {
    expect(planText({ title: "China Daily", data: "1GB/Day", days: "1" })).toBe("1GB/Day, 1 day");
    expect(planText({ title: "China Daily", data: "10GB", days: "30" })).toBe("10GB, 30 days");
    expect(planText(null)).toBeNull();
  });
  it("R3.2 says the order status in words, also when its only eSIM failed", () => {
    expect(orderStatusText("COMPLETED", [{ status: "DELIVERED" }])).toBe("Complete");
    expect(orderStatusText("RECEIVED", [{ status: "PENDING" }])).toBe("Preparing your eSIMs");
    expect(orderStatusText("PARTIALLY_FAILED", [{ status: "FAILED" }])).toBe("We could not issue your eSIMs; they are refunded");
    expect(orderStatusText("PARTIALLY_FAILED", [{ status: "DELIVERED" }, { status: "FAILED" }])).toBe("Some eSIMs could not be issued; those are refunded");
    expect(orderStatusText("CANCELLED", [{ status: "REFUNDED" }])).toBe("Cancelled and refunded");
    expect(orderStatusText("SOMETHING", [])).toBe("SOMETHING");
  });
});
