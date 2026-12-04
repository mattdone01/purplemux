import { RATE_LIMIT_MAX_HOLD_MS, type IGhRate } from '@/lib/gh-api';
import type { TGhSkip } from '@/types/fleet-cost';

/** Why a hold stops every call: a rate-limited answer, or no saved count to trust. */
export type TGhHold = Extract<TGhSkip, 'back-off' | 'no-count'>;

// The fleet-cost reader's own GitHub budget (FC1, the Owner desk's ruling of 04 Dec). The reader spends from the REST
// budget that every session on the shared agent account uses, so it stops first and spends little:
//
// - Floor: when the last answer said fewer than RATE_FLOOR core calls are left, no call runs until that budget window
//   resets. At the reset GitHub fills the budget again, so the old figure no longer holds.
// - Own cap: at most CALL_CAP calls in any rolling CALL_WINDOW_MS. Every call counts: lists, runs, jobs, failed calls.
// - Back-off: after a rate-limited answer, no call for BACK_OFF_MS from that answer, or until GitHub's retry time if
//   that is later.
// - The pool's share (FC1 review r1, ruling (a)): a call is of the `pool` class (the pool repos, and the rate read) or
//   the `rotated` class (every other repo). Rotated calls stop at ROTATED_SHARE in any CALL_WINDOW_MS, so POOL_RESERVE
//   of the cap is always free for the pool repos, which the reader lists in every cycle that is not cut.
//
// The state survives a restart: the reader saves it before each call, so a call is never lost from the count, and
// after each answer. It fails closed: a call whose count cannot be saved first is not made, and a saved state that is
// missing or does not read counts the hour as spent (spentBudget, a `no-count` hold).

export const RATE_FLOOR = 3_500;
export const CALL_CAP = 300;
export const CALL_WINDOW_MS = 60 * 60_000;
export const BACK_OFF_MS = 60 * 60_000;
/** The fleet-cost cycle: one read every 2 minutes, so 30 cycles in CALL_WINDOW_MS. */
export const CYCLE_MS = 2 * 60_000;
/** The pool repo's listing in each cycle: one page of new runs, the runs in progress, the runs queued. */
export const POOL_LIST_CALLS = 3;
/** Run and job reads of the pool repos in each cycle (gh-read.ts), the ones the idle signal needs first. */
export const POOL_READS_PER_CYCLE = 3;
/** Calls kept for a cycle's extra list pages (a listing after a gap) and the rate read at each budget window. */
export const POOL_SPARE = 10;
/**
 * The share of the cap kept for the pool repos: 30 cycles x (3 list calls + 3 reads) + 10 = 190. The pool class never
 * spends more than this in a normal hour, and the rotated class never spends more than the rest, so the pool's listing
 * always finds room under the cap.
 */
export const POOL_RESERVE = (CALL_WINDOW_MS / CYCLE_MS) * (POOL_LIST_CALLS + POOL_READS_PER_CYCLE) + POOL_SPARE;
/** The calls of every other repo, in any CALL_WINDOW_MS: the cap less the pool's share. */
export const ROTATED_SHARE = CALL_CAP - POOL_RESERVE;
/** The longest hold a saved value may ask for: the back-off, or the longest retry time any header can give. */
const MAX_SAVED_HOLD_MS = Math.max(BACK_OFF_MS, RATE_LIMIT_MAX_HOLD_MS);

/** Whose share a call spends: the pool repos' (and the rate read's), or the rotated repos'. */
export type TGhCallClass = 'pool' | 'rotated';

export interface IGhBudgetState {
  /** When each call in the window ran, epoch ms, oldest first; at most CALL_CAP. */
  calls: number[];
  /** When each rotated-class call in the window ran (they are in `calls` too), oldest first. */
  rotated: number[];
  /** The core budget the last answer reported; null before the first answer. */
  rate: { remaining: number; resetAt: number } | null;
  /** No call runs before this. */
  holdUntil: number | null;
  /** Why the hold: `back-off` when absent. */
  holdReason?: TGhHold;
}

/** Why no call may run now, and when that ends. */
export interface IGhSkip {
  reason: TGhSkip;
  until: number;
}

/**
 * The calls still in the window at `now`, oldest first, at most CALL_CAP. A call stamped after `now` (the host clock
 * moved back) counts as made now, so it leaves the window within the hour.
 */
const inWindow = (calls: readonly number[], now: number): number[] => calls
  .filter((at) => Number.isFinite(at))
  .map((at) => Math.min(at, now))
  .filter((at) => at > now - CALL_WINDOW_MS)
  .sort((a, b) => a - b)
  .slice(-CALL_CAP);

export class GhCallBudget {
  private calls: number[];
  private rotated: number[];
  private rate: IGhBudgetState['rate'];
  private holdUntil: number | null;
  private holdReason: TGhHold;

  constructor(state: IGhBudgetState | null = null) {
    this.calls = state ? [...state.calls] : [];
    this.rotated = state ? [...state.rotated] : [];
    this.rate = state?.rate ?? null;
    this.holdUntil = state?.holdUntil ?? null;
    this.holdReason = state?.holdReason ?? 'back-off';
  }

  callsInWindow(now: number): number {
    this.calls = inWindow(this.calls, now);
    return this.calls.length;
  }

  rotatedInWindow(now: number): number {
    this.rotated = inWindow(this.rotated, now);
    return this.rotated.length;
  }

  /** Whether the last answer's core budget still holds: a rate is known, and its window has not reset. */
  rateKnown(now: number): boolean {
    return this.rate !== null && now < this.rate.resetAt;
  }

  /**
   * Why no call of class `cls` may run at `now`, or null when one may: the hold first, then the floor, then the cap,
   * then (a rotated call only) the rotated share.
   */
  blocked(now: number, cls: TGhCallClass): IGhSkip | null {
    if (this.holdUntil !== null && now < this.holdUntil) return { reason: this.holdReason, until: this.holdUntil };
    if (this.rateKnown(now) && this.rate!.remaining < RATE_FLOOR) return { reason: 'floor', until: this.rate!.resetAt };
    // A count falls under its limit when the call that many places from the newest leaves the window.
    if (this.callsInWindow(now) >= CALL_CAP) return { reason: 'cap', until: this.calls[this.calls.length - CALL_CAP] + CALL_WINDOW_MS };
    if (cls === 'rotated' && this.rotatedInWindow(now) >= ROTATED_SHARE) {
      return { reason: 'share', until: this.rotated[this.rotated.length - ROTATED_SHARE] + CALL_WINDOW_MS };
    }
    return null;
  }

  /** Count one call of class `cls` at `now`: the caller counts it before it runs, so a failed or cut-off call counts. */
  spend(now: number, cls: TGhCallClass): void {
    this.calls = inWindow([...this.calls, now], now);
    if (cls === 'rotated') this.rotated = inWindow([...this.rotated, now], now);
  }

  /**
   * The budget an answer reported. The reader calls only REST endpoints, so its calls spend `core`; an answer that
   * names no resource is read as core too, so a missing header cannot switch the floor off.
   */
  observe(rate: IGhRate): void {
    if (rate.resource !== 'core' && rate.resource !== 'unknown') return;
    this.rate = { remaining: rate.remaining, resetAt: rate.resetAt };
  }

  /** A rate-limited answer at `now`: hold for BACK_OFF_MS, or to `retryAt` when later; a longer hold stays. */
  backOff(now: number, retryAt: number | undefined): IGhSkip {
    this.holdUntil = Math.max(now + BACK_OFF_MS, retryAt ?? 0, this.holdUntil ?? 0);
    this.holdReason = 'back-off';
    return { reason: 'back-off', until: this.holdUntil };
  }

  serialize(): string {
    const state: IGhBudgetState = { calls: this.calls, rotated: this.rotated, rate: this.rate, holdUntil: this.holdUntil, holdReason: this.holdReason };
    return JSON.stringify(state);
  }
}

/** The hour from `now` counts as spent: no call for CALL_WINDOW_MS. Used when no saved count can be trusted. */
export const spentBudget = (now: number): IGhBudgetState => ({ calls: [], rotated: [], rate: null, holdUntil: now + CALL_WINDOW_MS, holdReason: 'no-count' });

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const savedRate = (value: unknown): IGhBudgetState['rate'] | undefined => {
  if (value === null) return null;
  if (typeof value !== 'object') return undefined;
  const { remaining, resetAt } = value as { remaining?: unknown; resetAt?: unknown };
  return finite(remaining) && finite(resetAt) ? { remaining, resetAt } : undefined;
};

/**
 * A saved budget back into a state; null when the body is not a whole saved budget. A field of the wrong shape makes
 * the whole body damaged, so the caller counts the hour as spent: a damaged count never reads as fewer calls or a
 * shorter hold. A time no answer could give (a hold or a reset further ahead than any header can ask for) is bounded,
 * so a damaged file cannot stop the reader for long.
 */
export const parseGhBudget = (body: string, now: number): IGhBudgetState | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const v = parsed as { calls?: unknown; rotated?: unknown; rate?: unknown; holdUntil?: unknown; holdReason?: unknown };
  if (!Array.isArray(v.calls) || !v.calls.every(finite)) return null;
  if (!Array.isArray(v.rotated) || !v.rotated.every(finite)) return null;
  const rate = savedRate(v.rate);
  if (rate === undefined) return null;
  if (v.holdUntil !== null && !finite(v.holdUntil)) return null;
  if (v.holdReason !== undefined && v.holdReason !== 'back-off' && v.holdReason !== 'no-count') return null;
  return {
    calls: inWindow(v.calls, now),
    rotated: inWindow(v.rotated, now),
    rate: rate && { remaining: rate.remaining, resetAt: Math.min(rate.resetAt, now + RATE_LIMIT_MAX_HOLD_MS) },
    holdUntil: v.holdUntil === null ? null : Math.min(v.holdUntil, now + MAX_SAVED_HOLD_MS),
    holdReason: v.holdReason ?? 'back-off',
  };
};
