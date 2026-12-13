import type { RawProduct } from "../catalogue/normalize.js";
import type { AppConfig } from "../config/app-config.js";
import type { CreateOrderResult, ProviderClient, ProviderOrderInfo } from "./client.js";
import { ProviderApiError, ProviderTransportError, ProviderValidationError, classifyCreateError } from "./errors.js";

type Envelope = { code: string; msg?: string; subCode?: string; subMsg?: string; data?: any };
type Token = { value: string; expiresAt: number };

export class HttpProviderClient implements ProviderClient {
  private token?: Token;
  private inflight?: Promise<Token>;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(
    private cfg: AppConfig["provider"],
    opts: { timeoutMs?: number; now?: () => number } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.now = opts.now ?? Date.now;
  }

  /** One raw POST; envelope code stays a string. Throws ProviderTransportError on timeout/network. */
  private async post(path: string, body: unknown, token?: string): Promise<Envelope> {
    try {
      const res = await fetch(this.cfg.baseUrl + path, {
        method: "POST",
        headers: { "Content-Type": "application/json;charset=UTF-8", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const env = (await res.json()) as Envelope;
      if (typeof env?.code !== "string") throw new ProviderTransportError("NETWORK");
      return env;
    } catch (e) {
      if (e instanceof ProviderTransportError) throw e;
      throw new ProviderTransportError(e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "TIMEOUT" : "NETWORK");
    }
  }

  private async getToken(): Promise<Token> {
    if (this.token && this.token.expiresAt > this.now()) return this.token;
    this.inflight ??= this.fetchToken().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  private async fetchToken(): Promise<Token> {
    const env = await this.post("/oauth/token", { accountId: this.cfg.accountId, secret: this.cfg.secret });
    if (env.code !== "0000") throw new ProviderApiError(env.code, env.subCode || undefined, env.msg);
    // refresh slightly early so a call never races the expiry
    const t = { value: env.data.accessToken as string, expiresAt: this.now() + (Number(env.data.expires) || 86_400) * 1000 - 60_000 };
    this.token = t;
    return t;
  }

  /** Authenticated call; on 2003/2004 drops the used token, refreshes (single-flight) and retries once. */
  private async call(path: string, body: unknown): Promise<Envelope> {
    for (let attempt = 0; ; attempt++) {
      const t = await this.getToken();
      const env = await this.post(path, body, t.value);
      if ((env.code === "2003" || env.code === "2004") && attempt === 0) {
        if (this.token?.value === t.value) this.token = undefined;
        continue;
      }
      return env;
    }
  }

  private async callOk<T>(path: string, body: unknown): Promise<T> {
    const env = await this.call(path, body);
    if (env.code !== "0000") throw new ProviderApiError(env.code, env.subCode || undefined, env.msg);
    return env.data as T;
  }

  async createOrder(r: { productCode: string; channelOrderNo: string; idempotencyKey: string }): Promise<CreateOrderResult> {
    if (r.channelOrderNo.length > 100) throw new ProviderValidationError("channelOrderNo exceeds 100 characters");
    if (r.idempotencyKey.length > 64) throw new ProviderValidationError("idempotencyKey exceeds 64 characters");
    let env: Envelope;
    try {
      env = await this.call("/eSIMApi/v2/order/create", r);
    } catch (e) {
      if (e instanceof ProviderTransportError) return { kind: "RETRY_SAME_KEY", code: e.reason };
      if (e instanceof ProviderApiError) env = { code: e.code, subCode: e.subCode };
      else throw e;
    }
    if (env.code === "0000" && env.data?.orderNo) return { kind: "ACCEPTED", orderNo: String(env.data.orderNo) };
    const subCode = env.subCode || undefined;
    const kind = classifyCreateError({ code: env.code, subCode });
    if (kind === "BALANCE_HOLD") return { kind, code: "4010" };
    return { kind: kind === "DEFINITIVE" ? "DEFINITIVE" : "RETRY_SAME_KEY", code: env.code, subCode };
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]> {
    return (await this.callOk<{ list?: ProviderOrderInfo[] }>("/eSIMApi/v2/order/orders", q)).list ?? [];
  }

  async terminate(q: { orderNo: string; iccid: string }): Promise<{ ok: true } | { ok: false; subCode: string }> {
    const env = await this.call("/eSIMApi/v2/order/terminate", q);
    if (env.code === "0000") return { ok: true };
    return { ok: false, subCode: env.subCode || env.code };
  }

  async listProducts(pageNum: number, pageSize: number): Promise<{ total: number; list: RawProduct[] }> {
    return this.callOk("/eSIMApi/v2/products/list", { pageNum, pageSize });
  }
}
