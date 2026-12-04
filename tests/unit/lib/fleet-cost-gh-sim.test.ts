import { describe, expect, it, vi } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import { CALL_CAP, CALL_WINDOW_MS, CYCLE_MS } from '@/lib/fleet-cost/gh-budget';
import { FleetCostService } from '@/lib/fleet-cost/fleet-cost-service';
import type { TAwsRunner } from '@/lib/fleet-cost/aws-read';
import type { TGhResult } from '@/lib/gh-api';
import type { IFleetConfigState } from '@/types/fleet-config';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

// FC1 review r1, ruling (a): the independent reviewer's 30 h simulation at the live rates (runs an hour per repo,
// measured 04 Dec), through the service, so it shows the idle signal and the idle-spend alert as the face gets them.
// Each run is queued for 1 min, runs for 11 min, and has one job: on the pool label in the pool repo, else hosted.
// The pool repo goes quiet for 2 h (hours 26 to 28): its last runs end, and the pool stays up with no job.

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse('2026-12-04T00:00:00Z');
const POOL = 'NomuPay/treasury-management';
const RATES: Record<string, number> = {
  [POOL]: 66, 'NomuPay/engineering': 7.4, 'mattdone01/purplemux': 3.8, 'mattdone01/purplemux-mobile': 0.8, 'NomuPay/merchant-config-api': 8.3,
};
const QUIET = { from: START + 26 * HOUR, to: START + 28 * HOUR };
const SIM_HOURS = 30;

interface ISimRun { id: number; created: number }

const schedule = (): Record<string, ISimRun[]> => {
  const runs: Record<string, ISimRun[]> = {};
  let id = 1;
  for (const [repo, perHour] of Object.entries(RATES)) {
    runs[repo] = [];
    for (let at = START - 26 * HOUR; at < START + (SIM_HOURS + 2) * HOUR; at += HOUR / perHour) {
      if (repo === POOL && at >= QUIET.from && at < QUIET.to) continue;
      runs[repo].push({ id: id++, created: Math.round(at) });
    }
  }
  return runs;
};

const iso = (ms: number) => new Date(ms).toISOString();
const statusAt = (run: ISimRun, now: number) => (now < run.created + MIN ? 'queued' : now < run.created + 12 * MIN ? 'in_progress' : 'completed');
const updatedAt = (run: ISimRun, now: number) => (now < run.created + MIN ? run.created : now < run.created + 12 * MIN ? run.created + MIN : run.created + 12 * MIN);

/** A fake GitHub over the schedule; every call's time goes to `stamps`. */
const fakeGh = (runsOf: Record<string, ISimRun[]>, clock: { now: number }, stamps: number[]) => async (args: string[]): Promise<TGhResult> => {
  const now = clock.now;
  stamps.push(now);
  const path = args[3];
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
      started_at: status === 'queued' ? null : iso(run.created + MIN), completed_at: status === 'completed' ? iso(run.created + 12 * MIN) : null,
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
   * alert is on, how far every repo is listed, and the runs whose jobs are not read.
   */
  cycles: Array<{ at: number; listed: boolean; known: boolean; active: number | null; alert: boolean; listedThrough: number | null; unreadRuns: number }>;
}

export const simulate = async (): Promise<ISimResult> => {
  const clock = { now: START };
  const stamps: number[] = [];
  const runsOf = schedule();
  const service = new FleetCostService({
    now: () => clock.now,
    config: async () => config,
    aws: oneBox,
    gh: fakeGh(runsOf, clock, stamps),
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
    });
  }
  return { calls: stamps.length, busiestHour: busiestHour(stamps), cycles };
};

describe('FC1 review r1, ruling (a): the pool share at the live load, 30 h', () => {
  it('lists the pool repo in every cycle, keeps an idle pool known for over 30 min so the alert fires, and holds the cap', async () => {
    const { busiestHour: most, cycles } = await simulate();
    // The cap holds in every hour, measured at every call, not only at the end of a cycle.
    expect(most).toBeLessThanOrEqual(CALL_CAP);
    // The pool repo is listed in every cycle: no floor or back-off is in this load, and the share keeps its room.
    expect(cycles.filter((cycle) => !cycle.listed).map((cycle) => iso(cycle.at))).toEqual([]);
    // Its jobs are known in every cycle after the start: the first read finds runs queued or running whose jobs it has
    // not read, and it reads those first (three a cycle), so the pool is "not known" for a few cycles only.
    expect(cycles.filter((cycle) => !cycle.known).map((cycle) => iso(cycle.at))).toEqual(
      [0, 1, 2, 3].map((i) => iso(START + i * CYCLE_MS)),
    );
    // While the pool repo runs, the pool is busy and the alert stays off.
    const busy = cycles.filter((cycle) => cycle.at < QUIET.from);
    expect(busy.some((cycle) => cycle.alert)).toBe(false);
    // In the quiet spell the pool is idle and known for over 30 minutes, and the alert fires.
    const quiet = cycles.filter((cycle) => cycle.at >= QUIET.from && cycle.at < QUIET.to);
    let streak = 0;
    let longest = 0;
    for (const cycle of quiet) {
      streak = cycle.known && cycle.active === 0 ? streak + 1 : 0;
      longest = Math.max(longest, streak);
    }
    expect(longest * CYCLE_MS).toBeGreaterThan(30 * MIN);
    const firstAlert = quiet.find((cycle) => cycle.alert);
    expect(firstAlert).toBeDefined();
    // The last pool run ends 12 min into the spell; the alert comes 30 min after the pool is seen idle.
    expect(firstAlert!.at - QUIET.from).toBeLessThanOrEqual(50 * MIN);
    // When the pool repo runs again, the alert goes off at once.
    expect(cycles.filter((cycle) => cycle.at >= QUIET.to + 4 * MIN).some((cycle) => cycle.alert)).toBe(false);
  }, 120_000);
});
