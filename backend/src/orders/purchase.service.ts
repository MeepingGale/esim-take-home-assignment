import { randomUUID } from "node:crypto";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { APP_CONFIG, CLOCK, PROVIDER_CLIENT } from "../common/tokens.js";
import type { AppConfig } from "../config/app-config.js";
import type { Prisma, PurchaseAttempt } from "../generated/prisma/client.js";
import type { Channel } from "../generated/prisma/enums.js";
import type { CreateOrderResult, ProviderClient } from "../provider/client.js";
import { PrismaService } from "../prisma/prisma.service.js";
import { RefundsService } from "../refunds/refunds.service.js";

const CHANNEL_PREFIX: Record<Channel, string> = { WEBSITE: "WEB", SHOPEE: "SHP", LAZADA: "LZD" };
const MAX_CHANNEL_ORDER_NO = 100;
const SEC = 1000;
const MIN = 60 * SEC;
const RETRY_BASE_MS = 5 * SEC;
const RETRY_MAX_MS = 15 * MIN;
const REVIEW_AFTER_SENDS = 12;
const REVIEW_RECHECK_MS = 60 * MIN;
/** How long a unit waits after the provider reports a low balance (4010), synchronously or by webhook. */
export const BALANCE_HOLD_MS = 15 * MIN;
const SWEEP_BATCH = 100;

/** `full` when it fits the provider's 100-char limit, else the short `${prefix}-${unitId}-${attemptNo}`. */
function fitChannelOrderNo(full: string, prefix: string, unitId: string, attemptNo: number): string {
  return full.length <= MAX_CHANNEL_ORDER_NO ? full : `${prefix}-${unitId}-${attemptNo}`;
}

/** `${prefix}-${externalOrderId}-${lineIdx}-${unitIndex}-${attemptNo}`, or `${prefix}-${unitId}-${attemptNo}` when that exceeds 100 chars. */
export function channelOrderNo(p: { channel: Channel; externalOrderId: string; lineIdx: number; unitIndex: number; unitId: string; attemptNo: number }): string {
  const prefix = CHANNEL_PREFIX[p.channel];
  return fitChannelOrderNo(`${prefix}-${p.externalOrderId}-${p.lineIdx}-${p.unitIndex}-${p.attemptNo}`, prefix, p.unitId, p.attemptNo);
}

/** Wait before re-sending the same key after an unknown outcome: 5 s doubling per send, capped at 15 min. */
export function retryBackoffMs(sendCount: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** (sendCount - 1), RETRY_MAX_MS);
}

const errorCodeOf = (r: { code: string; subCode?: string }) => (r.subCode ? `${r.code}/${r.subCode}` : r.code);

type Tx = Prisma.TransactionClient;
/** Matches the unit only while the claim that made the current call still holds it (no later claim has bumped the version). */
type OwnedClaim = { id: string; status: "SUBMITTING"; claimVersion: number };

/**
 * Opens attempt n+1 for a unit with a fresh idempotency key. Only for outcomes where the provider did not buy
 * (balance hold here; failed-issue webhooks in ProviderEventsService). Never call it when the outcome of the current key is unknown.
 */
export async function openNextAttempt(tx: Tx, unitId: string, prev: Pick<PurchaseAttempt, "attemptNo" | "channelOrderNo">): Promise<PurchaseAttempt> {
  const attemptNo = prev.attemptNo + 1;
  const prefix = prev.channelOrderNo.split("-")[0]!;
  const next = fitChannelOrderNo(prev.channelOrderNo.replace(/-\d+$/, `-${attemptNo}`), prefix, unitId, attemptNo);
  return tx.purchaseAttempt.create({ data: { unitId, attemptNo, idempotencyKey: randomUUID(), channelOrderNo: next } });
}

/**
 * Row lock on the unit. Every path that opens an attempt writes this row in the same transaction before inserting it, so
 * reading "is this the current attempt?" after the lock cannot race with attempt n+1 being opened.
 * Lock order is attempt row, then unit row, in every transaction that touches both (avoids deadlocks).
 */
export async function lockUnit(tx: Tx, unitId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "EsimUnit" WHERE "id" = ${unitId} FOR UPDATE`;
}

async function lockAttempt(tx: Tx, attemptId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM "PurchaseAttempt" WHERE "id" = ${attemptId} FOR UPDATE`;
}

/** True when no attempt of the unit has a higher number. Read it under `lockUnit`. */
export async function isCurrentAttempt(tx: Tx, a: { unitId: string; attemptNo: number }): Promise<boolean> {
  return (await tx.purchaseAttempt.count({ where: { unitId: a.unitId, attemptNo: { gt: a.attemptNo } } })) === 0;
}

@Injectable()
export class PurchaseService {
  private readonly log = new Logger(PurchaseService.name);

  constructor(
    private readonly db: PrismaService,
    @Inject(PROVIDER_CLIENT) private readonly provider: ProviderClient,
    @Inject(CLOCK) private readonly clock: () => Date,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly refunds: RefundsService,
  ) {}

  async purchaseUnit(unitId: string): Promise<void> {
    await this.send(unitId);
  }

  /** Re-queues stale SUBMITTING units (same key), then sends every due PENDING unit. Returns how many were sent. */
  async runPurchaseSweep(): Promise<number> {
    const now = this.clock();
    const staleBefore = new Date(now.getTime() - this.config.submittingStaleAfterMs);
    const stale = await this.db.esimUnit.findMany({ where: { status: "SUBMITTING", claimedAt: { lt: staleBefore } }, select: { id: true } });
    for (const { id } of stale) {
      const { count } = await this.db.esimUnit.updateMany({
        where: { id, status: "SUBMITTING", claimedAt: { lt: staleBefore } },
        data: { status: "PENDING", nextAttemptAt: now },
      });
      if (count === 1) this.log.warn(`unit ${id} was stuck in SUBMITTING; re-sending with the same key`);
    }

    const due = await this.db.esimUnit.findMany({
      where: { status: "PENDING", nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: "asc" },
      take: SWEEP_BATCH,
      select: { id: true },
    });
    let sent = 0;
    for (const { id } of due) if (await this.send(id)) sent++;
    return sent;
  }

  /** Claims the unit, sends its current attempt's key, records the result. False when another worker holds it or it is not due. */
  private async send(unitId: string): Promise<boolean> {
    // One atomic UPDATE … RETURNING: claims only a due PENDING unit and takes the next claim version (the fencing token
    // for this call's result). claimedAt only dates the claim, for the stale sweep.
    const now = this.clock();
    const [claim] = await this.db.esimUnit.updateManyAndReturn({
      where: { id: unitId, status: "PENDING", nextAttemptAt: { lte: now } },
      data: { status: "SUBMITTING", claimedAt: now, claimVersion: { increment: 1 } },
      select: { claimVersion: true },
    });
    if (!claim) return false;

    const unit = await this.db.esimUnit.findUniqueOrThrow({
      where: { id: unitId },
      select: { productCode: true, attempts: { orderBy: { attemptNo: "desc" }, take: 1, select: { id: true } } },
    });
    const attempt = await this.db.purchaseAttempt.update({ where: { id: unit.attempts[0]!.id }, data: { sendCount: { increment: 1 } } });

    let result: CreateOrderResult;
    try {
      result = await this.provider.createOrder({ productCode: unit.productCode, channelOrderNo: attempt.channelOrderNo, idempotencyKey: attempt.idempotencyKey });
    } catch (e) {
      this.log.warn(`createOrder threw for unit ${unitId}; outcome unknown, keeping the same key: ${e instanceof Error ? e.message : String(e)}`);
      result = { kind: "RETRY_SAME_KEY", code: "CLIENT_ERROR" };
    }
    await this.record({ id: unitId, status: "SUBMITTING", claimVersion: claim.claimVersion }, attempt, result);
    return true;
  }

  /**
   * Writes the result to the attempt; moves the unit only while this claim still owns it. Otherwise the unit is left alone:
   * a webhook may have moved it, or it was re-queued and claimed again (e.g. by the stale sweep), so a newer call decides.
   */
  private async record(owned: OwnedClaim, attempt: PurchaseAttempt, r: CreateOrderResult): Promise<void> {
    const unitId = owned.id;
    const now = this.clock().getTime();
    switch (r.kind) {
      case "ACCEPTED": {
        // the attempt moves only from SENT: a failure webhook may already have failed it (and opened the next attempt)
        await this.db.purchaseAttempt.updateMany({ where: { id: attempt.id, status: "SENT" }, data: { status: "ACCEPTED", providerOrderNo: r.orderNo } });
        const { count } = await this.db.esimUnit.updateMany({
          where: owned,
          data: { status: "AWAITING_ISSUE", providerOrderNo: r.orderNo, holdReason: null },
        });
        if (count === 0) await this.recordOrderNoIfCurrent(unitId, attempt, r.orderNo);
        return;
      }
      case "RETRY_SAME_KEY": {
        // a failed attempt keeps its failure code: it decides whether the attempt counts toward the cap
        await this.db.purchaseAttempt.updateMany({ where: { id: attempt.id, status: { not: "FAILED" } }, data: { errorCode: errorCodeOf(r) } });
        const review = attempt.sendCount >= REVIEW_AFTER_SENDS;
        const { count } = await this.db.esimUnit.updateMany({
          where: owned,
          data: {
            status: "PENDING",
            nextAttemptAt: new Date(now + (review ? REVIEW_RECHECK_MS : retryBackoffMs(attempt.sendCount))),
            holdReason: review ? "NEEDS_REVIEW" : null,
          },
        });
        if (count === 1 && review) {
          this.log.warn(`NEEDS_REVIEW unit ${unitId}: ${attempt.sendCount} sends of key ${attempt.idempotencyKey} without a known outcome; retrying hourly with the same key`);
        }
        return;
      }
      case "BALANCE_HOLD": {
        const held = await this.db.$transaction(async (tx) => {
          await this.recordAttemptError(tx, attempt.id, r.code);
          // a unit that already holds a provider order number must never get a new key
          const { count } = await tx.esimUnit.updateMany({
            where: { ...owned, providerOrderNo: null },
            data: { status: "PENDING", holdReason: "BALANCE_LOW", nextAttemptAt: new Date(now + BALANCE_HOLD_MS) },
          });
          if (count === 0) return false;
          await this.failAttempt(tx, attempt.id);
          await openNextAttempt(tx, unitId, attempt);
          return true;
        });
        if (held) this.log.error(`ALERT provider balance too low (${r.code}): unit ${unitId} held for 15 min, then retried with a new key`);
        return;
      }
      case "DEFINITIVE": {
        const failed = await this.db.$transaction(async (tx) => {
          await this.recordAttemptError(tx, attempt.id, errorCodeOf(r));
          const { count } = await tx.esimUnit.updateMany({ where: owned, data: { status: "FAILED" } });
          if (count === 0) return false;
          await this.failAttempt(tx, attempt.id);
          return true;
        });
        if (failed) {
          this.log.warn(`unit ${unitId} failed definitively (${errorCodeOf(r)})`);
          await this.refunds.recordProviderFailure(unitId); // D6, then completes the order if this was its last open unit
        }
        return;
      }
    }
  }

  /**
   * An ACCEPTED result whose claim no longer owns the unit still records the provider order number on the unit, but only
   * while the attempt is the unit's current one and ended ACCEPTED: a failure webhook may have failed it and opened the next.
   * Takes only the unit lock (no attempt write after it), so it cannot deadlock with the attempt-then-unit transactions.
   */
  private async recordOrderNoIfCurrent(unitId: string, attempt: PurchaseAttempt, orderNo: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await lockUnit(tx, unitId);
      const { status } = await tx.purchaseAttempt.findUniqueOrThrow({ where: { id: attempt.id }, select: { status: true } });
      if (status !== "ACCEPTED" || !(await isCurrentAttempt(tx, { unitId, attemptNo: attempt.attemptNo }))) return;
      await tx.esimUnit.updateMany({ where: { id: unitId, providerOrderNo: null }, data: { providerOrderNo: orderNo } });
    });
  }

  /**
   * Records the error, unless the attempt already failed (its failure code decides whether it counts toward the cap).
   * Runs first in its transaction and locks the attempt row, so the attempt is always locked before the unit.
   */
  private async recordAttemptError(tx: Tx, attemptId: string, errorCode: string): Promise<void> {
    await lockAttempt(tx, attemptId);
    await tx.purchaseAttempt.updateMany({ where: { id: attemptId, status: { not: "FAILED" } }, data: { errorCode } });
  }

  /**
   * SENT → FAILED only, so an attempt a webhook already settled keeps its status. Only for the claim that still owned the
   * unit: a superseded call's error never fails an attempt that the owning call (same key) may still get ACCEPTED.
   */
  private async failAttempt(tx: Tx, attemptId: string): Promise<void> {
    await tx.purchaseAttempt.updateMany({ where: { id: attemptId, status: "SENT" }, data: { status: "FAILED" } });
  }
}
