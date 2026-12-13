import { Inject, Injectable } from "@nestjs/common";
import { dec, round2, type Decimal } from "../common/money.js";
import { APP_CONFIG } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import type { Channel } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";

export type ProfitBreakdown = {
  orderId: string;
  channel: Channel;
  currency: "MYR";
  revenueMyr: string;
  revenueSource: string;
  revenueFinal: boolean;
  esimCostMyr: string;
  providerCreditsMyr: string;
  providerCreditsPending: number;
  buyerRefundsMyr: string;
  profitMyr: string;
  fxNote: string;
};

const sum = (xs: Decimal[]): Decimal => xs.reduce((a, b) => a.plus(b), dec(0));

@Injectable()
export class ProfitService {
  constructor(
    private readonly db: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * profit = revenue − eSIM cost + provider credits (D10, D11). Each figure is rounded half-up to 2 dp first and the profit
   * is computed from the rounded figures, so it adds up exactly as shown (the same rule as the report rows).
   */
  async computeOrderProfit(orderId: string): Promise<ProfitBreakdown> {
    const order = await this.db.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        settlements: true,
        refunds: { where: { status: "COMPLETED" }, select: { buyerRefundMyr: true } },
        items: { include: { units: { include: { refundUnit: true } } } },
      },
    });
    const units = order.items.flatMap((i) => i.units);
    const issued = units.filter((u) => u.issuedAt !== null);
    const buyerRefunds = sum(order.refunds.map((r) => r.buyerRefundMyr));
    const esimCost = sum(issued.map((u) => u.costUsd.times(u.fxUsdMyr)));
    const refundUnits = units.flatMap((u) => (u.refundUnit ? [{ ru: u.refundUnit, unit: u }] : []));
    const credits = sum(refundUnits.flatMap(({ ru, unit }) => (ru.providerCreditUsd ? [ru.providerCreditUsd.times(unit.fxUsdMyr)] : [])));
    const pending = refundUnits.filter(({ ru, unit }) => unit.issuedAt !== null && ru.providerCreditUsd === null).length;

    const { revenue, source, final } = this.revenue(order, buyerRefunds);
    const rates = [...new Set(issued.concat(refundUnits.map((x) => x.unit)).map((u) => u.fxUsdMyr.toFixed(8)))];
    const rateText = rates.length === 1 ? `at each unit's purchase-time USD→MYR rate (${rates[0]})` : rates.length === 0 ? "at each unit's purchase-time USD→MYR rate" : "at per-unit purchase-time USD→MYR rates";
    const [revenueMyr, esimCostMyr, creditsMyr] = [round2(revenue), round2(esimCost), round2(credits)];
    return {
      orderId,
      channel: order.channel,
      currency: "MYR",
      revenueMyr: revenueMyr.toFixed(2),
      revenueSource: source,
      revenueFinal: final,
      esimCostMyr: esimCostMyr.toFixed(2),
      providerCreditsMyr: creditsMyr.toFixed(2),
      providerCreditsPending: pending,
      buyerRefundsMyr: round2(buyerRefunds).toFixed(2),
      profitMyr: revenueMyr.minus(esimCostMyr).plus(creditsMyr).toFixed(2),
      fxNote: `eSIM cost and provider credits converted ${rateText}; marketplace payouts assumed MYR`,
    };
  }

  private revenue(order: { channel: Channel; totalPaidMyr: Decimal; settlements: { source: string; amountMyr: Decimal; final: boolean }[] }, buyerRefunds: Decimal) {
    const lines = order.settlements.filter((s) => (order.channel === "SHOPEE" ? s.source === "SHOPEE_ESCROW" : order.channel === "LAZADA" && s.source === "LAZADA_FINANCE"));
    if (order.channel === "WEBSITE") {
      // websiteGatewayFeePct is a fraction of the amount paid (0.029 = 2.9 %)
      const revenue = order.totalPaidMyr.minus(buyerRefunds).minus(order.totalPaidMyr.times(this.config.websiteGatewayFeePct));
      return { revenue, source: "website.paid_minus_refunds_and_gateway_fee", final: true };
    }
    if (lines.length === 0) return { revenue: order.totalPaidMyr.minus(buyerRefunds), source: `${order.channel.toLowerCase()}.provisional_paid_minus_refunds`, final: false };
    const source = order.channel === "SHOPEE" ? "shopee.escrow_amount_after_adjustment" : "lazada.finance.transaction_details";
    return { revenue: sum(lines.map((l) => l.amountMyr)), source, final: lines.every((l) => l.final) };
  }
}
