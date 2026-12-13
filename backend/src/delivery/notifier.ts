import { Logger } from "@nestjs/common";
import type { Channel } from "../generated/prisma/enums.js";

/** Sends the buyer their eSIM. The QR itself is not passed: `orderLink` carries the order token to the shop's order page. */
export interface BuyerNotifier {
  sendEsim(a: { orderId: string; unitId: string; channel: Channel; buyer: { email?: string; ref?: string }; iccid: string; orderLink: string }): Promise<void>;
}

/**
 * Default BUYER_NOTIFIER (D13 stub): logs order, unit, channel and ICCID only. Never the order link (its token opens the QR
 * page), never buyer details; it is never given the QR.
 */
export class ConsoleNotifier implements BuyerNotifier {
  private readonly log = new Logger("BuyerNotifier");

  async sendEsim(a: Parameters<BuyerNotifier["sendEsim"]>[0]): Promise<void> {
    this.log.log(`eSIM ${a.iccid} ready: ${a.channel} order ${a.orderId}, unit ${a.unitId} (order link sent, token not logged)`);
  }
}

/** One message the demo inbox kept: what the buyer would receive, including the order link (simulator only). */
export type DemoInboxMessage = { at: Date; channel: Channel; orderId: string; unitId: string; iccid: string; orderLink: string };

const INBOX_SIZE = 200;

/**
 * BUYER_NOTIFIER while SIMULATOR_ENABLED: logs exactly like ConsoleNotifier (no token) and keeps the last 200 messages in
 * memory, so the demo can open the buyer's order page from the admin console. Never bound in production.
 */
export class DemoInboxNotifier implements BuyerNotifier {
  private readonly console = new ConsoleNotifier();
  private readonly inbox: DemoInboxMessage[] = [];

  constructor(private readonly clock: () => Date) {}

  async sendEsim(a: Parameters<BuyerNotifier["sendEsim"]>[0]): Promise<void> {
    await this.console.sendEsim(a);
    this.inbox.push({ at: this.clock(), channel: a.channel, orderId: a.orderId, unitId: a.unitId, iccid: a.iccid, orderLink: a.orderLink });
    if (this.inbox.length > INBOX_SIZE) this.inbox.shift();
  }

  /** Newest first; only the order's messages when `orderId` is given. */
  messages(orderId?: string): DemoInboxMessage[] {
    return this.inbox.filter((m) => !orderId || m.orderId === orderId).reverse();
  }
}
