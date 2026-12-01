import { describe, expect, it } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import {
  IDLE_SPEND_MS, aedtDayStart, boxInterval, buildHeadline, headlineAlerts, hostedTotal, inService, jobLabel, jobMinutes,
  labelRows, nextIdleSince, overlapHours, poolTotals, type IGhJob,
} from '@/lib/fleet-cost/estimate';
import type { IRunnerBox } from '@/types/fleet-cost';
import type { IFleetConfigState } from '@/types/fleet-config';

const HOUR = 3_600_000;
const configWith = (values: Record<string, string>): IFleetConfigState => ({
  values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, version: 1, setAt: 0, setBy: { workspaceId: null, tabId: null, admin: true } }])),
  versions: {},
  history: [],
});
const config = parseFleetCostConfig(configWith({}));

const box = (overrides: Partial<IRunnerBox> = {}): IRunnerBox => ({
  id: 'i-1', name: 'b1', type: 'm7i.8xlarge', state: 'running', tier: 'elastic', role: 'dense', launchedAt: null, stoppedAt: null, drain: false, ...overrides,
});

// 2026-12-02 10:00 AEDT (UTC+11) = 2026-12-01 23:00Z; the AEDT day began 2026-12-01 13:00Z.
const NOW = Date.parse('2026-12-01T23:00:00Z');
const DAY_START = Date.parse('2026-12-01T13:00:00Z');

describe('aedtDayStart', () => {
  it('is local midnight in Sydney during daylight time (UTC+11)', () => {
    expect(aedtDayStart(NOW)).toBe(DAY_START);
  });

  it('is local midnight in Sydney during standard time (UTC+10)', () => {
    expect(aedtDayStart(Date.parse('2026-06-15T05:00:00Z'))).toBe(Date.parse('2026-06-14T14:00:00Z'));
  });

  it('keeps the day that starts in standard time on the day daylight time begins (4 Oct 2026)', () => {
    // 4 Oct 2026 03:00 AEDT = 3 Oct 16:00Z; midnight that day was AEST, 3 Oct 14:00Z.
    expect(aedtDayStart(Date.parse('2026-10-03T16:00:00Z'))).toBe(Date.parse('2026-10-03T14:00:00Z'));
  });
});

describe('box intervals', () => {
  it('runs from the last start to now while running', () => {
    expect(boxInterval(box({ launchedAt: NOW - 2 * HOUR }), NOW)).toEqual([NOW - 2 * HOUR, NOW]);
  });

  it('runs to the stop time for a stopped box that names one, and is unknown otherwise', () => {
    expect(boxInterval(box({ state: 'stopped', launchedAt: NOW - 5 * HOUR, stoppedAt: NOW - 3 * HOUR }), NOW)).toEqual([NOW - 5 * HOUR, NOW - 3 * HOUR]);
    expect(boxInterval(box({ state: 'stopped', launchedAt: NOW - 5 * HOUR }), NOW)).toBeNull();
    expect(boxInterval(box({ launchedAt: null }), NOW)).toBeNull();
  });

  it('clips an interval to a window', () => {
    expect(overlapHours([NOW - 20 * HOUR, NOW], DAY_START, NOW)).toBe(10);
    expect(overlapHours([NOW - 20 * HOUR, NOW - 15 * HOUR], DAY_START, NOW)).toBe(0);
  });

  it('counts a box in service as the cap does: not retired, not terminated', () => {
    expect(inService(box())).toBe(true);
    expect(inService(box({ state: 'stopped' }))).toBe(true);
    expect(inService(box({ tier: 'retired' }))).toBe(false);
    expect(inService(box({ state: 'terminated' }))).toBe(false);
  });
});

describe('pool estimate', () => {
  const ebsPerHour = (200 * 0.096) / 730;

  it('prices boxes up at the hourly rate and every volume while its box exists', () => {
    const boxes = [
      box({ id: 'a', launchedAt: NOW - 2 * HOUR }),
      box({ id: 'b', launchedAt: NOW - 30 * HOUR }),
      box({ id: 'c', state: 'stopped', launchedAt: NOW - 12 * HOUR, stoppedAt: NOW - 11 * HOUR }),
    ];
    const t = poolTotals(boxes, config, NOW);
    expect(t.running).toBe(2);
    expect(t.inService).toBe(3);
    expect(t.overCap).toBe(false);
    // Today began 10 h ago (AEDT midnight): a 2 h, b 10 h, and c ran 12 h to 11 h ago, before it: 0 h.
    expect(t.boxHoursToday).toBe(12);
    expect(t.boxHours7d).toBe(33);
    const perHour = 2 * 2.016 + 3 * ebsPerHour;
    expect(t.usdPerHourNow).toEqual({ usd: Math.round(perHour * 100) / 100, why: null });
    expect(t.projectedUsdPerDay.usd).toBe(Math.round(perHour * 24 * 100) / 100);
    expect(t.projectedUsdPerMonth.usd).toBe(Math.round(perHour * 730 * 100) / 100);
    expect(t.usdToday.usd).toBe(Math.round((12 * 2.016 + 3 * ebsPerHour * 10) * 100) / 100);
  });

  it('ten m7i.8xlarge boxes up cost about $20.43 an hour', () => {
    const boxes = Array.from({ length: 10 }, (_, i) => box({ id: `i-${i}`, launchedAt: NOW - HOUR }));
    expect(poolTotals(boxes, config, NOW).usdPerHourNow.usd).toBe(20.42);
  });

  it('is over the cap at 11 boxes in service, and a retired box does not count', () => {
    const boxes = Array.from({ length: 11 }, (_, i) => box({ id: `i-${i}`, launchedAt: NOW - HOUR }));
    expect(poolTotals(boxes, config, NOW).overCap).toBe(true);
    boxes[0] = box({ id: 'r', tier: 'retired', launchedAt: NOW - HOUR });
    expect(poolTotals(boxes, config, NOW).overCap).toBe(false);
  });

  it('estimates nothing when a box type has no price, and says which', () => {
    const t = poolTotals([box({ type: 'c7i.large', launchedAt: NOW - HOUR })], config, NOW);
    expect(t.usdPerHourNow.usd).toBeNull();
    expect(t.usdPerHourNow.why).toContain('c7i.large');
    expect(t.usdToday.usd).toBeNull();
  });

  it('uses a configured price over the default', () => {
    const custom = parseFleetCostConfig(configWith({ 'cost.aws.price.m7i.8xlarge': '1' }));
    expect(poolTotals([box({ launchedAt: NOW - HOUR })], custom, NOW).usdPerHourNow.usd).toBe(Math.round((1 + ebsPerHour) * 100) / 100);
  });
});

const job = (overrides: Partial<IGhJob> = {}): IGhJob => ({
  runId: 1, labels: ['ubuntu-24.04'], status: 'completed', createdAt: NOW - HOUR, startedAt: NOW - HOUR, completedAt: NOW - HOUR + 90_000,
  publicRepo: false, ...overrides,
});

describe('GitHub job minutes', () => {
  it('rounds each job up to the whole minute; a job that never ran is 0', () => {
    expect(jobMinutes(job())).toBe(2);
    expect(jobMinutes(job({ completedAt: NOW - HOUR }))).toBe(0);
    expect(jobMinutes(job({ startedAt: null }))).toBe(0);
    expect(jobMinutes(job({ status: 'in_progress', completedAt: null }))).toBe(0);
  });

  it('bills a job under its first label that is not self-hosted', () => {
    expect(jobLabel(job({ labels: ['self-hosted', 'v2-ci-ec2'] }))).toBe('v2-ci-ec2');
    expect(jobLabel(job({ labels: [] }))).toBe('(no label)');
  });

  it('sums minutes and dollars per label for 24 h and 7 days, and counts running and queued jobs', () => {
    const rows = labelRows([
      job(),
      job({ completedAt: NOW - 2 * 86_400_000, startedAt: NOW - 2 * 86_400_000 - 600_000 }),
      job({ labels: ['ubuntu-latest-8-core'], startedAt: NOW - 10 * 60_000, completedAt: NOW - 5 * 60_000 }),
      job({ labels: ['ubuntu-latest-8-core'], status: 'in_progress', completedAt: null }),
      job({ labels: ['v2-ci-ec2'], status: 'queued', startedAt: null, completedAt: null }),
      job({ completedAt: NOW - 8 * 86_400_000 }),
    ], config, NOW);
    const hosted = rows.find((row) => row.label === 'ubuntu-24.04')!;
    expect(hosted).toMatchObject({ minutes24h: 2, minutes7d: 12, usd24h: { usd: 0.01 }, usd7d: { usd: 0.07 } });
    const big = rows.find((row) => row.label === 'ubuntu-latest-8-core')!;
    expect(big).toMatchObject({ inProgress: 1, minutes24h: 5, usd24h: { usd: 0.11 } });
    const pool = rows.find((row) => row.label === 'v2-ci-ec2')!;
    expect(pool).toMatchObject({ selfHosted: true, queued: 1, usd24h: { usd: null } });
    expect(pool.usd24h.why).toContain('EC2 pool');
    expect(hostedTotal(rows, 'usd24h')).toEqual({ usd: 0.12, why: null });
  });

  it('leaves an unpriced hosted label, and the total, not estimated', () => {
    const rows = labelRows([job({ labels: ['windows-11-arm'] }), job()], config, NOW);
    expect(rows.find((row) => row.label === 'windows-11-arm')!.usd7d).toEqual({ usd: null, why: expect.stringContaining('cost.gh.price.windows-11-arm') });
    expect(hostedTotal(rows, 'usd7d').usd).toBeNull();
  });

  it('r1 F6: a public repo\'s standard runner is free, and its minutes say so', () => {
    const rows = labelRows([job({ publicRepo: true }), job({ publicRepo: true, labels: ['ubuntu-latest-8-core'] })], config, NOW);
    expect(rows.find((row) => row.label === 'ubuntu-24.04')).toMatchObject({ minutes7d: 2, freeMinutes7d: 2, usd7d: { usd: 0, why: null } });
    // A larger runner is billed on a public repo too.
    expect(rows.find((row) => row.label === 'ubuntu-latest-8-core')).toMatchObject({ freeMinutes7d: 0, usd7d: { usd: 0.04 } });
  });

  it('r1 F6: macOS and Windows have a default price, so a release does not blank the total', () => {
    const rows = labelRows([job({ labels: ['macos-14'] }), job({ labels: ['windows-latest'] })], config, NOW);
    expect(rows.find((row) => row.label === 'macos-14')!.usd7d).toEqual({ usd: 0.12, why: null });
    expect(rows.find((row) => row.label === 'windows-latest')!.usd7d).toEqual({ usd: 0.02, why: null });
    expect(hostedTotal(rows, 'usd7d')).toEqual({ usd: 0.14, why: null });
  });

  it('r1 F6: an unpriced label on a public repo\'s free runner does not blank the total', () => {
    const rows = labelRows([job({ publicRepo: true, labels: ['macos-14'] })], config, NOW);
    expect(hostedTotal(rows, 'usd7d')).toEqual({ usd: 0, why: null });
  });
});

describe('idle spend', () => {
  it('starts the clock at the first read with boxes up and no pool job, and keeps it', () => {
    expect(nextIdleSince(null, 3, 0, NOW)).toBe(NOW);
    expect(nextIdleSince(NOW - HOUR, 3, 0, NOW)).toBe(NOW - HOUR);
  });

  it('stops the clock when a pool job runs, no box is up, or the jobs are not read', () => {
    expect(nextIdleSince(NOW - HOUR, 3, 1, NOW)).toBeNull();
    expect(nextIdleSince(NOW - HOUR, 0, 0, NOW)).toBeNull();
    expect(nextIdleSince(NOW - HOUR, 3, null, NOW)).toBeNull();
    expect(nextIdleSince(NOW - HOUR, null, 0, NOW)).toBeNull();
  });

  it('alerts after 30 minutes idle, not at 30', () => {
    const totals = poolTotals([box({ launchedAt: NOW - HOUR })], config, NOW);
    expect(headlineAlerts(totals, NOW - IDLE_SPEND_MS, NOW)).toEqual([]);
    expect(headlineAlerts(totals, NOW - IDLE_SPEND_MS - 60_000, NOW)).toEqual([
      { alert: 'idle-spend', reason: '1 boxes up with no pool job queued or running for at least 31 min' },
    ]);
  });

  it('alerts over the cap', () => {
    const totals = poolTotals(Array.from({ length: 11 }, (_, i) => box({ id: `i-${i}`, launchedAt: NOW - HOUR })), config, NOW);
    expect(headlineAlerts(totals, null, NOW)).toEqual([{ alert: 'over-cap', reason: '11 boxes in service, over the cap of 10' }]);
  });
});

describe('headline', () => {
  it('says why each figure is missing when the pool is not read', () => {
    const headline = buildHeadline({ totals: null, poolWhy: 'ec2:DescribeInstances denied for agent-run-dev', agents: null, idleSince: null, now: NOW });
    expect(headline).toMatchObject({ boxesUp: null, agentTabs: null, machines: null, alerts: [] });
    expect(headline.usdPerHour).toEqual({ usd: null, why: 'ec2:DescribeInstances denied for agent-run-dev' });
  });
});
