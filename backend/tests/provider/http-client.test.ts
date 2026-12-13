import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HttpProviderClient } from "../../src/provider/http-provider.client.js";
import { ProviderValidationError } from "../../src/provider/errors.js";

const BASE = "https://provider.test/openapi";
const cfg = { baseUrl: BASE, accountId: "acc", secret: "sec", webhookSecret: "wh", webhookTarget: "http://x/y", mockDelayMs: 0 };
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterAll(() => server.close());
afterEach(() => server.resetHandlers());

let tokenCalls = 0;
let tokenSeq = 0;
beforeEach(() => {
  tokenCalls = 0;
  tokenSeq = 0;
  server.use(
    http.post(`${BASE}/oauth/token`, async ({ request }) => {
      tokenCalls++;
      expect(await request.json()).toEqual({ accountId: "acc", secret: "sec" });
      return HttpResponse.json({ code: "0000", msg: "success", data: { accessToken: `t${++tokenSeq}`, expires: 86400 } });
    }),
  );
});

const ok = (data: unknown) => HttpResponse.json({ code: "0000", msg: "success", data });
const req = { productCode: "P1", channelOrderNo: "SHP-1", idempotencyKey: "550e8400-e29b-41d4-a716-446655440000" };

describe("HttpProviderClient", () => {
  it("P5 ten calls fetch the token once", async () => {
    server.use(http.post(`${BASE}/eSIMApi/v2/order/create`, () => ok({ orderNo: "PV1" })));
    const c = new HttpProviderClient(cfg);
    const rs = await Promise.all(Array.from({ length: 10 }, () => c.createOrder(req)));
    expect(rs.every((r) => r.kind === "ACCEPTED")).toBe(true);
    await c.createOrder(req);
    expect(tokenCalls).toBe(1);
  });

  it("P5 refreshes the cached token once its 24 h lifetime (from `expires`) has passed", async () => {
    server.use(http.post(`${BASE}/eSIMApi/v2/order/create`, () => ok({ orderNo: "PV1" })));
    let t = 0;
    const c = new HttpProviderClient(cfg, { now: () => t });
    await c.createOrder(req);
    t = 86_400_000 - 61_000;
    await c.createOrder(req);
    expect(tokenCalls).toBe(1);
    t = 86_400_000;
    await c.createOrder(req);
    expect(tokenCalls).toBe(2);
  });

  it("P5 sends the bearer token and returns the orderNo", async () => {
    let auth = "";
    server.use(
      http.post(`${BASE}/eSIMApi/v2/order/create`, async ({ request }) => {
        auth = request.headers.get("authorization") ?? "";
        expect(await request.json()).toEqual(req);
        return ok({ orderNo: "PV9" });
      }),
    );
    expect(await new HttpProviderClient(cfg).createOrder(req)).toEqual({ kind: "ACCEPTED", orderNo: "PV9" });
    expect(auth).toBe("Bearer t1");
  });

  it("P5 on 2003 fetches a new token once and retries once", async () => {
    const seen: string[] = [];
    server.use(
      http.post(`${BASE}/eSIMApi/v2/order/create`, ({ request }) => {
        const a = request.headers.get("authorization")!;
        seen.push(a);
        return a === "Bearer t1" ? HttpResponse.json({ code: "2003", msg: "expired" }) : ok({ orderNo: "PV2" });
      }),
    );
    expect(await new HttpProviderClient(cfg).createOrder(req)).toEqual({ kind: "ACCEPTED", orderNo: "PV2" });
    expect(seen).toEqual(["Bearer t1", "Bearer t2"]);
    expect(tokenCalls).toBe(2);
  });

  it("P5 does not loop when the provider keeps answering 2003", async () => {
    let n = 0;
    server.use(http.post(`${BASE}/eSIMApi/v2/order/create`, () => (n++, HttpResponse.json({ code: "2003", msg: "x" }))));
    const r = await new HttpProviderClient(cfg).createOrder(req);
    expect(n).toBe(2);
    expect(r.kind).toBe("RETRY_SAME_KEY");
  });

  it("P5 concurrent 2003s trigger a single token request", async () => {
    server.use(
      http.post(`${BASE}/eSIMApi/v2/order/create`, ({ request }) =>
        request.headers.get("authorization") === "Bearer t1" ? HttpResponse.json({ code: "2004", msg: "x" }) : ok({ orderNo: "PV3" }),
      ),
    );
    const c = new HttpProviderClient(cfg);
    await c.createOrder(req); // warms t1 -> 2004 -> t2
    expect(tokenCalls).toBe(2);
    tokenCalls = 0;
    tokenSeq = 0; // next token handed out is t1 again, which the order endpoint rejects once
    const c2 = new HttpProviderClient(cfg);
    const rs = await Promise.all(Array.from({ length: 5 }, () => c2.createOrder(req)));
    expect(rs.every((r) => r.kind === "ACCEPTED")).toBe(true);
    expect(tokenCalls).toBe(2); // t1 once, one shared refresh
  });

  it("P8 keeps code as a string ('0429' is not 429)", async () => {
    server.use(http.post(`${BASE}/eSIMApi/v2/order/create`, () => HttpResponse.json({ code: "0429", msg: "slow down" })));
    expect(await new HttpProviderClient(cfg).createOrder(req)).toEqual({ kind: "RETRY_SAME_KEY", code: "0429", subCode: undefined });
  });

  it("P8 maps balance, definitive and still-processing outcomes", async () => {
    const c = new HttpProviderClient(cfg);
    const answer = (code: string, subCode: string) =>
      server.use(http.post(`${BASE}/eSIMApi/v2/order/create`, () => HttpResponse.json({ code, msg: "m", subCode, subMsg: "s" })));
    answer("5000", "4010");
    expect(await c.createOrder(req)).toMatchObject({ kind: "BALANCE_HOLD", code: "4010" });
    answer("5000", "4013");
    expect(await c.createOrder(req)).toMatchObject({ kind: "DEFINITIVE", code: "5000", subCode: "4013" });
    answer("5000", "5000");
    expect(await c.createOrder(req)).toMatchObject({ kind: "RETRY_SAME_KEY", subCode: "5000" });
  });

  it("P8 treats a network failure and a timeout as retry-same-key", async () => {
    server.use(http.post(`${BASE}/eSIMApi/v2/order/create`, () => HttpResponse.error()));
    expect((await new HttpProviderClient(cfg).createOrder(req)).kind).toBe("RETRY_SAME_KEY");
    server.use(http.post(`${BASE}/eSIMApi/v2/order/create`, async () => (await new Promise((r) => setTimeout(r, 200)), ok({ orderNo: "late" }))));
    expect((await new HttpProviderClient(cfg, { timeoutMs: 30 }).createOrder(req)).kind).toBe("RETRY_SAME_KEY");
  });

  it("P8 rejects channelOrderNo over 100 chars and keys over 64 before calling the provider", async () => {
    const c = new HttpProviderClient(cfg);
    await expect(c.createOrder({ ...req, channelOrderNo: "x".repeat(101) })).rejects.toBeInstanceOf(ProviderValidationError);
    await expect(c.createOrder({ ...req, idempotencyKey: "k".repeat(65) })).rejects.toBeInstanceOf(ProviderValidationError);
    expect(tokenCalls).toBe(0); // onUnhandledFrame "error" would also have failed any create call
  });

  it("P8 findOrders, terminate and listProducts use the provider API endpoints", async () => {
    server.use(
      http.post(`${BASE}/eSIMApi/v2/order/orders`, () => ok({ list: [{ orderNo: "PV1", orderStatus: "NOTACTIVE" }] })),
      http.post(`${BASE}/eSIMApi/v2/order/terminate`, async ({ request }) => {
        const b = (await request.json()) as { orderNo: string };
        return b.orderNo === "good" ? ok({}) : HttpResponse.json({ code: "5000", msg: "m", subCode: "6001", subMsg: "no" });
      }),
      http.post(`${BASE}/eSIMApi/v2/products/list`, async ({ request }) => {
        expect(await request.json()).toEqual({ pageNum: 2, pageSize: 100 });
        return ok({ total: 1, list: [{ productCode: "A" }] });
      }),
    );
    const c = new HttpProviderClient(cfg);
    expect(await c.findOrders({ orderNo: "PV1" })).toEqual([{ orderNo: "PV1", orderStatus: "NOTACTIVE" }]);
    expect(await c.terminate({ orderNo: "good", iccid: "i" })).toEqual({ ok: true });
    expect(await c.terminate({ orderNo: "bad", iccid: "i" })).toEqual({ ok: false, subCode: "6001" });
    expect(await c.listProducts(2, 100)).toEqual({ total: 1, list: [{ productCode: "A" }] });
  });
});
