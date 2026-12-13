import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";
import { APP_CONFIG, CLOCK } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import { DeliveryService } from "../delivery/delivery.service.js";
import { Prisma } from "../generated/prisma/client.js";
import type { UnitStatus } from "../generated/prisma/enums.js";
import { BALANCE_HOLD_MS, isCurrentAttempt, lockUnit, openNextAttempt, PurchaseService } from "../orders/purchase.service.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { classifyIssueFailure, ISSUE_RETRY_CODES } from "../provider/errors.js";
import { RefundsService } from "../refunds/refunds.service.js";

const IN_FLIGHT: UnitStatus[] = ["PENDING", "SUBMITTING", "AWAITING_ISSUE"];
const MAX_TRIES = 10;
const BATCH = 100;

const text = z.string().min(1);
const time = z.iso.datetime({ offset: true });
const IssueEvent = z.object({ code: text, data: z.object({ idempotencyKey: text, orderInfo: z.unknown() }) });
const IssuedEsim = z.object({ orderNo: text, iccid: text, qrCode: text, latestActivationTime: z.string().optional() });
const ProfileEvent = z.object({ data: z.object({ data: z.array(z.object({ iccid: text, state: text, updateTime: time })) }) });
const StatusEvent = z.object({ data: z.object({ data: z.array(z.object({ orderNo: text, orderStatus: text, statusChangeTime: time })) }) });

/** An issued eSIM, from an eventType-1 success (provider API §7.2) or a reconciliation lookup. */
export type IssuedEsim = z.infer<typeof IssuedEsim>;
/** The purchase attempt an issue result belongs to. */
export type AttemptRef = { id: string; unitId: string; attemptNo: number; channelOrderNo: string };
export const ATTEMPT_REF = { id: true, unitId: true, attemptNo: true, channelOrderNo: true } as const;

/** Error text that is safe to store and log: Prisma errors are reduced to code and meta, so query arguments (a QR) never leak. */
export function safeErrorText(e: unknown): string {
  if (e instanceof Prisma.PrismaClientKnownRequestError) return `${e.code} ${JSON.stringify(e.meta ?? {})}`.slice(0, 500);
  if (e instanceof Prisma.PrismaClientValidationError) return "PrismaClientValidationError";
  return (e instanceof Error ? e.message : String(e)).slice(0, 500);
}

/** Attempts of the unit that failed with a retryable issue failure (5044/4000). Only these count toward the attempt cap. */
async function countIssueFailures(tx: Prisma.TransactionClient, unitId: string): Promise<number> {
  return tx.purchaseAttempt.count({ where: { unitId, status: "FAILED", errorCode: { in: ISSUE_RETRY_CODES } } });
}

function parseTime(s: string | undefined): Date | null {
  const d = s ? new Date(s) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

@Injectable()
export class ProviderEventsService {
  private readonly log = new Logger(ProviderEventsService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly delivery: DeliveryService,
    private readonly purchase: PurchaseService,
    private readonly refunds: RefundsService,
    @Inject(CLOCK) private readonly clock: () => Date,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async process(eventId: string): Promise<void> {
    await this.processOne(eventId);
  }

  /** Processes stored, validly signed provider events not yet processed (at most 10 tries each). Returns how many got processed. */
  async processPending(): Promise<number> {
    const due = await this.db.inboundEvent.findMany({
      where: { source: "PROVIDER", signatureValid: true, processedAt: null, attempts: { lt: MAX_TRIES } },
      orderBy: { receivedAt: "asc" },
      take: BATCH,
      select: { id: true },
    });
    let processed = 0;
    for (const { id } of due) if (await this.processOne(id)) processed++;
    return processed;
  }

  /**
   * eventType-1 success, also used by reconciliation. Records the order on the attempt; touches the unit only when this is
   * its current attempt: PENDING|SUBMITTING|AWAITING_ISSUE → ISSUED, or a REFUNDED unit stores the eSIM but stays REFUNDED.
   * Then delivers (a no-op unless the unit is ISSUED and not on refund hold), so a retried event also retries delivery.
   */
  async applyIssued(attempt: AttemptRef, esim: IssuedEsim): Promise<void> {
    const fields = {
      providerOrderNo: esim.orderNo,
      iccid: esim.iccid,
      qrCode: esim.qrCode,
      latestActivationTime: parseTime(esim.latestActivationTime),
      issuedAt: this.clock(),
    };
    const outcome = await this.db.$transaction(async (tx) => {
      await tx.purchaseAttempt.update({ where: { id: attempt.id }, data: { status: "ACCEPTED", providerOrderNo: esim.orderNo } });
      await lockUnit(tx, attempt.unitId);
      if (!(await isCurrentAttempt(tx, attempt))) return "SUPERSEDED";
      const issued = await tx.esimUnit.updateMany({ where: { id: attempt.unitId, status: { in: IN_FLIGHT } }, data: { status: "ISSUED", holdReason: null, ...fields } });
      if (issued.count === 1) return "ISSUED";
      const late = await tx.esimUnit.updateMany({ where: { id: attempt.unitId, status: "REFUNDED", iccid: null }, data: { holdReason: "ISSUED_AFTER_REFUND", ...fields } });
      return late.count === 1 ? "ISSUED_AFTER_REFUND" : "UNCHANGED";
    });
    if (outcome === "SUPERSEDED") {
      // the unit is left alone (its current attempt decides), but the provider may have charged for a second eSIM; its cost is not
      // in the order's profit, so an admin checks it with the provider
      this.log.error(`ALERT eSIM issued for superseded attempt ${attempt.attemptNo} of unit ${attempt.unitId} (provider order ${esim.orderNo}): a second eSIM may have been paid for; recorded on that attempt only, not delivered, not in cost`);
    }
    if (outcome === "ISSUED_AFTER_REFUND") this.log.warn(`unit ${attempt.unitId} was refunded before its eSIM was issued; eSIM stored, not delivered`);
    await this.delivery.deliverUnit(attempt.unitId);
  }

  /** True when the event got processed now. Never throws: a failure is kept in lastError and the next sweep retries the event. */
  private async processOne(eventId: string): Promise<boolean> {
    try {
      const ev = await this.db.inboundEvent.findUnique({ where: { id: eventId } });
      if (!ev || ev.source !== "PROVIDER" || !ev.signatureValid || ev.processedAt) return false;
      let lastError: string | null;
      try {
        lastError = await this.handle(ev.payload);
      } catch (e) {
        lastError = safeErrorText(e);
        this.log.warn(`provider event ${eventId} failed (try ${ev.attempts + 1}); will retry: ${lastError}`);
      }
      await this.db.inboundEvent.update({
        where: { id: eventId },
        data: { attempts: { increment: 1 }, lastError, ...(lastError === null ? { processedAt: this.clock() } : {}) },
      });
      return lastError === null;
    } catch (e) {
      this.log.error(`provider event ${eventId} could not be processed: ${safeErrorText(e)}`);
      return false;
    }
  }

  /** Null when handled; otherwise why the event stays unprocessed. */
  private async handle(payload: unknown): Promise<string | null> {
    const eventType = (payload as { data?: { eventType?: unknown } } | null)?.data?.eventType;
    switch (eventType) {
      case 1: {
        const e = IssueEvent.safeParse(payload);
        return e.success ? this.onIssue(e.data) : "MALFORMED_EVENT";
      }
      case 4: {
        const e = ProfileEvent.safeParse(payload);
        return e.success ? this.onProfileState(e.data.data.data) : "MALFORMED_EVENT";
      }
      case 5: {
        const e = StatusEvent.safeParse(payload);
        return e.success ? this.onOrderStatus(e.data.data.data) : "MALFORMED_EVENT";
      }
      default:
        this.log.warn(`ignoring provider eventType ${String(eventType)}`);
        return null;
    }
  }

  private async onIssue(e: z.infer<typeof IssueEvent>): Promise<string | null> {
    const attempt = await this.db.purchaseAttempt.findUnique({ where: { idempotencyKey: e.data.idempotencyKey }, select: ATTEMPT_REF });
    if (!attempt) {
      this.log.warn(`provider issue event for unknown idempotency key ${e.data.idempotencyKey}; kept for retry`);
      return "UNKNOWN_KEY";
    }
    if (e.code !== "0000") {
      await this.applyIssueFailure(attempt, e.code);
      return null;
    }
    const esim = IssuedEsim.safeParse(e.data.orderInfo);
    if (!esim.success) return "MALFORMED_EVENT";
    await this.applyIssued(attempt, esim.data);
    return null;
  }

  /**
   * eventType-1 failure: the attempt is FAILED (the provider bought nothing for that key, so a new key is safe). For the
   * unit's current attempt only:
   * - 4010 (balance too low) holds the unit 15 min (BALANCE_LOW), then retries with a new key. Holds never count toward the
   *   cap, so a long balance outage never fails (and refunds) the unit.
   * - 5044/4000 retry at once with a new key while the unit has fewer than `maxPurchaseAttempts` such failures.
   * - Anything else, or the cap reached, fails the unit and records its PROVIDER_FAILURE refund.
   * A SUBMITTING unit moved here fences out its in-flight call's late result.
   */
  private async applyIssueFailure(attempt: AttemptRef, code: string): Promise<void> {
    const kind = classifyIssueFailure(code);
    const now = this.clock();
    const outcome = await this.db.$transaction(async (tx) => {
      await tx.purchaseAttempt.update({ where: { id: attempt.id }, data: { status: "FAILED", errorCode: code } });
      await lockUnit(tx, attempt.unitId);
      if (!(await isCurrentAttempt(tx, attempt))) return "SUPERSEDED";
      const hold = kind === "BALANCE_HOLD";
      if (hold || (kind === "RETRY_NEW_KEY" && (await countIssueFailures(tx, attempt.unitId)) < this.config.maxPurchaseAttempts)) {
        // the failed attempt's order number goes with it; the next attempt records its own
        const { count } = await tx.esimUnit.updateMany({
          where: { id: attempt.unitId, status: { in: IN_FLIGHT } },
          data: hold
            ? { status: "PENDING", nextAttemptAt: new Date(now.getTime() + BALANCE_HOLD_MS), holdReason: "BALANCE_LOW", providerOrderNo: null }
            : { status: "PENDING", nextAttemptAt: now, holdReason: null, providerOrderNo: null },
        });
        if (count === 0) return "UNCHANGED";
        await openNextAttempt(tx, attempt.unitId, attempt);
        return hold ? "HELD" : "RETRY";
      }
      const { count } = await tx.esimUnit.updateMany({ where: { id: attempt.unitId, status: { in: IN_FLIGHT } }, data: { status: "FAILED" } });
      return count === 1 ? "FAILED" : "UNCHANGED";
    });

    if (outcome === "HELD") {
      this.log.error(`ALERT provider balance too low (${code}): unit ${attempt.unitId} held for 15 min, then retried with a new key`);
    }
    if (outcome === "RETRY") {
      this.log.warn(`issue failed (${code}) on attempt ${attempt.attemptNo} of unit ${attempt.unitId}; retrying with a new key`);
      if (this.config.backgroundKicks) {
        setImmediate(() => void this.purchase.purchaseUnit(attempt.unitId).catch((e) => this.log.error(`purchase of unit ${attempt.unitId} failed; the sweep will retry it: ${safeErrorText(e)}`)));
      }
    }
    if (outcome === "FAILED") {
      this.log.warn(`unit ${attempt.unitId} failed: issue failed (${code}) on attempt ${attempt.attemptNo}`);
      await this.refunds.recordProviderFailure(attempt.unitId); // D6, then completes the order if this was its last open unit
    }
  }

  /** eventType 5: stored only when newer than the unit's current status time. */
  private async onOrderStatus(items: { orderNo: string; orderStatus: string; statusChangeTime: string }[]): Promise<string | null> {
    let unknown = false;
    for (const s of items) {
      const at = new Date(s.statusChangeTime);
      const { count } = await this.db.esimUnit.updateMany({
        where: { providerOrderNo: s.orderNo, OR: [{ providerStatusAt: null }, { providerStatusAt: { lt: at } }] },
        data: { providerOrderStatus: s.orderStatus, providerStatusAt: at },
      });
      if (count === 0 && (await this.db.esimUnit.count({ where: { providerOrderNo: s.orderNo } })) === 0) unknown = true;
    }
    return unknown ? "UNKNOWN_ORDER" : null;
  }

  /** eventType 4: stored only when newer than the unit's current profile time. */
  private async onProfileState(items: { iccid: string; state: string; updateTime: string }[]): Promise<string | null> {
    let unknown = false;
    for (const p of items) {
      const at = new Date(p.updateTime);
      const { count } = await this.db.esimUnit.updateMany({
        where: { iccid: p.iccid, OR: [{ profileStateAt: null }, { profileStateAt: { lt: at } }] },
        data: { profileState: p.state, profileStateAt: at },
      });
      if (count === 0 && (await this.db.esimUnit.count({ where: { iccid: p.iccid } })) === 0) unknown = true;
    }
    return unknown ? "UNKNOWN_ICCID" : null;
  }
}
