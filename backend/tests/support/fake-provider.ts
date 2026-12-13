import type { RawProduct } from "../../src/catalogue/normalize.js";
import type { CreateOrderResult, ProviderClient, ProviderOrderInfo } from "../../src/provider/client.js";
import { signProvider } from "../../src/provider/signature.js";

/** The webhook secret createTestApp configures (PROVIDER_WEBHOOK_SECRET). */
export const FAKE_PROVIDER_SECRET = "test-provider-webhook-secret";

type Method = "createOrder" | "findOrders" | "terminate" | "listProducts";
type Issued = { orderNo: string; iccid: string; qrCode: string; channelOrderNo: string };

/** Deterministic, timer-free provider double. Scripted results are consumed in order per method; a result that is an Error is thrown. */
export class FakeProvider implements ProviderClient {
  calls: { method: Method; args: unknown[] }[] = [];
  private queues: Record<Method, unknown[]> = { createOrder: [], findOrders: [], terminate: [], listProducts: [] };
  private byKey = new Map<string, Issued>();
  private n = 0;

  constructor(private secret = FAKE_PROVIDER_SECRET) {}

  script(method: "createOrder", results: (CreateOrderResult | Error)[]): this;
  script(method: "findOrders", results: (ProviderOrderInfo[] | Error)[]): this;
  script(method: "terminate", results: ({ ok: true } | { ok: false; subCode: string } | Error)[]): this;
  script(method: "listProducts", results: ({ total: number; list: RawProduct[] } | Error)[]): this;
  script(method: Method, results: unknown[]): this {
    this.queues[method].push(...results);
    return this;
  }

  callsTo(method: Method) {
    return this.calls.filter((c) => c.method === method);
  }

  private take<T>(method: Method, args: unknown[], fallback: () => T): T {
    this.calls.push({ method, args });
    const next = this.queues[method].length ? this.queues[method].shift() : undefined;
    if (next instanceof Error) throw next;
    return (next as T | undefined) ?? fallback();
  }

  private issued(key: string, channelOrderNo = ""): Issued {
    let o = this.byKey.get(key);
    if (!o) {
      const n = ++this.n;
      o = {
        orderNo: `PVFAKE${String(n).padStart(6, "0")}`,
        iccid: `8985234271402${String(n).padStart(6, "0")}`,
        qrCode: `LPA:1$rsp.fake.example$${String(n).padStart(32, "0")}`,
        channelOrderNo,
      };
      this.byKey.set(key, o);
    } else if (channelOrderNo) o.channelOrderNo = channelOrderNo;
    return o;
  }

  async createOrder(r: { productCode: string; channelOrderNo: string; idempotencyKey: string }): Promise<CreateOrderResult> {
    return this.take("createOrder", [r], () => ({ kind: "ACCEPTED" as const, orderNo: this.issued(r.idempotencyKey, r.channelOrderNo).orderNo }));
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]> {
    return this.take("findOrders", [q], () => []);
  }

  async terminate(q: { orderNo: string; iccid: string }): Promise<{ ok: true } | { ok: false; subCode: string }> {
    return this.take("terminate", [q], () => ({ ok: true as const }));
  }

  async listProducts(pageNum: number, pageSize: number): Promise<{ total: number; list: RawProduct[] }> {
    return this.take("listProducts", [pageNum, pageSize], () => ({ total: 0, list: [] }));
  }

  private signed(body: Record<string, unknown>): { body: Record<string, unknown> } {
    return { body: { ...body, sign: signProvider(body, this.secret) } };
  }

  /** Signed eventType-1 body for a key (success, or a failure when `code` is not "0000"). Same key -> same orderNo/iccid/qrCode. */
  issueWebhook(idempotencyKey: string, opts: { code?: string } = {}): { body: Record<string, unknown> } {
    const o = this.issued(idempotencyKey);
    const code = opts.code ?? "0000";
    const orderInfo =
      code === "0000"
        ? { orderNo: o.orderNo, channelOrderNo: o.channelOrderNo, iccid: o.iccid, qrCode: o.qrCode, createdTime: "2026-01-01T00:00:00Z", orderType: "DAILY" }
        : { channelOrderNo: o.channelOrderNo };
    return this.signed({
      code,
      msg: code === "0000" ? "success" : "issue failed",
      timestamp: "2026-01-01T00:00:00Z",
      data: { eventType: 1, businessType: "ESIM", idempotencyKey, orderInfo },
    });
  }

  statusWebhook(e: { orderNo: string; iccid: string; orderStatus: string; statusChangeTime: string; channelOrderNo?: string }): { body: Record<string, unknown> } {
    return this.signed({
      code: "0000",
      msg: "success",
      timestamp: e.statusChangeTime,
      data: { eventType: 5, businessType: "ESIM", data: [{ channelOrderNo: e.channelOrderNo, orderNo: e.orderNo, iccid: e.iccid, orderStatus: e.orderStatus, statusChangeTime: e.statusChangeTime }] },
    });
  }
}
