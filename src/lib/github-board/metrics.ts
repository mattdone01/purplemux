import type { IGithubDurationStat, IGithubWindowMetrics, TGithubWindow } from '@/types/github-board';

// The board's maths (MC-1), pure: the open/close ratio and its red flag, time-to-merge and time-to-close from a
// sample, idle time, and the AEDT days the daily series counts in.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const WINDOW_MS: Readonly<Record<TGithubWindow, number>> = { '24h': DAY_MS, '7d': 7 * DAY_MS, '30d': 30 * DAY_MS };

export const windowSince = (window: TGithubWindow, now: number): number => now - WINDOW_MS[window];

/** A pull request with no update for longer than this is listed under "No activity". */
export const IDLE_MIN_MS = DAY_MS;
/** A pull request idle longer than this is flagged red. */
export const IDLE_FLAG_MS = 3 * DAY_MS;

export const median = (values: readonly number[]): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Nearest-rank percentile: the item at rank ceil(q n). */
export const percentile = (values: readonly number[], q: number): number | null => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length))) - 1];
};

export interface ISpan {
  start: number;
  end: number;
}

/** The sample's spans that ended in the window; `ofTotal` is what GitHub counted in the same window. */
export const durationStat = (spans: readonly ISpan[], since: number, ofTotal: number): IGithubDurationStat => {
  const durations = spans.filter((span) => span.end >= since).map((span) => Math.max(0, span.end - span.start));
  return { sampleSize: durations.length, ofTotal, medianMs: median(durations), p90Ms: percentile(durations, 0.9) };
};

export interface IWindowCounts {
  issuesOpened: number;
  issuesClosed: number;
  prsOpened: number;
  prsMerged: number;
  prsClosedUnmerged: number;
}

export interface IWindowSamples {
  merged: readonly ISpan[];
  closedIssues: readonly ISpan[];
}

export const windowMetrics = (window: TGithubWindow, now: number, counts: IWindowCounts, samples: IWindowSamples): IGithubWindowMetrics => {
  const since = windowSince(window, now);
  return {
    window,
    since,
    ...counts,
    openCloseRatio: counts.issuesClosed > 0 ? counts.issuesOpened / counts.issuesClosed : null,
    netChange: counts.issuesOpened - counts.issuesClosed,
    redFlag: counts.issuesOpened > counts.issuesClosed,
    timeToMerge: durationStat(samples.merged, since, counts.prsMerged),
    timeToCloseIssue: durationStat(samples.closedIssues, since, counts.issuesClosed),
  };
};

/** `329 opened vs 265 closed — 1.24×`. */
export const ratioText = (m: Pick<IGithubWindowMetrics, 'issuesOpened' | 'issuesClosed' | 'openCloseRatio'>): string => {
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
