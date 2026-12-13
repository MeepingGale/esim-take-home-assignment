import { Inject, Injectable, Logger } from "@nestjs/common";
import { DomainError } from "../common/domain-error.js";
import { dec, round2, type Decimal } from "../common/money.js";
import { CLOCK, PROVIDER_CLIENT } from "../common/tokens.js";
import { DeliveryService, orderOutcome } from "../delivery/delivery.service.js";
import { Prisma, type RefundUnit } from "../generated/prisma/client.js";
import type { Channel, OrderStatus, RefundCase, UnitStatus } from "../generated/prisma/enums.js";
import { PrismaService } from "../prisma/prisma.service.js";
import type { ProviderClient } from "../provider/client.js";
import type { NormalizedRefund } from "./types.js";

type Tx = Prisma.TransactionClient;

const MAX_TRIES = 3;
const BATCH = 100;
const OPEN_ORDER: OrderStatus[] = ["RECEIVED", "FULFILLING"];
/** D8: a delivered eSIM still counts as unused when the provider says NOTACTIVE and the profile was never installed. */
const UNUSED_PROFILES = new Set(["ungenerated", "nodownload", "Released"]);
/** Provider order states in which a plan can be terminated (provider API §5.6). */
const TERMINABLE = new Set(["INUSE", "USED"]);

/** The unit's state when it was refunded; stored as JSON in RefundUnit.usageAtRefund. */
type Usage = { unitStatus: UnitStatus; orderStatus: string | null; profileStatus: string | null; source: "live" | "stored" };
type Live = { orderStatus: string; profileStatus: string | null };

const UNIT_FIELDS = { id: true, orderItemId: true, unitIndex: true, status: true, providerOrderNo: true, iccid: true, providerOrderStatus: true, profileState: true } as const;
type UnitRow = Prisma.EsimUnitGetPayload<{ select: typeof UNIT_FIELDS }>;
const ORDER_FIELDS = {
  id: true,
  channel: true,
  items: { select: { id: true, externalLineId: true, productCode: true, unitPriceMyr: true, _count: { select: { units: true } } } },
} as const;
type OrderRef = Prisma.OrderGetPayload<{ select: typeof ORDER_FIELDS }>;
type RefundLine = NormalizedRefund["lines"][number];
type Picked = { unit: UnitRow; amount: Decimal; paid: Decimal };
/** A FAILED unit whose PROVIDER_FAILURE refund a channel refund supersedes (the marketplace cancelled the line we reported failed). */
type Absorbed = { unitId: string; refundUnitId: string; refundId: string; amount: Decimal };
/**
 * What a new refund takes: units it holds, FAILED units it absorbs, and the line shares recorded on the refund without a unit
 * of it (absorbed units' shares, and lines of an unmapped SKU, which bought nothing).
 */
type Selection = { picked: Picked[]; absorbed: Absorbed[]; unattributedMyr: Decimal };
/** Buyer amounts for a COMPLETED decision: admin overrides per unit, or the marketplace's final report, re-split per unit. */
type Amounts = { overrides?: { unitId: string; amountMyr: Decimal }[]; reportLines?: RefundLine[] };
/** A refunded unit as the after-commit steps need it. */
type Held = { refundUnitId?: string; unitId: string; providerOrderNo: string | null; iccid: string | null; orderStatus: string | null };
type Terminable = { refundUnitId: string; unitId: string; providerOrderNo: string; iccid: string };

/** A unit was taken by a concurrent refund between selection and hold: the whole transaction is retried. */
class UnitTaken extends Error {}

const isRetryable = (e: unknown) =>
  e instanceof UnitTaken || (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2002" || e.code === "P2034"));

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const sum = (amounts: Iterable<Decimal>, from: Decimal = dec(0)) => [...amounts].reduce((s, a) => s.plus(a), from);

/** `raw` of a PROVIDER_FAILURE refund; `supersededBy` names the channel refund whose reported amount replaced ours. */
const providerFailureRaw = (unitId: string, supersededBy?: string): Prisma.InputJsonValue =>
  supersededBy ? { reason: "PROVIDER_FAILURE", unitId, supersededBy } : { reason: "PROVIDER_FAILURE", unitId };

/** `total` over n units: each gets total ÷ n rounded down to the cent, the last unit takes the remainder. */
function split(total: Decimal, n: number): Decimal[] {
  const t = round2(total);
  const each = t.div(n).toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN);
  return Array.from({ length: n }, (_, i) => (i < n - 1 ? each : t.minus(each.times(n - 1))));
}

/** Admin-entered amount: a decimal number with at most 2 decimal places (range checks are the caller's). */
function parseAmount(v: string): Decimal {
  if (!/^-?\d+(\.\d+)?$/.test(v.trim())) throw new DomainError("INVALID_AMOUNT");
  const d = dec(v.trim());
  if (d.decimalPlaces() > 2) throw new DomainError("INVALID_AMOUNT");
  return d;
}

/** The order line a refund line is for: matched by externalLineId, else productCode. */
function itemOf<T extends { externalLineId: string; productCode: string }>(items: T[], l: RefundLine): T {
  const item = items.find((i) => (l.externalLineId !== undefined ? i.externalLineId === l.externalLineId : i.productCode === l.productCode));
  if (!item) throw new DomainError("UNKNOWN_REFUND_LINE", { externalLineId: l.externalLineId, productCode: l.productCode });
  return item;
}

/** Not delivered first, then delivered but provider NOTACTIVE, then the rest; lowest unitIndex within each. */
function preference(u: UnitRow): number {
  if (u.status !== "DELIVERED") return 0;
  return u.providerOrderStatus === "NOTACTIVE" ? 1 : 2;
}

function usageOf(unitStatus: UnitStatus, stored: { providerOrderStatus: string | null; profileState: string | null }, live: Live | null | undefined): Usage {
  return live
    ? { unitStatus, orderStatus: live.orderStatus, profileStatus: live.profileStatus, source: "live" }
    : { unitStatus, orderStatus: stored.providerOrderStatus, profileStatus: stored.profileState, source: "stored" };
}

/** D8 suggestion: BEFORE_ACTIVATION when not delivered, or provider NOTACTIVE with an uninstalled profile; else AFTER_USE. */
function refundCaseOf(u: Usage): RefundCase {
  if (u.unitStatus !== "DELIVERED") return "BEFORE_ACTIVATION";
  return u.orderStatus === "NOTACTIVE" && u.profileStatus !== null && UNUSED_PROFILES.has(u.profileStatus) ? "BEFORE_ACTIVATION" : "AFTER_USE";
}

@Injectable()
export class RefundsService {
  private readonly log = new Logger(RefundsService.name);

  constructor(
    private readonly db: PrismaService,
    @Inject(PROVIDER_CLIENT) private readonly provider: ProviderClient,
    private readonly delivery: DeliveryService,
    @Inject(CLOCK) private readonly clock: () => Date,
  ) {}

  /**
   * Idempotent on (channel, externalRefundId): a repeat only moves REQUESTED → COMPLETED|REJECTED, and a COMPLETED repeat
   * takes the buyer amounts from its (final) report. A new refund holds its units (`refundHold`) in the transaction that
   * inserts its RefundUnit rows; COMPLETED also makes them REFUNDED. Units are the given `unitIds`, or per line: FAILED
   * units already refunded for provider failure are absorbed first (their buyer amount is superseded by this refund's, so it
   * counts once), then not delivered, then provider NOTACTIVE, then the lowest unitIndex, never one that already has a
   * RefundUnit. A line that maps to no unit (unmapped SKU) is recorded on the refund without units. A unit taken concurrently
   * retries the whole transaction (at most 3 tries); a rejection gives superseded provider-failure amounts back.
   */
  async requestRefund(r: NormalizedRefund): Promise<{ refundId: string; created: boolean }> {
    const order = await this.db.order.findUnique({ where: { channel_externalOrderId: { channel: r.channel, externalOrderId: r.externalOrderId } }, select: ORDER_FIELDS });
    if (!order) throw new DomainError("ORDER_NOT_FOUND");
    for (const l of r.lines) {
      if (!Number.isInteger(l.quantity) || l.quantity < 1) throw new DomainError("INVALID_REFUND_LINE", l);
      if (l.buyerAmountMyr.lt(0)) throw new DomainError("INVALID_AMOUNT", l);
    }
    const existing = await this.findRefund(r.channel, r.externalRefundId);
    if (existing) return this.repeat(existing, order.id, r);

    // Live usage of the units this refund will most likely take, looked up before the transaction (no provider HTTP inside
    // it). Selection errors here are left to the transaction, which first checks for a concurrent copy of this refund.
    const live = new Map<string, Live | null>();
    if (r.status !== "REJECTED") {
      const likely = await this.pickUnits(this.db, order, r).catch((e: unknown) => {
        if (e instanceof DomainError) return { picked: [] };
        throw e;
      });
      for (const p of likely.picked) live.set(p.unit.id, await this.liveStatus(p.unit.providerOrderNo));
    }

    for (let attempt = 1; ; attempt++) {
      let res: Awaited<ReturnType<RefundsService["insert"]>>;
      try {
        res = await this.db.$transaction((tx) => this.insert(tx, order, r, live));
      } catch (e) {
        if (!isRetryable(e)) throw e;
        if (attempt < MAX_TRIES) continue;
        throw new DomainError("REFUND_CONFLICT");
      }
      if (res === "EXISTS") return this.repeat((await this.findRefund(r.channel, r.externalRefundId))!, order.id, r);
      if (r.status === "COMPLETED") await this.afterCompleted(order.id, res.held);
      return { refundId: res.refundId, created: true };
    }
  }

  /**
   * D9, shared by the marketplaces: a buyer cancellation before fulfilment. Returns whether to ACCEPT it.
   * `lineIds` (externalLineIds) scopes everything below to those lines (a Lazada buyer cancels single items); omitted = the whole order.
   * - any unit held by a still-REQUESTED refund → false, nothing written (that refund may yet be rejected and its unit delivered);
   * - units without a refund get one COMPLETED refund (`externalRefundId`, see `cancellationOf`) with `requireUndelivered`, so
   *   a delivery racing it rolls it back (→ false); accepting only ever follows a committed refund;
   * - nothing left to refund (all units REFUNDED by COMPLETED refunds, hence held: no delivery can race) → accept only if no
   *   unit was ever delivered. An order we never stored is accepted.
   */
  async cancelOrderIfUndelivered(channel: Channel, externalOrderId: string, externalRefundId: string, lineIds?: string[]): Promise<boolean> {
    const c = await this.cancellationOf(channel, externalOrderId, lineIds);
    if (!c) return true;
    if (c.units.some((u) => u.refundUnit?.refund.status === "REQUESTED")) {
      this.log.warn(`cancellation of ${channel} order ${externalOrderId} rejected: a refund of it is still pending`);
      return false;
    }
    if (c.units.some((u) => u.deliveredAt !== null || u.status === "DELIVERED")) return false;
    if (c.unitIds.length === 0) return true;
    try {
      await this.requestRefund({
        channel,
        externalRefundId,
        externalOrderId,
        status: "COMPLETED",
        lines: c.lines,
        unitIds: c.unitIds,
        requireUndelivered: true,
        cancellation: { lineIds },
        raw: { reason: "buyer cancellation accepted (D9)" },
      });
      return true;
    } catch (e) {
      if (e instanceof DomainError && e.code === "ALREADY_DELIVERED") return false;
      throw e;
    }
  }

  /**
   * A cancellation the marketplace already carried out (Shopee order CANCELLED, Lazada CANCEL reverse refunded): the buyer
   * was refunded, so every unit of the cancelled lines (`lineIds`, omitted = the whole order) that no refund holds yet gets
   * one COMPLETED refund, delivered units included (held: never delivered again, QR no longer shown). `externalRefundId` is
   * the one D9 uses, so a cancellation we accepted earlier is not recorded twice. Units held by a still-REQUESTED refund are
   * left to it. An order we never stored, or one with nothing left to refund, records nothing. A whole-order cancellation
   * then closes the order if it is open, also when nothing was left to refund: the refund may have committed while a
   * completion retry held the order, which that retry then handed back open (it would keep trying to ship a cancelled order).
   * Finally, an order left with every unit refunded is CANCELLED whatever its status (see `cancelIfNothingKept`).
   */
  async recordPlatformCancellation(channel: Channel, externalOrderId: string, externalRefundId: string, lineIds?: string[]): Promise<void> {
    const c = await this.cancellationOf(channel, externalOrderId, lineIds);
    if (!c) return;
    if (c.unitIds.length > 0) {
      await this.requestRefund({ channel, externalRefundId, externalOrderId, status: "COMPLETED", lines: c.lines, unitIds: c.unitIds, cancellation: { lineIds }, raw: { reason: "cancelled by the marketplace" } });
    }
    if (!lineIds) await this.db.order.updateMany({ where: { channel, externalOrderId, status: { in: OPEN_ORDER } }, data: { status: "CANCELLED" } });
    await this.cancelIfNothingKept(channel, externalOrderId);
  }

  /**
   * After a cancellation the marketplace carried out: when every unit of the order has a COMPLETED refund (REFUNDED, or FAILED
   * with its provider-failure refund, D6), the buyer keeps nothing of it, so the order is CANCELLED whatever its status,
   * COMPLETED and PARTIALLY_FAILED included. Such units never change again, so a completion that hands its claim back later
   * (conditional on the status it set) leaves the order CANCELLED. Returns and website refunds never call this.
   */
  private async cancelIfNothingKept(channel: Channel, externalOrderId: string): Promise<void> {
    const order = { channel, externalOrderId };
    const [units, kept] = await Promise.all([
      this.db.esimUnit.count({ where: { orderItem: { order } } }),
      this.db.esimUnit.count({ where: { orderItem: { order }, NOT: { refundUnit: { is: { refund: { status: "COMPLETED" } } } } } }),
    ]);
    if (units > 0 && kept === 0) await this.db.order.updateMany({ where: { ...order, status: { not: "CANCELLED" } }, data: { status: "CANCELLED" } });
  }

  /** Admin decision on a REQUESTED refund, optionally setting the buyer amount per unit. Repeating the same decision is a no-op. */
  async complete(refundId: string, buyerAmounts: { unitId: string; amountMyr: string }[] = []): Promise<void> {
    await this.decide(refundId, "COMPLETED", { overrides: buyerAmounts.map((a) => ({ unitId: a.unitId, amountMyr: parseAmount(a.amountMyr) })) });
  }

  async reject(refundId: string): Promise<void> {
    await this.decide(refundId, "REJECTED");
  }

  /**
   * D6: a unit that failed for good gets a COMPLETED PROVIDER_FAILURE refund (buyer = unit price, provider credit 0), then the
   * order completes if this was its last open unit. Idempotent; a unit already held by another refund is left to that one.
   * Never throws: its callers have already committed the failure.
   */
  async recordProviderFailure(unitId: string): Promise<void> {
    await this.providerFailureRefund(unitId);
  }

  /** What the provider credited back for one refunded unit (null = pending, 0 = nothing). Overwriting updates who and when. */
  async recordProviderCredit(refundUnitId: string, amountUsd: string, by: string): Promise<RefundUnit> {
    const ru = await this.db.refundUnit.findUnique({ where: { id: refundUnitId }, select: { refund: { select: { status: true } }, unit: { select: { costUsd: true } } } });
    if (!ru) throw new DomainError("REFUND_UNIT_NOT_FOUND");
    const amount = parseAmount(amountUsd);
    if (amount.lt(0) || amount.gt(ru.unit.costUsd)) throw new DomainError("CREDIT_OUT_OF_RANGE", { min: "0.00", max: ru.unit.costUsd.toFixed(2) });
    if (ru.refund.status !== "COMPLETED") throw new DomainError("REFUND_NOT_COMPLETED");
    return this.db.refundUnit.update({ where: { id: refundUnitId }, data: { providerCreditUsd: amount, providerCreditAt: this.clock(), providerCreditBy: by } });
  }

  /**
   * Sweep: units of COMPLETED refunds whose provider plan is in use (stored INUSE|USED) and that have no terminate result,
   * e.g. the process stopped between the refund's commit and its terminate call. Terminates outside any transaction and
   * stores the result. Returns how many results got stored.
   */
  async terminatePending(): Promise<number> {
    const due = await this.db.refundUnit.findMany({
      where: { terminateResult: null, refund: { status: "COMPLETED" }, unit: { providerOrderNo: { not: null }, iccid: { not: null }, providerOrderStatus: { in: [...TERMINABLE] } } },
      take: BATCH,
      select: { id: true, unitId: true, unit: { select: { providerOrderNo: true, iccid: true } } },
    });
    let stored = 0;
    for (const ru of due) {
      if (await this.terminate({ refundUnitId: ru.id, unitId: ru.unitId, providerOrderNo: ru.unit.providerOrderNo!, iccid: ru.unit.iccid! })) stored++;
    }
    return stored;
  }

  /**
   * Sweep: FAILED units without a refund (e.g. the process stopped right after the failure was committed) get their D6
   * PROVIDER_FAILURE refund. Returns how many got recorded.
   */
  async recordMissingProviderFailures(): Promise<number> {
    const due = await this.db.esimUnit.findMany({ where: { status: "FAILED", refundUnit: null }, take: BATCH, select: { id: true } });
    let recorded = 0;
    for (const { id } of due) if (await this.providerFailureRefund(id)) recorded++;
    return recorded;
  }

  /** recordProviderFailure's work; true when this call recorded the refund. Never throws (logs an ALERT). */
  private async providerFailureRefund(unitId: string): Promise<boolean> {
    let orderId: string;
    let recorded = false;
    try {
      const unit = await this.db.esimUnit.findUniqueOrThrow({
        where: { id: unitId },
        select: { status: true, orderItem: { select: { unitPriceMyr: true, order: { select: { id: true, channel: true } } } } },
      });
      const { unitPriceMyr, order } = unit.orderItem;
      orderId = order.id;
      if (unit.status === "FAILED") {
        const now = this.clock();
        recorded = await this.db.$transaction(async (tx) => {
          const { count } = await tx.esimUnit.updateMany({ where: { id: unitId, status: "FAILED", refundHold: false }, data: { refundHold: true } });
          if (count !== 1) return false;
          const refund = await tx.refund.create({
            data: {
              orderId: order.id,
              channel: order.channel,
              externalRefundId: `provider-failure:${unitId}`,
              status: "COMPLETED",
              refundCase: "PROVIDER_FAILURE",
              buyerRefundMyr: unitPriceMyr,
              requestedAt: now,
              raw: providerFailureRaw(unitId),
            },
          });
          await tx.refundUnit.create({ data: { refundId: refund.id, unitId, buyerAmountMyr: unitPriceMyr, providerCreditUsd: dec(0), providerCreditAt: now, providerCreditBy: "system" } });
          return true;
        });
      }
    } catch (e) {
      this.log.error(`ALERT provider-failure refund for unit ${unitId} not recorded: ${errorText(e)}`);
      return false;
    }
    await this.completeQuietly(orderId);
    return recorded;
  }

  /**
   * What a marketplace cancellation of `lineIds` (omitted = the whole order) refunds: every unit of those lines that no
   * refund holds yet, pinned by id (so a FAILED unit's provider-failure refund is never absorbed in place of a live unit).
   * Per line the buyer gets back what the platform refunds: the line's paid amount minus what earlier refunds of its units
   * recorded (a PROVIDER_FAILURE unit counts at its unit price, also when a marketplace refund superseded its amount), never
   * below 0. `units` are all units of those lines. Null for an order we never stored.
   */
  private async cancellationOf(channel: Channel, externalOrderId: string, lineIds?: string[]) {
    const order = await this.db.order.findUnique({
      where: { channel_externalOrderId: { channel, externalOrderId } },
      select: {
        items: {
          select: {
            externalLineId: true,
            unitPriceMyr: true,
            units: { select: { id: true, status: true, deliveredAt: true, refundUnit: { select: { buyerAmountMyr: true, refund: { select: { status: true, refundCase: true } } } } } },
          },
        },
      },
    });
    if (!order) return null;
    const items = lineIds ? order.items.filter((i) => lineIds.includes(i.externalLineId)) : order.items;
    const lines: RefundLine[] = [];
    const unitIds: string[] = [];
    for (const i of items) {
      const free = i.units.filter((u) => !u.refundUnit);
      if (free.length === 0) continue;
      const recorded = sum(i.units.flatMap((u) => (u.refundUnit ? [u.refundUnit.refund.refundCase === "PROVIDER_FAILURE" ? i.unitPriceMyr : u.refundUnit.buyerAmountMyr] : [])));
      const owed = i.unitPriceMyr.times(i.units.length).minus(recorded);
      lines.push({ externalLineId: i.externalLineId, quantity: free.length, buyerAmountMyr: owed.lt(0) ? dec(0) : owed });
      unitIds.push(...free.map((u) => u.id));
    }
    return { units: items.flatMap((i) => i.units), lines, unitIds };
  }

  private findRefund(channel: Channel, externalRefundId: string) {
    return this.db.refund.findUnique({ where: { channel_externalRefundId: { channel, externalRefundId } }, select: { id: true, orderId: true } });
  }

  private async repeat(existing: { id: string; orderId: string }, orderId: string, r: NormalizedRefund): Promise<{ refundId: string; created: boolean }> {
    if (existing.orderId !== orderId) throw new DomainError("REFUND_ID_CONFLICT");
    if (r.status === "COMPLETED") await this.finish(existing.id, "COMPLETED", { reportLines: r.lines });
    if (r.status === "REJECTED") await this.finish(existing.id, "REJECTED");
    return { refundId: existing.id, created: false };
  }

  private async decide(refundId: string, to: "COMPLETED" | "REJECTED", amounts?: Amounts): Promise<void> {
    const refund = await this.db.refund.findUnique({ where: { id: refundId }, select: { status: true } });
    if (!refund) throw new DomainError("REFUND_NOT_FOUND");
    if (refund.status === to) return;
    if (!(await this.finish(refundId, to, amounts))) throw new DomainError("REFUND_NOT_REQUESTED");
  }

  /**
   * One transaction: inserts the refund (a concurrent copy → "EXISTS"), selects and holds its units in id order (so
   * concurrent refunds never deadlock), records each unit's amount and usage, and for COMPLETED makes the units REFUNDED and
   * cancels the order when every line was refunded before any delivery or the refund records a whole-order cancellation. A
   * cancellation must leave no unit of its lines without a refund (CANCELLATION_INCOMPLETE). Absorbed FAILED units (see `pickUnits`) get their
   * PROVIDER_FAILURE buyer amount set to 0, superseded by this refund's reported amount. A refund that takes no unit (only
   * absorbed or unmapped lines) holds nothing and is a PROVIDER_FAILURE refund.
   */
  private async insert(tx: Tx, order: OrderRef, r: NormalizedRefund, live: Map<string, Live | null>): Promise<"EXISTS" | { refundId: string; held: Held[] }> {
    const [created] = await tx.refund.createManyAndReturn({
      data: [
        {
          orderId: order.id,
          channel: r.channel,
          externalRefundId: r.externalRefundId,
          status: r.status,
          refundCase: "BEFORE_ACTIVATION",
          buyerRefundMyr: dec(0),
          requestedAt: this.clock(),
          raw: (r.raw ?? {}) as Prisma.InputJsonValue,
        },
      ],
      skipDuplicates: true,
      select: { id: true },
    });
    if (!created) return "EXISTS";
    if (r.status === "REJECTED") return { refundId: created.id, held: [] }; // first seen already rejected: recorded, nothing held

    const { picked, absorbed, unattributedMyr } = await this.pickUnits(tx, order, r);
    this.checkAmounts(order.channel, picked);
    // row locks: absorbed refund units, then held units, each in id order (concurrent refunds never deadlock)
    for (const a of [...absorbed].sort((x, y) => x.refundUnitId.localeCompare(y.refundUnitId))) {
      const { count } = await tx.refundUnit.updateMany({ where: { id: a.refundUnitId, buyerAmountMyr: { gt: 0 } }, data: { buyerAmountMyr: dec(0) } });
      if (count !== 1) throw new UnitTaken();
      await tx.refund.update({ where: { id: a.refundId }, data: { buyerRefundMyr: { decrement: a.amount }, raw: providerFailureRaw(a.unitId, created.id) } });
    }
    const byUnit = new Map<string, { held: Held; usage: Usage }>();
    for (const p of [...picked].sort((a, b) => a.unit.id.localeCompare(b.unit.id))) {
      const [row] = await tx.esimUnit.updateManyAndReturn({
        where: { id: p.unit.id, refundHold: false },
        data: { refundHold: true },
        select: { status: true, deliveredAt: true, providerOrderNo: true, iccid: true, providerOrderStatus: true, profileState: true },
      });
      if (!row) throw new UnitTaken();
      // the hold just taken serializes with delivery (its claim needs refundHold=false), so this read is final
      if (r.requireUndelivered && (row.deliveredAt || row.status === "DELIVERED")) throw new DomainError("ALREADY_DELIVERED");
      if (r.status === "COMPLETED") await this.markRefunded(tx, p.unit.id);
      const usage = usageOf(row.status, row, live.get(p.unit.id));
      byUnit.set(p.unit.id, { usage, held: { unitId: p.unit.id, providerOrderNo: row.providerOrderNo, iccid: row.iccid, orderStatus: usage.orderStatus } });
    }

    const inScope = { orderId: order.id, ...(r.cancellation?.lineIds ? { externalLineId: { in: r.cancellation.lineIds } } : {}) };
    if (r.requireUndelivered) {
      const others = await tx.esimUnit.count({ where: { orderItem: inScope, id: { notIn: picked.map((p) => p.unit.id) }, OR: [{ deliveredAt: { not: null } }, { status: "DELIVERED" }] } });
      if (others > 0) throw new DomainError("ALREADY_DELIVERED");
    }
    const rows = await tx.refundUnit.createManyAndReturn({
      data: picked.map((p) => ({ refundId: created.id, unitId: p.unit.id, buyerAmountMyr: p.amount, usageAtRefund: JSON.stringify(byUnit.get(p.unit.id)!.usage) })),
      select: { id: true, unitId: true },
    });
    // a cancellation leaves no unit of its lines unrefunded (one left out could still be delivered after the platform refunded it)
    if (r.cancellation && (await tx.esimUnit.count({ where: { orderItem: inScope, refundUnit: null } })) > 0) throw new DomainError("CANCELLATION_INCOMPLETE");
    const cases = [...byUnit.values()].map((x) => refundCaseOf(x.usage));
    const refundCase: RefundCase = picked.length === 0 ? "PROVIDER_FAILURE" : cases.includes("AFTER_USE") ? "AFTER_USE" : "BEFORE_ACTIVATION";
    await tx.refund.update({ where: { id: created.id }, data: { refundCase, buyerRefundMyr: sum(picked.map((p) => p.amount), unattributedMyr) } });
    if (r.status === "COMPLETED") await this.cancelIfFullyRefunded(tx, order.id, !!r.cancellation && !r.cancellation.lineIds);
    const idOf = new Map(rows.map((x) => [x.unitId, x.id]));
    return { refundId: created.id, held: picked.map((p) => ({ ...byUnit.get(p.unit.id)!.held, refundUnitId: idOf.get(p.unit.id) })) };
  }

  /**
   * The units a new refund takes and each one's buyer amount (a line's amount split over its quantity, the last share taking
   * the cent remainder). Per line without `unitIds`: FAILED units of the line that still carry a PROVIDER_FAILURE buyer
   * amount are absorbed first (the marketplace refunds a line we reported failed; their shares go on the refund, no new
   * RefundUnit), then free units: not delivered, then NOTACTIVE, then the lowest unitIndex.
   */
  private async pickUnits(db: Tx, order: OrderRef, r: NormalizedRefund): Promise<Selection> {
    const itemById = new Map(order.items.map((i) => [i.id, i]));

    if (r.unitIds?.length) {
      const ids = [...new Set(r.unitIds)];
      const found = await db.esimUnit.findMany({ where: { id: { in: ids } }, select: { ...UNIT_FIELDS, refundUnit: { select: { id: true } } } });
      if (found.length !== ids.length || found.some((u) => !itemById.has(u.orderItemId))) throw new DomainError("UNIT_NOT_IN_ORDER");
      if (found.some((u) => u.refundUnit)) throw new DomainError("UNIT_ALREADY_REFUNDED");
      const units = ids.map((id) => found.find((u) => u.id === id)!);
      // no amounts given: each unit's price
      if (r.lines.length === 0) {
        return { picked: units.map((unit) => ({ unit, amount: itemById.get(unit.orderItemId)!.unitPriceMyr, paid: itemById.get(unit.orderItemId)!.unitPriceMyr })), absorbed: [], unattributedMyr: dec(0) };
      }
      const picked: Picked[] = [];
      for (const l of r.lines) {
        const item = itemOf(order.items, l);
        const mine = units.filter((u) => u.orderItemId === item.id);
        if (mine.length !== l.quantity) throw new DomainError("REFUND_LINES_MISMATCH");
        split(l.buyerAmountMyr, mine.length).forEach((amount, i) => picked.push({ unit: mine[i]!, amount, paid: item.unitPriceMyr }));
      }
      if (picked.length !== units.length) throw new DomainError("REFUND_LINES_MISMATCH");
      return { picked, absorbed: [], unattributedMyr: dec(0) };
    }

    if (r.lines.length === 0) throw new DomainError("NO_REFUND_LINES");
    const picked: Picked[] = [];
    const absorbed: Absorbed[] = [];
    let unattributedMyr = dec(0);
    const taken = new Set<string>();
    for (const l of r.lines) {
      const item = itemOf(order.items, l);
      const shares = split(l.buyerAmountMyr, l.quantity);
      if (item._count.units === 0) {
        unattributedMyr = unattributedMyr.plus(sum(shares)); // an unmapped SKU bought nothing: recorded as reported
        continue;
      }
      const failed = await db.esimUnit.findMany({
        where: { orderItemId: item.id, status: "FAILED", refundUnit: { is: { buyerAmountMyr: { gt: 0 }, refund: { refundCase: "PROVIDER_FAILURE" } } } },
        orderBy: { unitIndex: "asc" },
        select: { id: true, refundUnit: { select: { id: true, refundId: true, buyerAmountMyr: true } } },
      });
      for (const u of failed.filter((x) => !taken.has(x.id)).slice(0, l.quantity)) {
        taken.add(u.id);
        absorbed.push({ unitId: u.id, refundUnitId: u.refundUnit!.id, refundId: u.refundUnit!.refundId, amount: u.refundUnit!.buyerAmountMyr });
        unattributedMyr = unattributedMyr.plus(shares.shift()!);
      }
      const free = await db.esimUnit.findMany({ where: { orderItemId: item.id, refundUnit: null }, select: UNIT_FIELDS });
      const chosen = free
        .filter((u) => !taken.has(u.id))
        .sort((a, b) => preference(a) - preference(b) || a.unitIndex - b.unitIndex)
        .slice(0, shares.length);
      if (chosen.length < shares.length) throw new DomainError("NO_REFUNDABLE_UNIT");
      chosen.forEach((unit, i) => {
        taken.add(unit.id);
        picked.push({ unit, amount: shares[i]!, paid: item.unitPriceMyr });
      });
    }
    return { picked, absorbed, unattributedMyr };
  }

  /** Website: a unit's buyer refund never exceeds what was paid for it. Marketplaces: recorded as reported, flagged above it. */
  private checkAmounts(channel: Channel, units: { unit: { id: string }; amount: Decimal; paid: Decimal }[]): void {
    for (const u of units) {
      if (u.amount.lt(0)) throw new DomainError("INVALID_AMOUNT");
      if (u.amount.lte(u.paid)) continue;
      if (channel === "WEBSITE") throw new DomainError("REFUND_EXCEEDS_PAID", { unitId: u.unit.id, paidMyr: u.paid.toFixed(2) });
      this.log.warn(`${channel} refund of unit ${u.unit.id} is ${u.amount.toFixed(2)} MYR, above the ${u.paid.toFixed(2)} paid; recorded as reported`);
    }
  }

  /**
   * REQUESTED → COMPLETED|REJECTED. False when the refund was not REQUESTED (already decided, possibly concurrently). A
   * completion re-reads each unit's usage (live, else stored) and stores it as `usageAtRefund`, recomputing the suggested case
   * from it: an eSIM that went into use while the request waited makes the refund AFTER_USE (and is terminated).
   */
  private async finish(refundId: string, to: "COMPLETED" | "REJECTED", amounts: Amounts = {}): Promise<boolean> {
    const refund = await this.db.refund.findUniqueOrThrow({
      where: { id: refundId },
      select: {
        status: true,
        orderId: true,
        buyerRefundMyr: true,
        refundCase: true,
        order: { select: { channel: true, items: { select: { id: true, externalLineId: true, productCode: true } } } },
        units: {
          orderBy: { unit: { unitIndex: "asc" } },
          select: {
            id: true,
            unitId: true,
            buyerAmountMyr: true,
            unit: {
              select: { orderItemId: true, status: true, providerOrderNo: true, iccid: true, providerOrderStatus: true, profileState: true, orderItem: { select: { unitPriceMyr: true } } },
            },
          },
        },
      },
    });
    if (refund.status !== "REQUESTED") return false;

    let total = dec(0);
    let refundCase = refund.refundCase;
    const amountOf = new Map(refund.units.map((u) => [u.unitId, u.buyerAmountMyr]));
    const usageOfUnit = new Map<string, Usage>();
    const held: Held[] = [];
    if (to === "COMPLETED") {
      // line shares on the refund without a unit of it (absorbed FAILED units, unmapped SKUs): kept unless a final report restates them
      let unattributed = refund.buyerRefundMyr.minus(sum(amountOf.values()));
      if (amounts.reportLines?.length) {
        unattributed = dec(0);
        for (const l of amounts.reportLines) {
          const item = itemOf(refund.order.items, l);
          const mine = refund.units.filter((u) => u.unit.orderItemId === item.id);
          // as at the request: the first shares are the ones without a unit of this refund, the last share takes the remainder
          const shares = split(l.buyerAmountMyr, Math.max(l.quantity, mine.length));
          const own = shares.splice(shares.length - mine.length);
          unattributed = unattributed.plus(sum(shares));
          own.forEach((amount, i) => amountOf.set(mine[i]!.unitId, amount));
        }
      }
      for (const a of amounts.overrides ?? []) {
        if (!amountOf.has(a.unitId)) throw new DomainError("UNIT_NOT_IN_REFUND", { unitId: a.unitId });
        amountOf.set(a.unitId, a.amountMyr);
      }
      this.checkAmounts(refund.order.channel, refund.units.map((u) => ({ unit: { id: u.unitId }, amount: amountOf.get(u.unitId)!, paid: u.unit.orderItem.unitPriceMyr })));
      total = sum(amountOf.values(), unattributed);
      // usage may have changed since the request: re-check it, then decide the case and whether to terminate on what is true now
      for (const u of refund.units) {
        const live = await this.liveStatus(u.unit.providerOrderNo);
        const usage = usageOf(u.unit.status, { providerOrderStatus: u.unit.providerOrderStatus, profileState: u.unit.profileState }, live);
        usageOfUnit.set(u.unitId, usage);
        held.push({ refundUnitId: u.id, unitId: u.unitId, providerOrderNo: u.unit.providerOrderNo, iccid: u.unit.iccid, orderStatus: usage.orderStatus });
      }
      if (refund.units.length > 0) refundCase = [...usageOfUnit.values()].some((x) => refundCaseOf(x) === "AFTER_USE") ? "AFTER_USE" : "BEFORE_ACTIVATION";
    }

    const byId = [...refund.units].sort((a, b) => a.unitId.localeCompare(b.unitId));
    const moved = await this.db.$transaction(async (tx) => {
      const { count } = await tx.refund.updateMany({ where: { id: refundId, status: "REQUESTED" }, data: { status: to, buyerRefundMyr: total, refundCase } });
      if (count !== 1) return false;
      if (to === "COMPLETED") {
        for (const u of byId) {
          await this.markRefunded(tx, u.unitId);
          await tx.refundUnit.update({ where: { id: u.id }, data: { buyerAmountMyr: amountOf.get(u.unitId)!, usageAtRefund: JSON.stringify(usageOfUnit.get(u.unitId)) } });
        }
        await this.cancelIfFullyRefunded(tx, refund.orderId);
      } else {
        await tx.refundUnit.deleteMany({ where: { refundId } });
        for (const u of byId) {
          const released = await tx.esimUnit.updateMany({ where: { id: u.unitId, refundHold: true }, data: { refundHold: false } });
          if (released.count !== 1) throw new Error(`unit ${u.unitId} of refund ${refundId} was not on refund hold`);
        }
        await this.restoreSuperseded(tx, refundId);
      }
      return true;
    });
    if (!moved) return false;
    if (to === "COMPLETED") await this.afterCompleted(refund.orderId, held);
    else await this.afterRejected(refund.orderId, refund.units.map((u) => u.unitId));
    return true;
  }

  /** A rejected refund gives the PROVIDER_FAILURE refunds it superseded their buyer amount (the unit price) back. */
  private async restoreSuperseded(tx: Tx, refundId: string): Promise<void> {
    const superseded = await tx.refundUnit.findMany({
      where: { refund: { refundCase: "PROVIDER_FAILURE", raw: { path: ["supersededBy"], equals: refundId } } },
      orderBy: { id: "asc" },
      select: { id: true, refundId: true, unitId: true, unit: { select: { orderItem: { select: { unitPriceMyr: true } } } } },
    });
    for (const ru of superseded) {
      const price = ru.unit.orderItem.unitPriceMyr;
      await tx.refundUnit.update({ where: { id: ru.id }, data: { buyerAmountMyr: price } });
      await tx.refund.update({ where: { id: ru.refundId }, data: { buyerRefundMyr: price, raw: providerFailureRaw(ru.unitId) } });
    }
  }

  /** The unit's own conditional transition to REFUNDED; only a unit held by this refund gets here. */
  private async markRefunded(tx: Tx, unitId: string): Promise<void> {
    const { count } = await tx.esimUnit.updateMany({ where: { id: unitId, refundHold: true, status: { not: "REFUNDED" } }, data: { status: "REFUNDED" } });
    if (count !== 1) throw new Error(`unit ${unitId} could not be marked REFUNDED`);
  }

  /**
   * Every line refunded before any delivery, or the marketplace cancelled the whole order (`orderCancelled`): an open order is
   * CANCELLED in this transaction, so it is never marked fulfilled (the completion that follows the commit finds it closed).
   */
  private async cancelIfFullyRefunded(tx: Tx, orderId: string, orderCancelled = false): Promise<void> {
    if (!orderCancelled) {
      const items = await tx.orderItem.findMany({ where: { orderId }, select: { externalLineId: true, quantity: true, units: { select: { status: true, deliveredAt: true } } } });
      if (orderOutcome(items)?.status !== "CANCELLED") return;
    }
    await tx.order.updateMany({ where: { id: orderId, status: { in: OPEN_ORDER } }, data: { status: "CANCELLED" } });
  }

  /** After the commit: terminate plans the provider reports in use, then complete the order. Never throws. */
  private async afterCompleted(orderId: string, held: Held[]): Promise<void> {
    for (const u of held) {
      if (!u.refundUnitId || !u.providerOrderNo || !u.iccid || !u.orderStatus || !TERMINABLE.has(u.orderStatus)) continue;
      await this.terminate({ refundUnitId: u.refundUnitId, unitId: u.unitId, providerOrderNo: u.providerOrderNo, iccid: u.iccid });
    }
    await this.completeQuietly(orderId);
  }

  /**
   * Terminates a refunded unit's provider plan (outside any transaction) and stores the result: TERMINATED, or
   * MANUAL_FOLLOW_UP:<subCode|ERROR>. The first stored result wins. True when this call stored it. Never throws.
   */
  private async terminate(u: Terminable): Promise<boolean> {
    let result: string;
    try {
      const t = await this.provider.terminate({ orderNo: u.providerOrderNo, iccid: u.iccid });
      result = t.ok ? "TERMINATED" : `MANUAL_FOLLOW_UP:${t.subCode}`;
    } catch {
      result = "MANUAL_FOLLOW_UP:ERROR";
    }
    if (result !== "TERMINATED") this.log.warn(`refunded unit ${u.unitId}: provider order ${u.providerOrderNo} not terminated (${result}); manual follow-up`);
    try {
      const { count } = await this.db.refundUnit.updateMany({ where: { id: u.refundUnitId, terminateResult: null }, data: { terminateResult: result } });
      return count === 1;
    } catch (e) {
      this.log.error(`ALERT terminate result ${result} of unit ${u.unitId} not stored: ${errorText(e)}`);
      return false;
    }
  }

  /** After the commit: released ISSUED units are delivered now; a unit that failed while held gets its provider-failure refund. */
  private async afterRejected(orderId: string, unitIds: string[]): Promise<void> {
    for (const unitId of unitIds) {
      try {
        const { status } = await this.db.esimUnit.findUniqueOrThrow({ where: { id: unitId }, select: { status: true } });
        if (status === "ISSUED") await this.delivery.deliverUnit(unitId);
        if (status === "FAILED") await this.providerFailureRefund(unitId);
      } catch {
        this.log.warn(`unit ${unitId} released by a rejected refund was not delivered now; the delivery sweep retries it`);
      }
    }
    await this.completeQuietly(orderId);
  }

  private async completeQuietly(orderId: string): Promise<void> {
    try {
      await this.delivery.completeOrderIfDone(orderId);
    } catch (e) {
      this.log.warn(`completing order ${orderId} after a refund failed; the completion sweep retries it: ${errorText(e)}`);
    }
  }

  /** The provider's current order and profile status for a unit's order, or null (no order yet, not found, lookup failed). */
  private async liveStatus(orderNo: string | null): Promise<Live | null> {
    if (!orderNo) return null;
    try {
      const found = (await this.provider.findOrders({ orderNo })).find((o) => o.orderNo === orderNo);
      return found ? { orderStatus: found.orderStatus, profileStatus: found.profileStatus ?? null } : null;
    } catch (e) {
      this.log.warn(`usage lookup for provider order ${orderNo} failed; using stored status: ${errorText(e)}`);
      return null;
    }
  }
}
