import { describe, expect, it, vi } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import { CALL_CAP, CALL_WINDOW_MS, CYCLE_MS } from '@/lib/fleet-cost/gh-budget';
import { FleetCostService } from '@/lib/fleet-cost/fleet-cost-service';
import { POOL_RUN_READS_PER_CYCLE } from '@/lib/fleet-cost/gh-read';
import type { TAwsRunner } from '@/lib/fleet-cost/aws-read';
import type { TGhResult } from '@/lib/gh-api';
import type { IFleetConfigState } from '@/types/fleet-config';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

// FC1 review r1, ruling (a): the independent reviewer's 31 h simulation at the live rates (runs an hour per repo,
// measured 04 Dec), through the service, so it shows the idle signal and the idle-spend alert as the face gets them.
// Each run is queued for 1 min and has one job: on the pool label in the pool repo, else hosted. Review r2: run lengths
// follow the live mix (median 17, p90 41, p99 70 min), so a run often ends after it left the 30 min relist window and
// only the pool's one direct run read a cycle sees it end; the pool repo has a peak hour of 119 runs (hour 20).
// The pool repo goes quiet for 3 h (hours 26 to 29): its last runs end, and the pool stays up with no job.

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse('2026-12-04T00:00:00Z');
const POOL = 'NomuPay/treasury-management';
const RATES: Record<string, number> = {
  [POOL]: 66, 'NomuPay/engineering': 7.4, 'mattdone01/purplemux': 3.8, 'mattdone01/purplemux-mobile': 0.8, 'NomuPay/merchant-config-api': 8.3,
};
const PEAK = { from: START + 20 * HOUR, to: START + 21 * HOUR, runs: 119 };
const QUIET = { from: START + 26 * HOUR, to: START + 29 * HOUR };
const SIM_HOURS = 31;
// The quantiles of the live mix; the two ends (2 and 90 min) are assumed. The golden-ratio sequence picks each run's
// quantile: deterministic, and any stretch of runs spreads over the whole mix.
const LENGTH_MIN: Array<[number, number]> = [[0, 2], [0.5, 17], [0.9, 41], [0.99, 70], [1, 90]];
const lengthMs = (u: number): number => {
  const i = LENGTH_MIN.findIndex(([q]) => q >= u);
  const [[q0, m0], [q1, m1]] = [LENGTH_MIN[Math.max(i - 1, 0)], LENGTH_MIN[i]];
  return Math.round((q1 === q0 ? m1 : m0 + ((u - q0) / (q1 - q0)) * (m1 - m0)) * MIN);
};

interface ISimRun { id: number; created: number; ends: number }

const schedule = (): Record<string, ISimRun[]> => {
  const runs: Record<string, ISimRun[]> = {};
  let id = 1;
  for (const [repo, perHour] of Object.entries(RATES)) {
    runs[repo] = [];
    for (let at = START - 26 * HOUR; at < START + (SIM_HOURS + 2) * HOUR; at += HOUR / (repo === POOL && at >= PEAK.from && at < PEAK.to ? PEAK.runs : perHour)) {
      if (repo === POOL && at >= QUIET.from && at < QUIET.to) continue;
      runs[repo].push({ id, created: Math.round(at), ends: Math.round(at) + lengthMs((id * 0.6180339887498949) % 1) });
      id += 1;
    }
  }
  return runs;
};

const iso = (ms: number) => new Date(ms).toISOString();
const statusAt = (run: ISimRun, now: number) => (now < run.created + MIN ? 'queued' : now < run.ends ? 'in_progress' : 'completed');
const updatedAt = (run: ISimRun, now: number) => (now < run.created + MIN ? run.created : now < run.ends ? run.created + MIN : run.ends);

/** A fake GitHub over the schedule; every call's time and path go to `calls`. */
const fakeGh = (runsOf: Record<string, ISimRun[]>, clock: { now: number }, calls: Array<{ at: number; path: string }>) => async (args: string[]): Promise<TGhResult> => {
  const now = clock.now;
  const path = args[3];
  calls.push({ at: now, path });
  const rate = { resource: 'core', limit: 5_000, remaining: 4_800, used: 200, resetAt: now + 30 * MIN, resetEpochS: Math.floor((now + 30 * MIN) / 1000) };
  if (path === 'rate_limit') {
    return { ok: true, stdout: JSON.stringify({ resources: { core: { limit: 5_000, used: 200, remaining: 4_800, reset: rate.resetEpochS } } }) };
  }
  const params = Object.fromEntries(args.slice(4).filter((_, i) => i % 2 === 1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  const repo = path.split('/').slice(1, 3).join('/');
  const live = runsOf[repo].filter((run) => run.created <= now);
  const body = (run: ISimRun) => ({ id: run.id, created_at: iso(run.created), updated_at: iso(updatedAt(run, now)), status: statusAt(run, now), run_attempt: 1, repository: { private: true } });
  const jobs = /actions\/runs\/(\d+)\/jobs$/.exec(path);
  if (jobs) {
    const run = live.find((r) => r.id === Number(jobs[1]))!;
    const status = statusAt(run, now);
    return { ok: true, rate, stdout: JSON.stringify({ total_count: 1, jobs: [{
      labels: [repo === POOL ? 'v2-ci-ec2' : 'ubuntu-latest'], status, created_at: iso(run.created),
      started_at: status === 'queued' ? null : iso(run.created + MIN), completed_at: status === 'completed' ? iso(run.ends) : null,
    }] }) };
  }
  const one = /actions\/runs\/(\d+)$/.exec(path);
  if (one) return { ok: true, rate, stdout: JSON.stringify(body(live.find((r) => r.id === Number(one[1]))!)) };
  let list = live;
  if (params.status) list = list.filter((run) => statusAt(run, now) === params.status);
  if (params.created?.startsWith('>=')) list = list.filter((run) => run.created >= Date.parse(params.created.slice(2)));
  const page = Number(params.page ?? 1);
  return { ok: true, rate, stdout: JSON.stringify({ workflow_runs: [...list].sort((a, b) => b.created - a.created).slice((page - 1) * 100, page * 100).map(body) }) };
};

const config = (() => {
  const values: Record<string, string> = {
    'github.watch.repos': Object.keys(RATES).filter((repo) => repo !== POOL).join(','),
    'cost.gh.pool-repos': POOL,
  };
  const state: IFleetConfigState = {
    values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, version: 1, setAt: 0, setBy: { workspaceId: null, tabId: null, admin: true } }])),
    versions: {}, history: [],
  };
  return parseFleetCostConfig(state);
})();

/** One pool box up the whole time; billed cost is not readable (the live state). */
const oneBox: TAwsRunner = async (args) => (args[0] === 'ec2'
  ? { ok: true, stdout: JSON.stringify({ Reservations: [{ Instances: [{ InstanceId: 'i-1', InstanceType: 'm7i.8xlarge', State: { Name: 'running' }, LaunchTime: iso(START - HOUR), Tags: [] }] }] }) }
  : { ok: false, stderr: 'AccessDeniedException: ce:GetCostAndUsage' });

/** The most calls in any window of CALL_WINDOW_MS that ends at a call. */
const busiestHour = (stamps: readonly number[]): number => {
  let most = 0;
  for (let end = 0, start = 0; end < stamps.length; end += 1) {
    while (stamps[start] <= stamps[end] - CALL_WINDOW_MS) start += 1;
    most = Math.max(most, end - start + 1);
  }
  return most;
};

export interface ISimResult {
  calls: number;
  busiestHour: number;
  /**
   * Per cycle: the pool repo listed in this cycle, the pool's jobs known (not null), the count, whether the idle-spend
   * alert is on, how far every repo is listed, the runs whose jobs are not read, the pool repo's direct run reads, and
   * the pool jobs queued or running in fact.
   */
  cycles: Array<{ at: number; listed: boolean; known: boolean; active: number | null; alert: boolean; listedThrough: number | null; unreadRuns: number; runReads: number; truth: number }>;
  /** When the last pool run before the quiet spell ends: the pool is idle from then. */
  idleFrom: number;
}

export const simulate = async (): Promise<ISimResult> => {
  const clock = { now: START };
  const calls: Array<{ at: number; path: string }> = [];
  const runsOf = schedule();
  const service = new FleetCostService({
    now: () => clock.now,
    config: async () => config,
    aws: oneBox,
    gh: fakeGh(runsOf, clock, calls),
    agentTabs: async () => [],
    poolReads: async () => [],
    localName: () => 'mdserver1',
    aiSpend: async () => ({ todayUsd: 0, weekUsd: 0, todayTokens: 0, weekTokens: 0, index: 'ready', error: null }),
    loadGhCache: async () => null,
    saveGhCache: async () => {},
    // A saved budget from a quiet hour, so the first cycle may call (a missing file holds the first hour: tested apart).
    loadGhBudget: async () => JSON.stringify({ calls: [], rotated: [], rate: null, holdUntil: null }),
    saveGhBudget: async () => {},
  });
  const cycles: ISimResult['cycles'] = [];
  for (let i = 0; i < SIM_HOURS * (HOUR / CYCLE_MS); i += 1) {
    clock.now = START + i * CYCLE_MS;
    const before = calls.length;
    await service.refresh();
    const view = await service.view();
    const github = view.github.state === 'read' ? view.github : null;
    const poolRow = github?.repos.find((row) => row.repo === POOL);
    cycles.push({
      at: clock.now,
      listed: poolRow?.state === 'read' && poolRow.skip === null && poolRow.readAt === clock.now,
      known: github?.poolJobsActive !== null && github !== null,
      active: github?.poolJobsActive ?? null,
      alert: view.headline.alerts.some((alert) => alert.alert === 'idle-spend'),
      listedThrough: github?.coverage.listedThrough ?? null,
      unreadRuns: github?.coverage.unreadRuns ?? 0,
      runReads: calls.slice(before).filter(({ path }) => path.startsWith(`repos/${POOL}/actions/runs/`) && /\/runs\/\d+$/.test(path)).length,
      truth: runsOf[POOL].filter((run) => run.created <= clock.now && clock.now < run.ends).length,
    });
  }
  const idleFrom = Math.max(...runsOf[POOL].filter((run) => run.created < QUIET.from).map((run) => run.ends));
  return { calls: calls.length, busiestHour: busiestHour(calls.map(({ at }) => at)), cycles, idleFrom };
};

describe('FC1 review r1, ruling (a), and r2: the pool share at the live load shape, 31 h', () => {
  it('lists the pool repo in every cycle, never counts the pool below its real jobs, fires the alert on an idle pool, and holds the cap', async () => {
    const { busiestHour: most, cycles, idleFrom } = await simulate();
    // The cap holds in every hour, measured at every call, not only at the end of a cycle.
    expect(most).toBeLessThanOrEqual(CALL_CAP);
    // The pool repo is listed in every cycle: no floor or back-off is in this load, and the share keeps its room.
    expect(cycles.filter((cycle) => !cycle.listed).map((cycle) => iso(cycle.at))).toEqual([]);
    // The pool's jobs are not known only while the pool is busy (the start, the peak hour): an unknown hides no idle time.
    expect(cycles.filter((cycle) => !cycle.known && cycle.truth === 0).map((cycle) => iso(cycle.at))).toEqual([]);
    // A known count is never below the jobs that really run, so no idle clock starts early. The one direct run read a
    // cycle sees a run that ends after the relist window, so the count is at most 2 over the truth, the peak included.
    const known = cycles.filter((cycle) => cycle.known);
    expect(known.filter((cycle) => cycle.active! < cycle.truth).map((cycle) => iso(cycle.at))).toEqual([]);
    expect(Math.max(...known.map((cycle) => cycle.active! - cycle.truth))).toBeLessThanOrEqual(2);
    expect(cycles.filter((cycle) => cycle.runReads > POOL_RUN_READS_PER_CYCLE)).toEqual([]);
    expect(cycles.filter((cycle) => cycle.at >= PEAK.from && cycle.at < PEAK.to && cycle.runReads > 0).length).toBeGreaterThan(0);
    // While the pool repo runs, the pool is busy and the alert stays off.
    expect(cycles.filter((cycle) => cycle.at < QUIET.from && cycle.alert).map((cycle) => iso(cycle.at))).toEqual([]);
    // The long runs end well inside the quiet spell. From the first cycle after the last one ends, the pool is known and
    // idle to the end of the spell, for over 30 min, and the alert comes one or two cycles after 30 min of idle.
    const idle = cycles.filter((cycle) => cycle.at > idleFrom && cycle.at < QUIET.to);
    expect(idle.filter((cycle) => !cycle.known || cycle.active !== 0).map((cycle) => iso(cycle.at))).toEqual([]);
    expect(idle.length * CYCLE_MS).toBeGreaterThan(30 * MIN);
    const firstAlert = idle.find((cycle) => cycle.alert);
    expect(firstAlert).toBeDefined();
    expect(firstAlert!.at - idleFrom).toBeLessThanOrEqual(30 * MIN + 3 * CYCLE_MS);
    // When the pool repo runs again, the alert goes off at once.
    expect(cycles.filter((cycle) => cycle.at >= QUIET.to + 4 * MIN).some((cycle) => cycle.alert)).toBe(false);
  }, 300_000);
});
