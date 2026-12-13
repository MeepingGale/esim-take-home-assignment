import type { BuyerNotifier } from "../../src/delivery/notifier.js";

type Sent = Parameters<BuyerNotifier["sendEsim"]>[0];

/** Records every successful send in `sent`; `failNext(n)` makes the next n sends throw (nothing recorded for them). */
export class RecordingNotifier implements BuyerNotifier {
  sent: Sent[] = [];
  private failures = 0;

  failNext(n = 1): this {
    this.failures = n;
    return this;
  }

  async sendEsim(a: Sent): Promise<void> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error("notifier unavailable");
    }
    this.sent.push(a);
  }
}
