import type { ChannelGateway } from "../../src/channels/gateway.js";

type PushCall = Parameters<ChannelGateway["pushPrices"]>;
/** A cancelLines or ship call, tagged with its method. */
export type FulfilmentCall = ({ op: "cancelLines" } & Parameters<ChannelGateway["cancelLines"]>[0]) | ({ op: "ship" } & Parameters<ChannelGateway["ship"]>[0]);

/** The calls with each ship's line ids sorted (their order follows the order's items and means nothing). */
export const sortedLineIds = (calls: FulfilmentCall[]): FulfilmentCall[] => calls.map((c) => (c.op === "ship" ? { ...c, fulfilledLineIds: [...c.fulfilledLineIds].sort() } : c));

/** Records every call; `failing` maps productCode -> reason for scripted push failures. */
export class FakeGateway implements ChannelGateway {
  pushCalls: PushCall[] = [];
  /** cancelLines and ship calls, in the order they were made. */
  fulfilment: FulfilmentCall[] = [];
  cancellationAnswers: { externalOrderId: string; accept: boolean }[] = [];
  failing = new Map<string, string>();

  constructor(public channel: "SHOPEE" | "LAZADA") {}

  get calls() {
    return this.pushCalls;
  }

  async pushPrices(...[listing, prices]: PushCall) {
    this.pushCalls.push([listing, prices]);
    const ok: string[] = [];
    const failed: { productCode: string; reason: string }[] = [];
    for (const p of prices) {
      const reason = this.failing.get(p.productCode);
      if (reason) failed.push({ productCode: p.productCode, reason });
      else ok.push(p.productCode);
    }
    return { ok, failed };
  }

  async cancelLines(o: Parameters<ChannelGateway["cancelLines"]>[0]) {
    this.fulfilment.push({ op: "cancelLines", ...o });
  }

  async ship(o: Parameters<ChannelGateway["ship"]>[0]) {
    this.fulfilment.push({ op: "ship", ...o });
  }

  async answerCancellation(o: { externalOrderId: string }, accept: boolean) {
    this.cancellationAnswers.push({ externalOrderId: o.externalOrderId, accept });
  }
}
