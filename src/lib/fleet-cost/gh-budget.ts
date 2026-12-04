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
//
// The state survives a restart: the reader saves it before each call, so a call is never lost from the count, and
// after each answer. It fails closed: a call whose count cannot be saved first is not made, and a saved state that is
// missing or does not read counts the hour as spent (spentBudget, a `no-count` hold).

export const RATE_FLOOR = 3_500;
export const CALL_CAP = 300;
export const CALL_WINDOW_MS = 60 * 60_000;
export const BACK_OFF_MS = 60 * 60_000;
/** The longest hold a saved value may ask for: the back-off, or the longest retry time any header can give. */
const MAX_SAVED_HOLD_MS = Math.max(BACK_OFF_MS, RATE_LIMIT_MAX_HOLD_MS);

export interface IGhBudgetState {
  /** When each call in the window ran, epoch ms, oldest first; at most CALL_CAP. */
  calls: number[];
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
  private rate: IGhBudgetState['rate'];
  private holdUntil: number | null;
  private holdReason: TGhHold;

  constructor(state: IGhBudgetState | null = null) {
    this.calls = state ? [...state.calls] : [];
    this.rate = state?.rate ?? null;
    this.holdUntil = state?.holdUntil ?? null;
    this.holdReason = state?.holdReason ?? 'back-off';
  }

  callsInWindow(now: number): number {
    this.calls = inWindow(this.calls, now);
    return this.calls.length;
  }

  /** Why no call may run at `now`, or null when one may: the back-off first, then the floor, then the cap. */
  blocked(now: number): IGhSkip | null {
    if (this.holdUntil !== null && now < this.holdUntil) return { reason: this.holdReason, until: this.holdUntil };
    if (this.rate !== null && now < this.rate.resetAt && this.rate.remaining < RATE_FLOOR) return { reason: 'floor', until: this.rate.resetAt };
    // The count falls under the cap when the call CALL_CAP places from the newest leaves the window.
    if (this.callsInWindow(now) >= CALL_CAP) return { reason: 'cap', until: this.calls[this.calls.length - CALL_CAP] + CALL_WINDOW_MS };
    return null;
  }

  /** Count one call at `now`: the caller counts it before it runs, so a failed or cut-off call counts too. */
  spend(now: number): void {
    this.calls = inWindow([...this.calls, now], now);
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
    const state: IGhBudgetState = { calls: this.calls, rate: this.rate, holdUntil: this.holdUntil, holdReason: this.holdReason };
    return JSON.stringify(state);
  }
}

/** The hour from `now` counts as spent: no call for CALL_WINDOW_MS. Used when no saved count can be trusted. */
export const spentBudget = (now: number): IGhBudgetState => ({ calls: [], rate: null, holdUntil: now + CALL_WINDOW_MS, holdReason: 'no-count' });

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
  const v = parsed as { calls?: unknown; rate?: unknown; holdUntil?: unknown; holdReason?: unknown };
  if (!Array.isArray(v.calls) || !v.calls.every(finite)) return null;
  const rate = savedRate(v.rate);
  if (rate === undefined) return null;
  if (v.holdUntil !== null && !finite(v.holdUntil)) return null;
  if (v.holdReason !== undefined && v.holdReason !== 'back-off' && v.holdReason !== 'no-count') return null;
  return {
    calls: inWindow(v.calls, now),
    rate: rate && { remaining: rate.remaining, resetAt: Math.min(rate.resetAt, now + RATE_LIMIT_MAX_HOLD_MS) },
    holdUntil: v.holdUntil === null ? null : Math.min(v.holdUntil, now + MAX_SAVED_HOLD_MS),
    holdReason: v.holdReason ?? 'back-off',
  };
};
