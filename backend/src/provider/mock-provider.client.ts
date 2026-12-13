import { readFileSync } from "node:fs";
import { Logger } from "@nestjs/common";
import type { RawProduct } from "../catalogue/normalize.js";
import type { AppConfig } from "../config/app-config.js";
import type { CreateOrderResult, ProviderClient, ProviderOrderInfo } from "./client.js";
import { signProvider } from "./signature.js";

type Issued = {
  orderNo: string;
  iccid: string;
  qrCode: string;
  channelOrderNo: string;
  productCode: string;
  createdTime: string;
  orderStatus: string;
  profileStatus: string;
};

const isoSeconds = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/** eventType-4 profile states the simulator sends, as the order lookup reports them (provider API §5.2 `profileStatus`). */
const PROFILE_STATUS = { Installed: "downloaded", Enabled: "activated" } as const;
export type UsageProfileState = keyof typeof PROFILE_STATUS;
/** Order states in which the provider allows a terminate (provider API §5.6); anything else answers 5003. */
const TERMINABLE = new Set(["INUSE", "USED"]);

type Post = (url: string, body: string) => Promise<unknown>;
const fetchPost: Post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });

/** In-process provider for PROVIDER_MODE=mock: accepts orders, then POSTs a signed eventType-1 webhook back. */
export class MockProviderClient implements ProviderClient {
  private log = new Logger("MockProvider");
  private byKey = new Map<string, Issued>();
  /** Starts at the epoch second so provider order numbers and ICCIDs stay unique across restarts of an app whose database persists. */
  private counter = Math.floor(Date.now() / 1000);
  private failNext: string | null = null;
  private failsLeft = 0;
  private products?: RawProduct[];
  private lastBody: string | null = null;
  private dropNext = false;

  constructor(
    private cfg: Pick<AppConfig["provider"], "webhookSecret" | "webhookTarget" | "mockDelayMs">,
    private productsPath: URL = new URL("../../data/provider-products.json", import.meta.url),
    /** Delivers a signed webhook body to the target; a test or the simulator may swap it. */
    private post: Post = fetchPost,
  ) {}

  /** The exact body (already signed) of the last webhook sent, for the simulator's replay. */
  lastWebhook(): string | null {
    return this.lastBody;
  }

  /** The next issuance webhook is not sent (a lost webhook); the eSIM is still issued, so an order lookup finds it. */
  dropNextWebhook(): void {
    this.dropNext = true;
  }

  /** The product list, mutable: the simulator changes a cost here and the next catalogue sync reads it. */
  private catalogue(): RawProduct[] {
    this.products ??= JSON.parse(readFileSync(this.productsPath, "utf8")).data.list as RawProduct[];
    return this.products;
  }

  /** Sets a product's net price (USD, a validated decimal string); returns the previous one, or null for an unknown product. */
  setNetPrice(productCode: string, netPriceUsd: string): string | null {
    const p = this.catalogue().find((x) => x.productCode === productCode);
    if (!p) return null;
    const previous = String(p.netPrice);
    p.netPrice = Number(netPriceUsd);
    return previous;
  }

  /**
   * The buyer starts or stops using an eSIM: the order lookup reports the new state from now on, and the signed webhooks the
   * provider sends about it are returned (eventType 4 for the profile when given, then eventType 5), millisecond timestamps.
   */
  usageEvents(u: { orderNo: string; iccid: string; orderStatus: string; profileState?: UsageProfileState }): string[] {
    const o = this.find(u.orderNo);
    if (o) {
      o.orderStatus = u.orderStatus;
      if (u.profileState) o.profileStatus = PROFILE_STATUS[u.profileState];
    }
    const at = new Date().toISOString();
    const events: Record<string, unknown>[] = [];
    if (u.profileState) {
      events.push({ code: "0000", msg: "success", timestamp: at, data: { eventType: 4, businessType: "ESIM", data: [{ iccid: u.iccid, state: u.profileState, updateTime: at, iccidOrderList: [u.orderNo] }] } });
    }
    events.push({
      code: "0000",
      msg: "success",
      timestamp: at,
      data: { eventType: 5, businessType: "ESIM", data: [{ orderNo: u.orderNo, channelOrderNo: o?.channelOrderNo, iccid: u.iccid, orderStatus: u.orderStatus, statusChangeTime: at }] },
    });
    return events.map((body) => {
      body.sign = signProvider(body, this.cfg.webhookSecret);
      this.lastBody = JSON.stringify(body);
      return this.lastBody;
    });
  }

  private find(orderNo: string): Issued | undefined {
    return [...this.byKey.values()].find((o) => o.orderNo === orderNo);
  }

  /** The next `count` issue events fail with `code`; a null code clears it. */
  setFailNext(code: string | null, count = 1): void {
    this.failNext = code;
    this.failsLeft = code === null ? 0 : count;
  }

  async createOrder(r: { productCode: string; channelOrderNo: string; idempotencyKey: string }): Promise<CreateOrderResult> {
    const existing = this.byKey.get(r.idempotencyKey);
    if (existing) return { kind: "ACCEPTED", orderNo: existing.orderNo };
    const n = ++this.counter;
    const issued: Issued = {
      orderNo: `PVMOCK${n}`,
      iccid: `89852342714${String(n % 1e9).padStart(9, "0")}`,
      qrCode: `LPA:1$rsp.mock.example$${n.toString(16).toUpperCase().padStart(32, "0")}`,
      channelOrderNo: r.channelOrderNo,
      productCode: r.productCode,
      createdTime: isoSeconds(new Date()),
      orderStatus: "NOTACTIVE",
      profileStatus: "nodownload",
    };
    this.byKey.set(r.idempotencyKey, issued);
    const failCode = this.failsLeft > 0 ? this.failNext : null;
    if (failCode !== null) this.failsLeft -= 1;
    setTimeout(() => void this.sendIssueEvent(r.idempotencyKey, issued, failCode), this.cfg.mockDelayMs).unref();
    return { kind: "ACCEPTED", orderNo: issued.orderNo };
  }

  private async sendIssueEvent(idempotencyKey: string, o: Issued, failCode: string | null): Promise<void> {
    const body: Record<string, unknown> = failCode
      ? { code: failCode, msg: "issue failed", timestamp: isoSeconds(new Date()), data: { eventType: 1, businessType: "ESIM", idempotencyKey, orderInfo: { channelOrderNo: o.channelOrderNo } } }
      : {
          code: "0000",
          msg: "success",
          timestamp: isoSeconds(new Date()),
          data: {
            eventType: 1,
            businessType: "ESIM",
            idempotencyKey,
            orderInfo: {
              orderNo: o.orderNo,
              channelOrderNo: o.channelOrderNo,
              iccid: o.iccid,
              qrCode: o.qrCode,
              latestActivationTime: isoSeconds(new Date(Date.now() + 60 * 86_400_000)),
              createdTime: o.createdTime,
              orderType: "DAILY",
            },
          },
        };
    body.sign = signProvider(body, this.cfg.webhookSecret);
    if (this.dropNext) {
      this.dropNext = false;
      this.log.warn(`issue webhook for ${o.channelOrderNo} dropped (simulated loss); reconciliation finds the order`);
      return;
    }
    this.lastBody = JSON.stringify(body);
    try {
      await this.post(this.cfg.webhookTarget, this.lastBody);
    } catch (e) {
      this.log.warn(`webhook delivery failed: ${(e as Error).message}`);
    }
  }

  async findOrders(q: { orderNo?: string; iccid?: string; channelOrderNo?: string }): Promise<ProviderOrderInfo[]> {
    return [...this.byKey.values()]
      .filter((o) => (q.orderNo && o.orderNo === q.orderNo) || (q.iccid && o.iccid === q.iccid) || (q.channelOrderNo && o.channelOrderNo === q.channelOrderNo))
      .map((o) => ({
        orderNo: o.orderNo,
        channelOrderNo: o.channelOrderNo,
        productCode: o.productCode,
        orderStatus: o.orderStatus,
        profileStatus: o.profileStatus,
        createdTime: o.createdTime,
        qrCode: o.qrCode,
        cardInfo: { iccid: o.iccid },
      }));
  }

  /** Only a plan in use (INUSE or USED) can be terminated; it then reports TERMINATION. Anything else answers 5003. */
  async terminate(q: { orderNo: string; iccid: string }): Promise<{ ok: true } | { ok: false; subCode: string }> {
    const o = this.find(q.orderNo);
    if (!o || o.iccid !== q.iccid || !TERMINABLE.has(o.orderStatus)) return { ok: false, subCode: "5003" };
    o.orderStatus = "TERMINATION";
    return { ok: true };
  }

  async listProducts(pageNum: number, pageSize: number): Promise<{ total: number; list: RawProduct[] }> {
    const products = this.catalogue();
    return { total: products.length, list: products.slice((pageNum - 1) * pageSize, pageNum * pageSize).map((p) => ({ ...p })) };
  }
}
