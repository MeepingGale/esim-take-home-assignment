import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MockProviderClient } from "../../src/provider/mock-provider.client.js";
import { verifyProviderSignature } from "../../src/provider/signature.js";

const TARGET = "http://localhost:3999/webhooks/provider";
const cfg = { baseUrl: "x", accountId: "a", secret: "s", webhookSecret: "wh-secret", webhookTarget: TARGET, mockDelayMs: 2000 };
const posted: Record<string, any>[] = [];
const server = setupServer(
  http.post(TARGET, async ({ request }) => {
    posted.push((await request.json()) as Record<string, any>);
    return HttpResponse.json({ code: "0000", msg: "success" });
  }),
);
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterAll(() => server.close());
beforeEach(() => {
  posted.length = 0;
  vi.useFakeTimers({ toFake: ["setTimeout"] });
});
afterEach(() => vi.useRealTimers());

const req = { productCode: "P1", channelOrderNo: "SHP-1", idempotencyKey: "key-1" };
const flush = async () => {
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0), { timeout: 3000, interval: 10 });
};

describe("MockProviderClient", () => {
  it("P2 the mock provider's webhook verifies with the configured secret", async () => {
    const c = new MockProviderClient(cfg);
    const r = await c.createOrder(req);
    expect(r.kind).toBe("ACCEPTED");
    expect(posted).toHaveLength(0); // nothing before the delay
    await flush();
    const body = posted[0]!;
    expect(verifyProviderSignature(body, "wh-secret")).toBe(true);
    expect(verifyProviderSignature(body, "wrong")).toBe(false);
    expect(body.code).toBe("0000");
    expect(body.data.eventType).toBe(1);
    expect(body.data.idempotencyKey).toBe("key-1");
    expect(body.data.orderInfo).toMatchObject({ orderNo: (r as any).orderNo, channelOrderNo: "SHP-1" });
    expect(body.data.orderInfo.qrCode).toMatch(/^LPA:1\$/);
    expect(body.data.orderInfo.iccid).toMatch(/^\d{19,20}$/);
  });

  it("P2 the same key returns the same order and schedules only one webhook", async () => {
    const c = new MockProviderClient(cfg);
    const a = await c.createOrder(req);
    const b = await c.createOrder(req);
    expect(b).toEqual(a);
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect(posted).toHaveLength(1);
    expect(await c.findOrders({ channelOrderNo: "SHP-1" })).toHaveLength(1);
  });

  it("P4 setFailNext makes the next issue a signed failure event, once", async () => {
    const c = new MockProviderClient(cfg);
    c.setFailNext("5044");
    await c.createOrder(req);
    await flush();
    expect(posted[0]!.code).toBe("5044");
    expect(verifyProviderSignature(posted[0]!, "wh-secret")).toBe(true);
    posted.length = 0;
    await c.createOrder({ ...req, idempotencyKey: "key-2" });
    await flush();
    expect(posted[0]!.code).toBe("0000");
  });

  it("R3.4 setFailNext with a count fails exactly that many issues, then recovers", async () => {
    const c = new MockProviderClient(cfg);
    c.setFailNext("5044", 3);
    for (const n of [1, 2, 3, 4]) {
      posted.length = 0;
      await c.createOrder({ ...req, idempotencyKey: `key-${n}` });
      await flush();
      expect(posted[0]!.code).toBe(n <= 3 ? "5044" : "0000");
    }
  });

  it("P2 listProducts pages the bundled catalogue", async () => {
    const c = new MockProviderClient(cfg);
    const p = await c.listProducts(1, 100);
    expect(p.total).toBe(570);
    expect(p.list).toHaveLength(100);
    expect((await c.listProducts(6, 100)).list).toHaveLength(70);
  });
});
