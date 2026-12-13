import { Injectable } from "@nestjs/common";
import { dec, round2, type Decimal } from "../common/money.js";
import type { Channel } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { ProfitService } from "../profit/profit.service.js";

export type ProfitReportRow = {
  dayMyt: string;
  channel: Channel;
  destinationKey: string;
  orders: number;
  /** Every eSIM ordered. */
  unitsOrdered: number;
  /** eSIMs the provider issued (bought); a FAILED one never was, and its PROVIDER_FAILURE refund is not a refund of a sale. */
  unitsSold: number;
  unitsFailed: number;
  /** Sold eSIMs with a COMPLETED refund. */
  unitsRefunded: number;
  /** unitsRefunded ÷ unitsSold, 4 dp. */
  refundRate: string;
  revenueMyr: string;
  costMyr: string;
  /** Provider credits, converted at each unit's purchase FX. */
  creditsMyr: string;
  /** revenueMyr − costMyr + creditsMyr as shown (each rounded to the cent first, like an order's own profit). */
  profitMyr: string;
  provisional: boolean;
};

export type ProfitReportTotals = Omit<ProfitReportRow, "dayMyt" | "channel" | "destinationKey">;

const MYT_OFFSET_MS = 8 * 3600 * 1000; // Asia/Kuala_Lumpur is UTC+8 all year (no DST)
const DAY_MS = 24 * 3600 * 1000;
const mytDay = (d: Date) => new Date(d.getTime() + MYT_OFFSET_MS).toISOString().slice(0, 10);

type Sums = Pick<ProfitReportRow, "orders" | "unitsOrdered" | "unitsSold" | "unitsFailed" | "unitsRefunded" | "provisional"> & { revenue: Decimal; cost: Decimal; credits: Decimal };
type Acc = Sums & Pick<ProfitReportRow, "dayMyt" | "channel" | "destinationKey">;
const zero = (): Sums => ({ orders: 0, unitsOrdered: 0, unitsSold: 0, unitsFailed: 0, unitsRefunded: 0, provisional: false, revenue: dec(0), cost: dec(0), credits: dec(0) });
const add = (t: Sums, r: Sums): Sums => ({
  orders: t.orders + r.orders,
  unitsOrdered: t.unitsOrdered + r.unitsOrdered,
  unitsSold: t.unitsSold + r.unitsSold,
  unitsFailed: t.unitsFailed + r.unitsFailed,
  unitsRefunded: t.unitsRefunded + r.unitsRefunded,
  provisional: t.provisional || r.provisional,
  revenue: t.revenue.plus(r.revenue),
  cost: t.cost.plus(r.cost),
  credits: t.credits.plus(r.credits),
});

@Injectable()
export class ReportsService {
  constructor(
    private readonly db: PrismaService,
    private readonly profit: ProfitService,
  ) {}

  /** `from`/`to` are MYT calendar dates (the UTC date part of each Date), both inclusive. */
  async profitReport(range: { from: Date; to: Date }): Promise<{ rows: ProfitReportRow[]; totals: ProfitReportTotals }> {
    const start = new Date(range.from.getTime() - MYT_OFFSET_MS);
    const end = new Date(range.to.getTime() + DAY_MS - MYT_OFFSET_MS);
    const orders = await this.db.order.findMany({
      where: { paidAt: { gte: start, lt: end } },
      // the first line decides the destination: lowest externalLineId (website "1", "2", …; marketplace line ids), never the random row id
      select: {
        id: true,
        channel: true,
        paidAt: true,
        items: {
          orderBy: { externalLineId: "asc" },
          select: { productCode: true, units: { select: { status: true, issuedAt: true, refundUnit: { select: { refund: { select: { status: true } } } } } } },
        },
      },
    });
    const destinations = new Map((await this.db.providerProduct.findMany({ select: { productCode: true, destinationKey: true } })).map((p) => [p.productCode, p.destinationKey]));

    const rows = new Map<string, Acc>();
    for (const o of orders) {
      const first = o.items[0];
      if (!first) continue;
      const destinationKey = destinations.get(first.productCode) ?? "UNKNOWN";
      const dayMyt = mytDay(o.paidAt);
      const key = `${dayMyt}|${o.channel}|${destinationKey}`;
      const p = await this.profit.computeOrderProfit(o.id);
      const units = o.items.flatMap((i) => i.units);
      const sold = units.filter((u) => u.issuedAt !== null);
      const order: Sums = {
        orders: 1,
        unitsOrdered: units.length,
        unitsSold: sold.length,
        unitsFailed: units.filter((u) => u.status === "FAILED").length,
        unitsRefunded: sold.filter((u) => u.refundUnit?.refund.status === "COMPLETED").length,
        provisional: !p.revenueFinal,
        revenue: dec(p.revenueMyr),
        cost: dec(p.esimCostMyr),
        credits: dec(p.providerCreditsMyr),
      };
      rows.set(key, { dayMyt, channel: o.channel, destinationKey, ...add(rows.get(key) ?? zero(), order) });
    }
    const sorted = [...rows.values()].sort((a, b) => (a.dayMyt === b.dayMyt ? (a.channel === b.channel ? cmp(a.destinationKey, b.destinationKey) : cmp(a.channel, b.channel)) : cmp(a.dayMyt, b.dayMyt)));
    const total = sorted.reduce<Sums>(add, zero());
    const view = (s: Sums): ProfitReportTotals => {
      const [revenue, cost, credits] = [round2(s.revenue), round2(s.cost), round2(s.credits)];
      return {
        orders: s.orders,
        unitsOrdered: s.unitsOrdered,
        unitsSold: s.unitsSold,
        unitsFailed: s.unitsFailed,
        unitsRefunded: s.unitsRefunded,
        refundRate: s.unitsSold === 0 ? "0.0000" : dec(s.unitsRefunded).div(s.unitsSold).toDecimalPlaces(4).toFixed(4),
        revenueMyr: revenue.toFixed(2),
        costMyr: cost.toFixed(2),
        creditsMyr: credits.toFixed(2),
        profitMyr: revenue.minus(cost).plus(credits).toFixed(2), // from the shown figures, so the row adds up
        provisional: s.provisional,
      };
    };
    return { rows: sorted.map((r) => ({ dayMyt: r.dayMyt, channel: r.channel, destinationKey: r.destinationKey, ...view(r) })), totals: view(total) };
  }
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
