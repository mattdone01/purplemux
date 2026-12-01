import { describe, expect, it } from 'vitest';
import {
  IDLE_FLAG_MS, IDLE_MIN_MS, aedtDayStarts, durationStat, idleOf, median, percentile, ratioText, windowMetrics, windowSince,
} from '@/lib/github-board/metrics';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 22, 45);

describe('percentiles', () => {
  it('median: the middle item, or the mean of the two middle items; null for no items', () => {
    expect(median([])).toBeNull();
    expect(median([5])).toBe(5);
    expect(median([9, 1, 5])).toBe(5);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });

  it('p90 is the nearest rank: ceil(0.9 n)', () => {
    expect(percentile([], 0.9)).toBeNull();
    expect(percentile([7], 0.9)).toBe(7);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
    expect(percentile([10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11], 0.9)).toBe(10);
  });
});

describe('a window\'s issue flow', () => {
  const base = { issuesOpened: 0, issuesClosed: 0, prsOpened: 1, prsMerged: 1, prsClosedUnmerged: 0 };
  const sample = { merged: [], closedIssues: [] };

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

describe('time to merge and time to close, from a sample', () => {
  it('keeps the sample items that ended inside the window and names the sample size and the total', () => {
    const items = [
      { start: NOW - 3 * HOUR, end: NOW - HOUR },        // 2 h, in 24h
      { start: NOW - 10 * HOUR, end: NOW - 2 * HOUR },   // 8 h, in 24h
      { start: NOW - 3 * DAY, end: NOW - 2 * DAY },      // 24 h, in 7d only
      { start: NOW - 40 * DAY, end: NOW - 31 * DAY },    // outside 30d
    ];
    expect(durationStat(items, NOW - DAY, 5)).toEqual({ sampleSize: 2, ofTotal: 5, medianMs: 5 * HOUR, p90Ms: 8 * HOUR });
    expect(durationStat(items, NOW - 7 * DAY, 3)).toMatchObject({ sampleSize: 3, medianMs: 8 * HOUR, p90Ms: 24 * HOUR });
    expect(durationStat([], NOW - DAY, 0)).toEqual({ sampleSize: 0, ofTotal: 0, medianMs: null, p90Ms: null });
  });

  it('an item that ended before it started (clock skew) counts as zero, never negative', () => {
    expect(durationStat([{ start: NOW, end: NOW - HOUR }], NOW - DAY, 1).medianMs).toBe(0);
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
