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

/** One sampled item: its value and how many items of its slice it stands for. */
export interface IWeighted {
  value: number;
  weight: number;
}

/**
 * The weighted q-quantile: the smallest value whose cumulative weight reaches q of the total. With equal weights it
 * is the nearest-rank percentile (the lower middle item for the median of an even count).
 */
export const weightedQuantile = (items: readonly IWeighted[], q: number): number | null => {
  const kept = items.filter((item) => item.weight > 0);
  if (!kept.length) return null;
  const sorted = [...kept].sort((a, b) => a.value - b.value);
  const target = q * sorted.reduce((sum, item) => sum + item.weight, 0);
  let cumulative = 0;
  for (const item of sorted) {
    cumulative += item.weight;
    if (cumulative >= target - 1e-9) return item.value;
  }
  return sorted[sorted.length - 1].value;
};

export interface ISpan {
  start: number;
  end: number;
}

/**
 * The duration sample is stratified (MC-1 review r1, finding 1): each window is cut into slices by the time the item
 * ended (merged or closed), each slice is read with its own small sample, and each sampled item stands for
 * count / sampled items of its slice. The newest items alone would describe the last day of a busy repository.
 * Bounds are days before now, newest first: one slice per 12 hours. A slice's sample is its newest items by update,
 * and a pull request's update follows its merge (median 0 min, p90 7 min after), so a sample describes the hours just
 * before its slice's newer edge. Measured against all 2620 merged pull requests of treasury-management in 30 d
 * (MC-1b, 1 Dec 2026; true median 82 min, p90 354 min): 8 long slices read 70 min; 24 h slices read 73 min with a p90
 * of 514 min, because each read the same hours of the day; 12 h slices read 82 min and 401 min, inside the spread of
 * a random sample of the same size. The 24 h, 7 d and 30 d windows each end on a bound.
 */
export const SLICE_BOUNDS_DAYS: readonly number[] = Array.from({ length: 61 }, (_, half) => half / 2);

export interface ISlice {
  /** Days before now the slice ends at (newer edge) and starts at (older edge). */
  toDaysAgo: number;
  fromDaysAgo: number;
  /** Items GitHub counted in the slice. */
  count: number;
  /** The sampled items. */
  spans: ISpan[];
}

export const slicesInWindow = (slices: readonly ISlice[], window: TGithubWindow): ISlice[] =>
  slices.filter((slice) => slice.fromDaysAgo * DAY_MS <= WINDOW_MS[window] + 1);

/** The weighted median and p90 of a window's slices; `ofTotal` is what GitHub counted in the window. */
export const durationStat = (slices: readonly ISlice[], ofTotal: number): IGithubDurationStat => {
  const items: IWeighted[] = slices.flatMap((slice) => slice.spans.map((span) => ({
    value: Math.max(0, span.end - span.start), weight: slice.count / slice.spans.length,
  })));
  return { sampleSize: items.length, ofTotal, medianMs: weightedQuantile(items, 0.5), p90Ms: weightedQuantile(items, 0.9) };
};

export interface IWindowCounts {
  /** Null: the repository has issues turned off, or no repository in a total has them on. */
  issuesOpened: number | null;
  issuesClosed: number | null;
  prsOpened: number;
  prsMerged: number;
  prsClosedUnmerged: number;
}

export interface IWindowSamples {
  /** Every slice read; the window keeps its own. */
  merged: readonly ISlice[];
  closedIssues: readonly ISlice[];
}

/** The ratio, net change and red flag; all null when the issue counts are absent (issues turned off). */
const issueFlow = (opened: number | null, closed: number | null): Pick<IGithubWindowMetrics, 'openCloseRatio' | 'netChange' | 'redFlag'> => {
  if (opened === null || closed === null) return { openCloseRatio: null, netChange: null, redFlag: null };
  return { openCloseRatio: closed > 0 ? opened / closed : null, netChange: opened - closed, redFlag: opened > closed };
};

export const windowMetrics = (window: TGithubWindow, now: number, counts: IWindowCounts, samples: IWindowSamples): IGithubWindowMetrics => {
  const since = windowSince(window, now);
  return {
    window,
    since,
    ...counts,
    ...issueFlow(counts.issuesOpened, counts.issuesClosed),
    timeToMerge: durationStat(slicesInWindow(samples.merged, window), counts.prsMerged),
    timeToCloseIssue: counts.issuesClosed === null ? null : durationStat(slicesInWindow(samples.closedIssues, window), counts.issuesClosed),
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
