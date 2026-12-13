import { describe, expect, it } from "vitest";
import { classifyCreateError, classifyIssueFailure } from "../../src/provider/errors.js";

describe("provider error classification", () => {
  it.each([
    ["TIMEOUT", "RETRY_SAME_KEY"],
    ["NETWORK", "RETRY_SAME_KEY"],
    ["2000", "RETRY_SAME_KEY"],
    ["0429", "RETRY_SAME_KEY"],
    [["5000", "5000"], "RETRY_SAME_KEY"],
    ["4010", "BALANCE_HOLD"],
    ["4001", "DEFINITIVE"],
    ["4009", "DEFINITIVE"],
    ["4013", "DEFINITIVE"],
    ["5013", "DEFINITIVE"],
    ["1003", "DEFINITIVE"],
  ] as const)("P4/P7 classifies %s as %s", (input, kind) => {
    const e: Parameters<typeof classifyCreateError>[0] =
      typeof input === "string" ? (input === "TIMEOUT" || input === "NETWORK" ? input : { code: input }) : { code: input[0], subCode: input[1] };
    expect(classifyCreateError(e)).toBe(kind);
  });

  it("P4/P7 classifies a business subCode under code 5000", () => {
    expect(classifyCreateError({ code: "5000", subCode: "4010" })).toBe("BALANCE_HOLD");
    expect(classifyCreateError({ code: "5000", subCode: "4013" })).toBe("DEFINITIVE");
  });

  it.each([
    ["5044", "RETRY_NEW_KEY"],
    ["4000", "RETRY_NEW_KEY"],
    ["4010", "BALANCE_HOLD"],
    ["4009", "FINAL"],
    ["4013", "FINAL"],
    ["9999", "FINAL"],
  ] as const)("P4/P7 issue failure %s is %s", (code, kind) => expect(classifyIssueFailure(code)).toBe(kind));
});
