import { describe, expect, it } from 'vitest';
import {
  IDLE_FLAG_MS, IDLE_MIN_MS, SLICE_BOUNDS_DAYS, aedtDayStarts, durationStat, idleOf, ratioText, slicesInWindow, weightedQuantile, windowMetrics,
  windowSince,
} from '@/lib/github-board/metrics';
import type { ISlice } from '@/lib/github-board/metrics';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 22, 45);

describe('weighted quantiles', () => {
  const equal = (values: number[]) => values.map((value) => ({ value, weight: 1 }));

  it('equal weights give the nearest rank: the lower middle for an even median, rank ceil(0.9 n) for p90; none is null', () => {
    expect(weightedQuantile([], 0.5)).toBeNull();
    expect(weightedQuantile(equal([5]), 0.9)).toBe(5);
    expect(weightedQuantile(equal([9, 1, 5]), 0.5)).toBe(5);
    expect(weightedQuantile(equal([4, 1, 3, 2]), 0.5)).toBe(2);
    expect(weightedQuantile(equal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 0.9)).toBe(9);
  });

  it('a heavy item moves the quantile to itself; a zero weight counts for nothing', () => {
    expect(weightedQuantile([{ value: 1, weight: 1 }, { value: 10, weight: 9 }], 0.5)).toBe(10);
    expect(weightedQuantile([{ value: 1, weight: 0 }, { value: 10, weight: 1 }], 0.5)).toBe(10);
  });
});

describe('a window\'s issue flow', () => {
  const base = { issuesOpened: 0, issuesClosed: 0, prsOpened: 1, prsMerged: 1, prsClosedUnmerged: 0 };
  const sample = { merged: [] as ISlice[], closedIssues: [] as ISlice[] };

  it('329 opened vs 265 closed is a red flag at 1.24× with net +64', () => {
    const m = windowMetrics('7d', NOW, { ...base, issuesOpened: 329, issuesClosed: 265 }, sample);
    expect(m).toMatchObject({ openCloseRatio: 329 / 265, netChange: 64, redFlag: true, since: NOW - 7 * DAY });
    expect(ratioText(m)).toBe('329 opened vs 265 closed — 1.24×');
  });

  it('more closed than opened is no flag and a negative net change', () => {
    const m = windowMetrics('24h', NOW, { ...base, issuesOpened: 3, issuesClosed: 5 }, sample);
    expect(m).toMatchObject({ openCloseRatio: 0.6, netChange: -2, redFlag: false });
    expect(ratioText(m)).toBe('3 opened vs 5 closed — 0.60×');
  });

  it('opened with none closed is a red flag with no ratio, never a division by zero', () => {
    const m = windowMetrics('24h', NOW, { ...base, issuesOpened: 4, issuesClosed: 0 }, sample);
    expect(m).toMatchObject({ openCloseRatio: null, redFlag: true, netChange: 4 });
    expect(ratioText(m)).toBe('4 opened vs 0 closed — none closed');
  });

  it('none opened and none closed is no flag and no ratio', () => {
    const m = windowMetrics('30d', NOW, base, sample);
    expect(m).toMatchObject({ openCloseRatio: null, redFlag: false, netChange: 0 });
    expect(ratioText(m)).toBe('0 opened vs 0 closed — no movement');
  });

  it('equal counts are not a red flag (the flag is opened > closed)', () => {
    expect(windowMetrics('7d', NOW, { ...base, issuesOpened: 5, issuesClosed: 5 }, sample).redFlag).toBe(false);
  });
});

describe('time to merge and time to close, from a stratified sample (review r1, finding 1)', () => {
  const slice = (i: number, count: number, durations: number[]): ISlice => ({
    toDaysAgo: SLICE_BOUNDS_DAYS[i], fromDaysAgo: SLICE_BOUNDS_DAYS[i + 1], count,
    spans: durations.map((d, k) => ({ start: NOW - SLICE_BOUNDS_DAYS[i] * DAY - k * 1000 - d, end: NOW - SLICE_BOUNDS_DAYS[i] * DAY - k * 1000 })),
  });

  it('one slice per 12 hours (MC-1b): the 24 h, 7 d and 30 d windows each end on a bound', () => {
    expect(SLICE_BOUNDS_DAYS).toEqual(Array.from({ length: 61 }, (_, half) => half / 2));
    const all = SLICE_BOUNDS_DAYS.slice(0, -1).map((_, i) => slice(i, 1, [HOUR]));
    expect(slicesInWindow(all, '24h')).toHaveLength(2);
    expect(slicesInWindow(all, '7d')).toHaveLength(14);
    expect(slicesInWindow(all, '30d')).toHaveLength(60);
  });

  it('a busy last day does not set the 30 d median: each slice weighs what GitHub counted in it', () => {
    // 170 merges in the last day took 2 h (85 in each half); 42 or 43 in each older half day took 1 h. The newest 100
    // alone would say 2 h.
    const slices = [slice(0, 85, Array(9).fill(2 * HOUR)), slice(1, 85, Array(9).fill(2 * HOUR)),
      ...Array.from({ length: 58 }, (_, k) => slice(k + 2, k % 2 ? 42 : 43, Array(9).fill(HOUR)))];
    expect(durationStat(slicesInWindow(slices, '24h'), 170)).toEqual({ sampleSize: 18, ofTotal: 170, medianMs: 2 * HOUR, p90Ms: 2 * HOUR });
    expect(durationStat(slicesInWindow(slices, '30d'), 2635)).toEqual({ sampleSize: 540, ofTotal: 2635, medianMs: HOUR, p90Ms: HOUR });
  });

  it('a repository with few items is read whole and weighs its own count, not its sample size', () => {
    const busy = slice(0, 1000, Array(30).fill(HOUR));
    const quiet = slice(0, 5, Array(5).fill(10 * HOUR));
    expect(durationStat([busy, quiet], 1005)).toMatchObject({ sampleSize: 35, medianMs: HOUR, p90Ms: HOUR });
  });

  it('no item is none; an item that ended before it started counts as zero, never negative', () => {
    expect(durationStat([], 0)).toEqual({ sampleSize: 0, ofTotal: 0, medianMs: null, p90Ms: null });
    expect(durationStat([{ toDaysAgo: 0, fromDaysAgo: 1, count: 1, spans: [{ start: NOW, end: NOW - HOUR }] }], 1).medianMs).toBe(0);
  });
});

describe('idle time', () => {
  it('idle is now minus the last update; past 24 h it is listed, past 72 h flagged', () => {
    expect(IDLE_MIN_MS).toBe(DAY);
    expect(IDLE_FLAG_MS).toBe(3 * DAY);
    expect(idleOf(NOW - 25 * HOUR, NOW)).toEqual({ idleMs: 25 * HOUR, listed: true, flagged: false });
    expect(idleOf(NOW - 73 * HOUR, NOW)).toEqual({ idleMs: 73 * HOUR, listed: true, flagged: true });
    expect(idleOf(NOW - HOUR, NOW)).toEqual({ idleMs: HOUR, listed: false, flagged: false });
    expect(idleOf(NOW + HOUR, NOW)).toEqual({ idleMs: 0, listed: false, flagged: false });
  });
});

describe('windows and AEDT days', () => {
  it('a window starts its length before now', () => {
    expect(windowSince('24h', NOW)).toBe(NOW - DAY);
    expect(windowSince('7d', NOW)).toBe(NOW - 7 * DAY);
    expect(windowSince('30d', NOW)).toBe(NOW - 30 * DAY);
  });

  it('30 days that start at Sydney midnight, oldest first, the last one today', () => {
    const days = aedtDayStarts(NOW, 30);
    expect(days).toHaveLength(30);
    // 22:45 UTC on 1 Dec is 09:45 AEDT on 2 Dec: today starts at 13:00 UTC on 1 Dec.
    expect(days[29]).toBe(Date.UTC(2026, 11, 1, 13));
    expect(days[28]).toBe(Date.UTC(2026, 10, 30, 13));
    expect(days[0]).toBe(Date.UTC(2026, 10, 2, 13));
  });

  it('a day across the change from AEST to AEDT is 23 hours long', () => {
    // AEDT starts 4 Oct 2026 at 02:00 AEST: 3 Oct starts 14:00 UTC, 4 Oct 14:00 UTC, 5 Oct 13:00 UTC.
    const days = aedtDayStarts(Date.UTC(2026, 9, 5, 1), 3);
    expect(days).toEqual([Date.UTC(2026, 9, 2, 14), Date.UTC(2026, 9, 3, 14), Date.UTC(2026, 9, 4, 13)]);
  });
});
