import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { providerSignBase, signProvider, verifyProviderSignature } from "../../src/provider/signature.js";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");

describe("provider signature", () => {
  it("P2 reproduces the provider API signature example", () => {
    expect(providerSignBase({ foo: 1, bar: 2, foo_bar: 3, foobar: 4, sign: "x" })).toBe("bar2foo1foo_bar3foobar4");
    expect(signProvider({ foo: 1, bar: 2, foo_bar: 3, foobar: 4 }, "s")).toBe(md5("s" + "bar2foo1foo_bar3foobar4" + "s"));
  });

  it("P2 skips null and empty values and flattens nested objects with dot paths", () =>
    expect(providerSignBase({ a: null, b: "", data: { orderInfo: { iccid: "89" } } })).toBe("data.orderInfo.iccid89"));

  it("P2 flattens arrays with index paths (documented rule)", () =>
    expect(providerSignBase({ data: { data: [{ iccid: "1", iccidOrderList: ["PV1"] }], e: [] } })).toBe(
      "data.data.0.iccid1data.data.0.iccidOrderList.0PV1",
    ));

  it("P2 sorts the joined key+value strings, not the keys", () =>
    // sorting by key would give "a"+"z" then "ab"+"a" = "azaba"
    expect(providerSignBase({ a: "z", ab: "a" })).toBe("abaaz"));

  it("P2 verifies a good signature and rejects a tampered field", () => {
    const body: Record<string, unknown> = { code: "0000", data: { eventType: 1, orderInfo: { iccid: "89" } } };
    body.sign = signProvider(body, "secret");
    expect(verifyProviderSignature(body, "secret")).toBe(true);
    expect(verifyProviderSignature(body, "other")).toBe(false);
    const tampered = { ...body, data: { eventType: 1, orderInfo: { iccid: "90" } } };
    expect(verifyProviderSignature(tampered, "secret")).toBe(false);
    expect(verifyProviderSignature({ code: "0000" }, "secret")).toBe(false);
  });
});
