import { dec, type Decimal } from "../common/money.js";
import { withinRatio } from "../pricing/price.js";
import type { ChannelRules } from "./rules.js";

/** Inclusive tier range t0..t1 × day range d0..d1 of a price grid. */
export type Rect = { t0: number; t1: number; d0: number; d1: number };

/**
 * price[t][d]: tiers in allowance order, days ascending; null where no product exists (no listing
 * spans such a hole). topTier[t]: tier t is Unlimited / 100GB/Day.
 */
export type PriceGrid = { price: (Decimal | null)[][]; topTier: boolean[] };

export type GridLimits = Pick<ChannelRules, "maxSkus" | "maxRatio" | "maxOptionsPerTier" | "topTier">;

type Cand = Rect & { mask: bigint; lo: Decimal; hi: Decimal; mixesTop: boolean; overSoft: boolean };

/** Tie-break key among minimum partitions; lower is better, compared field by field. */
type Key = {
  mixed: number; // listings mixing the top tier with lower tiers (only for "prefer-separate")
  overSoft: number; // 1 if the worst listing ratio is above 6.5
  colSplits: number; // Σ over days of (listings containing that day − 1)
  ratiosDesc: Cand[]; // listing ratios, worst first (lexicographic)
  rowSplits: number; // Σ over tiers of (listings containing that tier − 1)
  anchors: Cand[]; // sorted by (t0, d0)
};

/** Soft target: prefer layouts whose worst listing is ≤ 6.5× (≥ 7.7% override headroom under 7×). */
const SOFT_RATIO = dec("6.5");
const ENUMERATION_CAP = 3_000_000;

/** Sign of ratio(a) − ratio(b), exact: hi_a / lo_a vs hi_b / lo_b by cross-multiplication. */
const compareRatio = (a: Cand, b: Cand): number => a.hi.mul(b.lo).comparedTo(b.hi.mul(a.lo));
const compareAnchor = (a: Cand, b: Cand): number => a.t0 - b.t0 || a.d0 - b.d0;

function compareLists(a: Cand[], b: Cand[], cmp: (x: Cand, y: Cand) => number): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = cmp(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

const compareKeys = (a: Key, b: Key): number =>
  a.mixed - b.mixed ||
  a.overSoft - b.overSoft ||
  a.colSplits - b.colSplits ||
  compareLists(a.ratiosDesc, b.ratiosDesc, compareRatio) ||
  a.rowSplits - b.rowSplits ||
  compareLists(a.anchors, b.anchors, compareAnchor);

/**
 * Partitions every product cell of the grid into the minimum number of listings, each a full
 * rectangle (contiguous tier range × contiguous day range) within the limits; among all minimum
 * partitions returns the first with the lowest key. Sorted by anchor (t0, d0).
 */
export function solveGrid(grid: PriceGrid, limits: GridLimits): Rect[] {
  const solver = new GridSolver(grid, limits);
  return solver
    .best(solver.minK())
    .map(({ t0, t1, d0, d1 }) => ({ t0, t1, d0, d1 }))
    .sort((a, b) => a.t0 - b.t0 || a.d0 - b.d0);
}

/**
 * Exact search. Cells are numbered tier-major (t × days + d); the first uncovered cell in that order
 * must be the top-left corner of the rectangle that covers it, so each node branches over the
 * candidate rectangles anchored there. Covered sets are BigInt bitmasks; holes start covered.
 */
class GridSolver {
  private readonly days: number;
  private readonly tiers: number;
  private readonly bit: bigint[] = [];
  /** Candidate rectangles by anchor cell, largest first. */
  private readonly cand: Cand[][] = [];
  /**
   * Lower-bound blocks: cells that may share a listing ("separate" splits top-tier cells from the
   * rest). Per block: cell bits in ascending price order, and for each position the last position
   * within maxRatio of it.
   */
  private readonly blocks: { byPrice: bigint[]; reach: number[] }[] = [];
  private readonly maxSkus: number;
  private readonly topTier: GridLimits["topTier"];
  private readonly start: bigint;
  /** Covered set → largest k it failed to complete with (so it fails for every k' ≤ k). */
  private readonly fail = new Map<bigint, number>();

  constructor({ price, topTier }: PriceGrid, limits: GridLimits) {
    this.tiers = price.length;
    this.days = price[0]?.length ?? 0;
    this.maxSkus = limits.maxSkus ?? Number.POSITIVE_INFINITY;
    this.topTier = limits.topTier;
    const { maxRatio, maxOptionsPerTier: maxOpts } = limits;
    const D = this.days;
    for (let c = 0; c < this.tiers * D; c++) this.bit.push(1n << BigInt(c));

    let start = 0n;
    const blockCells: { c: number; p: Decimal }[][] = [[], []];
    price.forEach((row, t) =>
      row.forEach((p, d) => {
        if (p === null) start |= this.bit[t * D + d];
        else blockCells[limits.topTier === "separate" && topTier[t] ? 1 : 0].push({ c: t * D + d, p });
      }),
    );
    this.start = start;
    for (const cells of blockCells) {
      cells.sort((a, b) => a.p.comparedTo(b.p) || a.c - b.c);
      const reach: number[] = [];
      for (let i = 0, j = 0; i < cells.length; i++) {
        j = Math.max(j, i);
        while (j + 1 < cells.length && (maxRatio === null || withinRatio([cells[i].p, cells[j + 1].p], maxRatio))) j++;
        reach.push(j);
      }
      if (cells.length > 0) this.blocks.push({ byPrice: cells.map(({ c }) => this.bit[c]), reach });
    }

    // Candidates per anchor in ascending (t1, then d1) order, then stably largest first.
    for (let t0 = 0; t0 < this.tiers; t0++) {
      for (let d0 = 0; d0 < D; d0++) {
        const list: Cand[] = [];
        this.cand.push(list);
        if (price[t0][d0] === null) continue; // a hole is never an anchor
        for (let t1 = t0; t1 < this.tiers; t1++) {
          const nT = t1 - t0 + 1;
          if (maxOpts !== null && nT > maxOpts) break;
          const range = topTier.slice(t0, t1 + 1);
          const mixesTop = range.some(Boolean) && !range.every(Boolean);
          if (mixesTop && limits.topTier === "separate") break; // every taller range mixes too
          let lo: Decimal | null = null;
          let hi: Decimal | null = null;
          let mask = 0n;
          // Growing d1 only adds cells, so the first failure ends this row of candidates.
          grow: for (let d1 = d0; d1 < D; d1++) {
            const nD = d1 - d0 + 1;
            if ((maxOpts !== null && nD > maxOpts) || nT * nD > this.maxSkus) break;
            for (let t = t0; t <= t1; t++) {
              const p = price[t][d1];
              if (p === null) break grow;
              mask |= this.bit[t * D + d1];
              if (lo === null || p.lt(lo)) lo = p;
              if (hi === null || p.gt(hi)) hi = p;
            }
            if (lo === null || hi === null) break;
            if (maxRatio !== null && !withinRatio([lo, hi], maxRatio)) break;
            list.push({ t0, t1, d0, d1, mask, lo, hi, mixesTop, overSoft: !withinRatio([lo, hi], SOFT_RATIO) });
          }
        }
        list.sort((a, b) => size(b) - size(a));
      }
    }
  }

  /** Smallest K for which a partition exists, starting from the lower bound. */
  minK(): number {
    let k = this.lowerBound(this.start, Number.POSITIVE_INFINITY);
    while (!this.can(this.start, k, 0)) k++;
    return k;
  }

  /**
   * Enumerates every K-partition and keeps the first one with the lowest key. Shares the failure
   * memo with `can` (and adds to it): skipping subtrees that hold no partition changes neither the
   * set of partitions nor the order they are found in.
   */
  best(k: number): Cand[] {
    const top: { sol: Cand[]; key: Key | null } = { sol: [], key: null };
    const acc: Cand[] = [];
    let nodes = 0;
    const rec = (cov: bigint, left: number, from: number): boolean => {
      if (++nodes > ENUMERATION_CAP) throw new Error(`listing grouping exceeded ${ENUMERATION_CAP} search nodes`);
      const c = this.first(cov, from);
      if (c < 0) {
        const key = this.key(acc);
        if (top.key === null || compareKeys(key, top.key) < 0) Object.assign(top, { sol: [...acc], key });
        return true;
      }
      if (left === 0 || (this.fail.get(cov) ?? -1) >= left || this.lowerBound(cov, left) > left) return false;
      let found = false;
      for (const r of this.cand[c]) {
        if ((r.mask & cov) !== 0n) continue;
        acc.push(r);
        found = rec(cov | r.mask, left - 1, c + 1) || found;
        acc.pop();
      }
      if (!found) this.fail.set(cov, left);
      return found;
    };
    rec(this.start, k, 0);
    return top.sol;
  }

  private can(cov: bigint, k: number, from: number): boolean {
    const c = this.first(cov, from);
    if (c < 0) return true;
    if (k === 0 || (this.fail.get(cov) ?? -1) >= k || this.lowerBound(cov, k) > k) return false;
    for (const r of this.cand[c]) if ((r.mask & cov) === 0n && this.can(cov | r.mask, k - 1, c + 1)) return true;
    this.fail.set(cov, k);
    return false;
  }

  private first(cov: bigint, from: number): number {
    for (let c = from; c < this.bit.length; c++) if ((cov & this.bit[c]) === 0n) return c;
    return -1;
  }

  /**
   * Exact minimum when listings may be arbitrary sets within a block (a relaxation, so a valid lower
   * bound), summed over blocks: open a band at the cheapest uncovered price p, absorb uncovered cells
   * while price ≤ maxRatio × p and the band has fewer than maxSkus. Stops counting once above `k`.
   */
  private lowerBound(cov: bigint, k: number): number {
    let bands = 0;
    for (const { byPrice, reach } of this.blocks) {
      for (let i = 0; i < byPrice.length; ) {
        if ((cov & byPrice[i]) !== 0n) {
          i++;
          continue;
        }
        if (++bands > k) return bands;
        const end = reach[i];
        for (let n = 0; i <= end && n < this.maxSkus; i++) if ((cov & byPrice[i]) === 0n) n++;
      }
    }
    return bands;
  }

  private key(sol: Cand[]): Key {
    let cols = -this.days;
    let rows = -this.tiers;
    for (const r of sol) {
      cols += r.d1 - r.d0 + 1;
      rows += r.t1 - r.t0 + 1;
    }
    return {
      mixed: this.topTier === "prefer-separate" ? sol.filter((r) => r.mixesTop).length : 0,
      overSoft: sol.some((r) => r.overSoft) ? 1 : 0,
      colSplits: cols,
      ratiosDesc: [...sol].sort((a, b) => compareRatio(b, a)),
      rowSplits: rows,
      anchors: [...sol].sort(compareAnchor),
    };
  }
}

const size = (r: Rect): number => (r.t1 - r.t0 + 1) * (r.d1 - r.d0 + 1);
