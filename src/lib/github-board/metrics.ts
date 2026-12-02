import type { IGithubDurationStat, IGithubWindowMetrics, TGithubWindow } from '@/types/github-board';

// The board's maths (MC-1), pure: the open/close ratio and its red flag, the exact time-to-merge and time-to-close of
// every item that ended in a window, idle time, and the AEDT days the daily series counts in.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const WINDOW_MS: Readonly<Record<TGithubWindow, number>> = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };

export const windowSince = (window: TGithubWindow, now: number): number => now - WINDOW_MS[window];

/** A pull request with no update for longer than this is listed under "No activity". */
export const IDLE_MIN_MS = DAY_MS;
/** A pull request idle longer than this is flagged red. */
export const IDLE_FLAG_MS = 3 * DAY_MS;

/** One item that ended in the last 30 days: when it was created and when it merged (closed). */
export interface ISpan {
  start: number;
  end: number;
}

/**
 * The nearest-rank q-quantile of ascending values: the value at rank ceil(q n), the lower middle item for the median
 * of an even count. Rounding q n to 9 places keeps 0.9 × 10 at rank 9, not 10. None is null.
 */
export const quantile = (ascending: readonly number[], q: number): number | null => {
  if (!ascending.length) return null;
  const rank = Math.ceil(Math.round(q * ascending.length * 1e9) / 1e9);
  return ascending[Math.min(ascending.length, Math.max(1, rank)) - 1];
};

/** The items that ended inside the window: since <= end <= now. */
export const spansInWindow = (spans: readonly ISpan[], window: TGithubWindow, now: number): ISpan[] => {
  const since = windowSince(window, now);
  return spans.filter((span) => span.end >= since && span.end <= now);
};

/** The exact median and p90 of every item given; an item that ended before it started counts as zero. */
export const durationStat = (spans: readonly ISpan[]): IGithubDurationStat => {
  const ascending = spans.map((span) => Math.max(0, span.end - span.start)).sort((a, b) => a - b);
  return { count: ascending.length, medianMs: quantile(ascending, 0.5), p90Ms: quantile(ascending, 0.9) };
};

/** The counts GitHub search gives for a window; merged and closed come from the exact read (IEnded). */
export interface IWindowCounts {
  /** Null: the repository has issues turned off, or no repository in a total has them on. */
  issuesOpened: number | null;
  prsOpened: number;
  prsClosedUnmerged: number;
}

/** Every item that ended in the last 30 days, read whole; closed is null when issues are turned off. */
export interface IEnded {
  merged: readonly ISpan[];
  closed: readonly ISpan[] | null;
}

/** The ratio, net change and red flag; all null when the issue counts are absent (issues turned off). */
const issueFlow = (opened: number | null, closed: number | null): Pick<IGithubWindowMetrics, 'openCloseRatio' | 'netChange' | 'redFlag'> => {
  if (opened === null || closed === null) return { openCloseRatio: null, netChange: null, redFlag: null };
  return { openCloseRatio: closed > 0 ? opened / closed : null, netChange: opened - closed, redFlag: opened > closed };
};

/**
 * A window's figures. The merged and closed counts are the items of the exact read that ended in the window, so a count
 * and its durations always agree; the issue figures are null when either issue input is absent.
 */
export const windowMetrics = (window: TGithubWindow, now: number, counts: IWindowCounts, ended: IEnded): IGithubWindowMetrics => {
  const merged = spansInWindow(ended.merged, window, now);
  const closed = ended.closed === null || counts.issuesOpened === null ? null : spansInWindow(ended.closed, window, now);
  const issuesOpened = closed === null ? null : counts.issuesOpened;
  return {
    window,
    since: windowSince(window, now),
    issuesOpened,
    issuesClosed: closed === null ? null : closed.length,
    ...issueFlow(issuesOpened, closed === null ? null : closed.length),
    prsOpened: counts.prsOpened,
    prsMerged: merged.length,
    prsClosedUnmerged: counts.prsClosedUnmerged,
    timeToMerge: durationStat(merged),
    timeToCloseIssue: closed === null ? null : durationStat(closed),
  };
};

/** `329 opened vs 265 closed — 1.24×`; issues turned off say so. */
export const ratioText = (m: Pick<IGithubWindowMetrics, 'issuesOpened' | 'issuesClosed' | 'openCloseRatio'>): string => {
  if (m.issuesOpened === null || m.issuesClosed === null) return 'issues are turned off';
  const head = `${m.issuesOpened} opened vs ${m.issuesClosed} closed`;
  if (m.openCloseRatio !== null) return `${head} — ${m.openCloseRatio.toFixed(2)}×`;
  return `${head} — ${m.issuesOpened > 0 ? 'none closed' : 'no movement'}`;
};

export const idleOf = (updatedAt: number, now: number): { idleMs: number; listed: boolean; flagged: boolean } => {
  const idleMs = Math.max(0, now - updatedAt);
  return { idleMs, listed: idleMs > IDLE_MIN_MS, flagged: idleMs > IDLE_FLAG_MS };
};

// ─── AEDT days ────────────────────────────────────────────────────────────

const SYDNEY = 'Australia/Sydney';
const wallClock = new Intl.DateTimeFormat('en-AU', {
  timeZone: SYDNEY, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});

const sydneyParts = (ms: number): { y: number; m: number; d: number; wallAsUtc: number } => {
  const p = Object.fromEntries(wallClock.formatToParts(new Date(ms)).map((part) => [part.type, Number(part.value)]));
  return { y: p.year, m: p.month - 1, d: p.day, wallAsUtc: Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) };
};

/** Sydney's offset from UTC at `ms`, in ms. */
const offsetAt = (ms: number): number => sydneyParts(Math.floor(ms / 1000) * 1000).wallAsUtc - Math.floor(ms / 1000) * 1000;

/** The instant Sydney's calendar day y-m-d starts. */
const sydneyMidnight = (y: number, m: number, d: number): number => {
  const wall = Date.UTC(y, m, d);
  const first = wall - offsetAt(wall - 10 * HOUR_MS);
  return wall - offsetAt(first);
};

/** The start of each of the last `count` Sydney days, oldest first; the last is today. */
export const aedtDayStarts = (now: number, count: number): number[] => {
  const today = sydneyParts(now);
  return Array.from({ length: count }, (_, i) => sydneyMidnight(today.y, today.m, today.d - (count - 1 - i)));
};
