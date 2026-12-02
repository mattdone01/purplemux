import { describe, expect, it } from 'vitest';
import {
  IDLE_FLAG_MS, IDLE_MIN_MS, aedtDayStarts, durationStat, idleOf, quantile, ratioText, spansInWindow, windowMetrics, windowSince,
} from '@/lib/github-board/metrics';
import type { IEnded, ISpan } from '@/lib/github-board/metrics';

const HOUR = 3_600_000;
const MIN = 60_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 22, 45);

/** n items that ended `endedAgo` before now and took `took` each. */
const items = (n: number, took: number, endedAgo = HOUR): ISpan[] => Array.from({ length: n }, (_, k) => ({ start: NOW - endedAgo - k - took, end: NOW - endedAgo - k }));

describe('the nearest-rank quantile (MC-1b review r3: exact, no weights)', () => {
  it('the lower middle for an even median, rank ceil(0.9 n) for p90, 0.9 x 10 at rank 9 not 10; none is null', () => {
    expect(quantile([], 0.5)).toBeNull();
    expect(quantile([5], 0.9)).toBe(5);
    expect(quantile([1, 5, 9], 0.5)).toBe(5);
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 0.9)).toBe(10);
  });
});

describe('a window\'s issue flow', () => {
  const counts = { issuesOpened: 0, prsOpened: 1, prsClosedUnmerged: 0 };
  const ended = (closed: number): IEnded => ({ merged: [], closed: items(closed, HOUR) });

  it('329 opened vs 265 closed is a red flag at 1.24× with net +64', () => {
    const m = windowMetrics('7d', NOW, { ...counts, issuesOpened: 329 }, ended(265));
    expect(m).toMatchObject({ issuesClosed: 265, openCloseRatio: 329 / 265, netChange: 64, redFlag: true, since: NOW - 7 * DAY });
    expect(ratioText(m)).toBe('329 opened vs 265 closed — 1.24×');
  });

  it('more closed than opened is no flag and a negative net change', () => {
    const m = windowMetrics('24h', NOW, { ...counts, issuesOpened: 3 }, ended(5));
    expect(m).toMatchObject({ openCloseRatio: 0.6, netChange: -2, redFlag: false });
    expect(ratioText(m)).toBe('3 opened vs 5 closed — 0.60×');
  });

  it('opened with none closed is a red flag with no ratio, never a division by zero', () => {
    const m = windowMetrics('24h', NOW, { ...counts, issuesOpened: 4 }, ended(0));
    expect(m).toMatchObject({ openCloseRatio: null, redFlag: true, netChange: 4 });
    expect(ratioText(m)).toBe('4 opened vs 0 closed — none closed');
  });

  it('none opened and none closed is no flag and no ratio', () => {
    const m = windowMetrics('30d', NOW, counts, ended(0));
    expect(m).toMatchObject({ openCloseRatio: null, redFlag: false, netChange: 0 });
    expect(ratioText(m)).toBe('0 opened vs 0 closed — no movement');
  });

  it('equal counts are not a red flag (the flag is opened > closed)', () => {
    expect(windowMetrics('7d', NOW, { ...counts, issuesOpened: 5 }, ended(5)).redFlag).toBe(false);
  });

  it('issues turned off: every issue field is null, never 0 or false', () => {
    const m = windowMetrics('7d', NOW, { ...counts, issuesOpened: null }, { merged: [], closed: null });
    expect(m).toMatchObject({ issuesOpened: null, issuesClosed: null, openCloseRatio: null, netChange: null, redFlag: null, timeToCloseIssue: null });
  });
});

describe('time to merge and time to close: every item, exact (MC-1b review r3)', () => {
  it('a hand-computed truth: 10 merges in the window, median the 5th, p90 the 9th; the count is the merged count', () => {
    // Took 10, 20, …, 100 min, ended 1 h ago; one more ended 31 days ago and is not in the 30 d window.
    const merged: ISpan[] = [...[10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((m, k) => ({ start: NOW - HOUR - k - m * MIN, end: NOW - HOUR - k })),
      { start: NOW - 32 * DAY, end: NOW - 31 * DAY }];
    const m = windowMetrics('30d', NOW, { issuesOpened: 0, prsOpened: 0, prsClosedUnmerged: 0 }, { merged, closed: [] });
    expect(m.prsMerged).toBe(10);
    expect(m.timeToMerge).toEqual({ count: 10, medianMs: 50 * MIN, p90Ms: 90 * MIN });
  });

  it('each window keeps the items that ended inside it: a busy last day sets the 24 h figure, not the 30 d one', () => {
    const ended: IEnded = { merged: [...items(170, 2 * HOUR, HOUR), ...items(2465, HOUR, 3 * DAY)], closed: [] };
    const counts = { issuesOpened: 0, prsOpened: 0, prsClosedUnmerged: 0 };
    expect(windowMetrics('24h', NOW, counts, ended).timeToMerge).toEqual({ count: 170, medianMs: 2 * HOUR, p90Ms: 2 * HOUR });
    expect(windowMetrics('30d', NOW, counts, ended).timeToMerge).toEqual({ count: 2635, medianMs: HOUR, p90Ms: HOUR });
  });

  it('the window boundary: an item that ended exactly at its start is in, one ms earlier is out, one after now is out', () => {
    const since = windowSince('30d', NOW);
    const spans: ISpan[] = [{ start: since - HOUR, end: since }, { start: since - HOUR, end: since - 1 }, { start: NOW, end: NOW + 1 }];
    expect(spansInWindow(spans, '30d', NOW)).toEqual([spans[0]]);
  });

  it('no item is none; an item that ended before it started counts as zero, never negative', () => {
    expect(durationStat([])).toEqual({ count: 0, medianMs: null, p90Ms: null });
    expect(durationStat([{ start: NOW, end: NOW - HOUR }]).medianMs).toBe(0);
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
