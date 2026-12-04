import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import {
  BILLED_READ_INTERVAL_MS, BILLED_RETRY_MS, FleetCostService, reposOf, type IFleetCostDeps,
} from '@/lib/fleet-cost/fleet-cost-service';
import { CALL_CAP } from '@/lib/fleet-cost/gh-budget';
import type { TAwsRunner } from '@/lib/fleet-cost/aws-read';
import type { TGhResult } from '@/lib/gh-api';
import type { IFleetConfigState } from '@/types/fleet-config';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const NOW = Date.parse('2026-12-01T23:00:00Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** A time as the GitHub reader writes it in a reason: whole seconds. */
const isoS = (ms: number) => iso(ms).replace('.000Z', 'Z');

const CE_DENIED = 'An error occurred (AccessDeniedException): User: arn:aws:sts::449591255807:assumed-role/agent-run-dev/x is not authorized to perform: ce:GetCostAndUsage';

const configWith = (values: Record<string, string>) => {
  const state: IFleetConfigState = {
    values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, version: 1, setAt: 0, setBy: { workspaceId: null, tabId: null, admin: true } }])),
    versions: {}, history: [],
  };
  return parseFleetCostConfig(state);
};

/** Watched o/r and o/s; the pool's jobs run in o/r. */
const config = configWith({ 'github.watch.repos': 'o/r,o/s', 'cost.gh.pool-repos': 'o/r' });

const instances = (n: number) => JSON.stringify({ Reservations: [{ Instances: Array.from({ length: n }, (_, i) => ({
  InstanceId: `i-${i}`, InstanceType: 'm7i.8xlarge', State: { Name: 'running' }, LaunchTime: iso(NOW - 60 * MIN),
  Tags: [{ Key: 'tier', Value: 'elastic' }, { Key: 'role', Value: 'dense' }],
})) }] });

const okAws = (boxes: number): TAwsRunner => async (args) => (args[0] === 'ec2' ? { ok: true, stdout: instances(boxes) } : { ok: false, stderr: CE_DENIED });

/** A GET /rate_limit answer: the whole core budget left, reset far ahead (the reader reads it before its first call). */
const RATE_BODY: TGhResult = {
  ok: true, stdout: JSON.stringify({ resources: { core: { limit: 5_000, used: 0, remaining: 5_000, reset: Math.floor((NOW + 365 * 24 * 60 * MIN) / 1000) } } }),
};
const isRateRead = (args: string[]) => args[3] === 'rate_limit';

/** The rate read answers; every repo answers with no runs. */
const quietGh = async (args: string[]): Promise<TGhResult> => (isRateRead(args) ? RATE_BODY : { ok: true, stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }) });

/** The rate read answers; each repo answers as `answers` says: a result, or quiet. */
const ghBy = (answers: Record<string, TGhResult>) => async (args: string[]): Promise<TGhResult> => {
  if (isRateRead(args)) return RATE_BODY;
  const repo = args[3].split('/').slice(1, 3).join('/');
  return answers[repo] ?? quietGh(args);
};

/** The rate read answers; every repo call answers `result`. */
const ghAll = (result: TGhResult) => async (args: string[]): Promise<TGhResult> => (isRateRead(args) ? RATE_BODY : result);

/** The repo calls only: the rate read is left out. */
const repoCalls = (gh: { mock: { calls: unknown[][] } }) => gh.mock.calls.filter(([args]) => !isRateRead(args as string[]));

const deps = (overrides: Partial<IFleetCostDeps> = {}): IFleetCostDeps & { clock: { now: number } } => {
  const clock = { now: NOW };
  return {
    clock,
    now: () => clock.now,
    config: async () => config,
    aws: okAws(3),
    gh: quietGh,
    agentTabs: async () => [{ host: null, providerId: 'claude', model: 'claude-opus-5-5', effort: 'high', cliState: 'busy' }],
    poolReads: async () => [],
    localName: () => 'mdserver1',
    aiSpend: async () => ({ todayUsd: 12.5, weekUsd: 80, todayTokens: 1_000, weekTokens: 9_000, index: 'ready', error: null }),
    loadGhCache: async () => null,
    saveGhCache: async () => {},
    loadGhBudget: async () => EMPTY_BUDGET,
    saveGhBudget: async () => {},
    ...overrides,
  };
};

/** A saved budget with no call in it: what the file holds after a quiet hour. */
const EMPTY_BUDGET = JSON.stringify({ calls: [], rotated: [], rate: null, holdUntil: null });

const RATE_LIMITED: TGhResult = { ok: false, code: 'rate-limited', message: 'limit', retryAt: NOW + 5 * MIN };
const TIMEOUT: TGhResult = { ok: false, code: 'timeout', message: 'killed' };
const NOT_FOUND: TGhResult = { ok: false, code: 'http-404', message: 'HTTP 404' };

describe('FleetCostService', () => {
  beforeEach(() => warn.mockClear());

  it('reads the watched repos and the pool repos', () => {
    expect(reposOf(configWith({ 'github.watch.repos': 'o/a' }))).toEqual(['o/a', 'NomuPay/treasury-management']);
  });

  it('r2 N3: reads a repo once whatever its letter case, and the pool jobs still find it', async () => {
    const mixed = configWith({ 'github.watch.repos': 'nomupay/treasury-management' });
    expect(reposOf(mixed)).toEqual(['nomupay/treasury-management']);
    const service = new FleetCostService(deps({ config: async () => mixed }));
    await service.refresh();
    const github = (await service.view()).github;
    expect(github.state).toBe('read');
    if (github.state !== 'read') return;
    expect(github.repos.map((repo) => repo.repo)).toEqual(['nomupay/treasury-management']);
    expect(github.poolJobsActive).toBe(0);
  });

  it('serves pending sections before the first read', async () => {
    const view = await new FleetCostService(deps()).view();
    expect(view.pool).toEqual({ state: 'pending' });
    expect(view.github).toEqual({ state: 'pending' });
    expect(view.headline.boxesUp).toBeNull();
    expect(view.headline.usdPerHour).toEqual({ usd: null, why: 'the runner pool is not read yet' });
    expect(view.agents.state).toBe('read');
  });

  it('reads the pool, carries the Cost Explorer refusal and builds the headline', async () => {
    const service = new FleetCostService(deps());
    await service.refresh();
    const view = await service.view();
    expect(view.pool.state).toBe('read');
    if (view.pool.state !== 'read') return;
    expect(view.pool.totals).toMatchObject({ running: 3, inService: 3, cap: 10, overCap: false });
    expect(view.pool.billed).toEqual({ state: 'refused', reason: 'ce:GetCostAndUsage denied for agent-run-dev', readAt: NOW });
    expect(view.headline).toMatchObject({ boxesUp: 3, agentTabs: 1, machines: 1 });
    expect(view.headline.usdPerHour.usd).toBeCloseTo(3 * 2.016 + (3 * 200 * 0.096) / 730, 2);
    expect(view.ai).toMatchObject({ state: 'read', todayUsd: 12.5 });
  });

  it('asks Cost Explorer at most once a day after a refusal', async () => {
    const aws = vi.fn(okAws(1));
    const d = deps({ aws });
    const service = new FleetCostService(d);
    await service.refresh();
    d.clock.now += 2 * MIN;
    await service.refresh();
    expect(aws.mock.calls.filter(([args]) => args[0] === 'ce')).toHaveLength(1);
    d.clock.now += BILLED_READ_INTERVAL_MS;
    await service.refresh();
    expect(aws.mock.calls.filter(([args]) => args[0] === 'ce')).toHaveLength(2);
  });

  it('r1 nit: asks Cost Explorer again after an hour when the read failed, not a day', async () => {
    const aws = vi.fn<TAwsRunner>(async (args) => (args[0] === 'ec2' ? { ok: true, stdout: instances(1) } : { ok: false, stderr: '', timedOut: true }));
    const d = deps({ aws });
    const service = new FleetCostService(d);
    await service.refresh();
    d.clock.now += BILLED_RETRY_MS;
    await service.refresh();
    expect(aws.mock.calls.filter(([args]) => args[0] === 'ce')).toHaveLength(2);
  });

  it('shows a denied pool read as a refusal, and the headline says why', async () => {
    const service = new FleetCostService(deps({
      aws: async () => ({ ok: false, stderr: 'An error occurred (UnauthorizedOperation): assumed-role/agent-read-dev/x is not authorized to perform: ec2:DescribeInstances' }),
    }));
    await service.refresh();
    const view = await service.view();
    expect(view.pool).toEqual({ state: 'refused', reason: 'ec2:DescribeInstances denied for agent-read-dev', readAt: NOW });
    expect(view.headline.usdPerHour.why).toBe('ec2:DescribeInstances denied for agent-read-dev');
  });

  it('shows an AWS read failure as a failure', async () => {
    const service = new FleetCostService(deps({ aws: async () => ({ ok: false, stderr: 'Could not connect to the endpoint URL' }) }));
    await service.refresh();
    expect((await service.view()).pool).toMatchObject({ state: 'failed', reason: 'ec2:DescribeInstances failed: Could not connect to the endpoint URL' });
  });

  it('shows GitHub as refused when every repo refuses', async () => {
    const service = new FleetCostService(deps({ gh: ghAll(NOT_FOUND) }));
    await service.refresh();
    const github = (await service.view()).github;
    expect(github.state).toBe('refused');
  });

  it('r1 F3 (P4), FC1: a rate-limited first read serves a paused section with the reason word, never ~$0.00', async () => {
    const gh = vi.fn(ghAll(RATE_LIMITED));
    const service = new FleetCostService(deps({ gh }));
    await service.refresh();
    // The rate read, then the first repo: its answer starts the back-off, so the second repo is not asked.
    expect(gh.mock.calls.map(([args]) => args[3])).toEqual(['rate_limit', 'repos/o/r/actions/runs']);
    expect((await service.view()).github).toEqual({ state: 'paused', reason: 'back-off', until: NOW + 60 * MIN, readAt: NOW });
  });

  it('FC1: a refused repo and a repo the budget skipped, none with figures: a failed section that names each reason', async () => {
    const service = new FleetCostService(deps({ gh: ghBy({ 'o/r': NOT_FOUND, 'o/s': RATE_LIMITED }) }));
    await service.refresh();
    expect((await service.view()).github).toMatchObject({
      state: 'failed',
      reason: `o/r: not readable by the agent account (HTTP 404); o/s: rate limited: no GitHub call until ${isoS(NOW + 60 * MIN)}`,
      // FC1 review r1, 5: the rows, so the face words each one in AEDT.
      repos: [{ repo: 'o/r', state: 'refused', skip: null }, { repo: 'o/s', state: 'failed', skip: 'back-off', skipUntil: NOW + 60 * MIN }],
    });
  });

  it('r1 F3: one refused and the rest failed is a failed section, never ~$0.00', async () => {
    const service = new FleetCostService(deps({ gh: ghBy({ 'o/r': TIMEOUT, 'o/s': NOT_FOUND }) }));
    await service.refresh();
    const github = (await service.view()).github;
    expect(github.state).toBe('failed');
  });

  it('r1 F3: one repo failed: the totals say partial and name it, and the pool jobs are not known when it is a pool repo', async () => {
    const service = new FleetCostService(deps({ gh: ghBy({ 'o/r': TIMEOUT }) }));
    await service.refresh();
    const github = (await service.view()).github;
    expect(github.state).toBe('read');
    if (github.state !== 'read') return;
    expect(github.coverage.excluded).toEqual([{ repo: 'o/r', state: 'failed', reason: 'gh did not answer in time' }]);
    expect(github.poolJobsActive).toBeNull();
    // FC1 r1 LOW 5: the face builds the line from the row, so the service serves the row, not a sentence.
    expect(github.poolJobsWhy).toBeNull();
    expect(github.poolJobsNotRead).toMatchObject([{ repo: 'o/r', state: 'failed', reason: 'gh did not answer in time', skip: null, skipUntil: null }]);
  });

  it('r1 F3: a failed pool repo leaves the idle clock unknown, so no false idle-spend red', async () => {
    const d = deps({ gh: ghBy({ 'o/r': TIMEOUT }) });
    const service = new FleetCostService(d);
    await service.refresh();
    d.clock.now += 31 * MIN;
    await service.refresh();
    const view = await service.view();
    expect(view.idleSince).toBeNull();
    expect(view.headline.alerts).toEqual([]);
  });

  it('a refused watched repo that is not a pool repo does not stop the idle clock', async () => {
    const service = new FleetCostService(deps({ gh: ghBy({ 'o/s': NOT_FOUND }) }));
    await service.refresh();
    expect((await service.view()).idleSince).toBe(NOW);
  });

  it('shows an unreadable fleet config as a failure of both reads', async () => {
    const service = new FleetCostService(deps({ config: async () => { throw new Error('config-store-unreadable'); } }));
    await service.refresh();
    const view = await service.view();
    expect(view.pool).toMatchObject({ state: 'failed', reason: 'the fleet config is not readable: config-store-unreadable' });
    expect(view.github.state).toBe('failed');
  });

  it('turns the headline red after 30 minutes of boxes up with no pool job', async () => {
    const d = deps();
    const service = new FleetCostService(d);
    await service.refresh();
    expect((await service.view()).idleSince).toBe(NOW);
    d.clock.now += 31 * MIN;
    await service.refresh();
    const view = await service.view();
    expect(view.idleSince).toBe(NOW);
    expect(view.headline.alerts).toEqual([{ alert: 'idle-spend', reason: '3 boxes up with no pool job queued or running for at least 31 min' }]);
  });

  it('r1 F4: the headline counts live agent tabs only', async () => {
    const service = new FleetCostService(deps({
      agentTabs: async () => [
        { host: null, providerId: 'claude', model: null, effort: null, cliState: 'busy' },
        { host: null, providerId: 'claude', model: null, effort: null, cliState: 'inactive' },
        { host: 'ai-server', providerId: 'codex', model: null, effort: null, cliState: 'inactive' },
      ],
    }));
    expect((await service.view()).headline).toMatchObject({ agentTabs: 1, machines: 1 });
  });

  it('shows a failed agent or AI read as a failure with the reason', async () => {
    const service = new FleetCostService(deps({
      agentTabs: async () => { throw new Error('layout unreadable'); },
      aiSpend: async () => { throw new Error('index gone'); },
    }));
    const view = await service.view();
    expect(view.agents).toMatchObject({ state: 'failed', reason: 'agent tabs not read: layout unreadable' });
    expect(view.ai).toMatchObject({ state: 'failed', reason: 'AI spend not read: index gone' });
    expect(view.headline).toMatchObject({ agentTabs: null, machines: null });
  });

  it('shares one read between concurrent callers', async () => {
    const aws = vi.fn(okAws(1));
    const service = new FleetCostService(deps({ aws }));
    await Promise.all([service.refresh(), service.refresh()]);
    expect(aws.mock.calls.filter(([args]) => args[0] === 'ec2')).toHaveLength(1);
  });

  it('r1 nit, FC1: writes the cache only when the figures changed: a cycle that only listed again writes nothing', async () => {
    const saveGhCache = vi.fn<(body: string) => Promise<void>>(async () => {});
    const d = deps({ saveGhCache });
    const service = new FleetCostService(d);
    await service.refresh();
    d.clock.now += 2 * MIN;
    await service.refresh();
    expect(saveGhCache).toHaveBeenCalledTimes(1);
    expect(JSON.parse(saveGhCache.mock.calls[0][0])['o/r'].listedAt).toBe(NOW);
  });

  it('FC1: saves the call budget before each GitHub call and after its answer, and a normal cycle serves no pause', async () => {
    const events: string[] = [];
    const gh = vi.fn(async (args: string[]): Promise<TGhResult> => { events.push('call'); return quietGh(args); });
    const saveGhBudget = vi.fn(async (_body: string) => { events.push('save'); });
    const service = new FleetCostService(deps({ gh, saveGhBudget }));
    await service.refresh();
    // The rate read (no rate is known yet), then two repos, three calls each: the list since the newest run, then the
    // in-progress and the queued runs. The pool repo o/r comes first.
    expect(gh).toHaveBeenCalledTimes(7);
    expect(gh.mock.calls.map(([args]) => args[3])).toEqual(['rate_limit', ...Array.from({ length: 3 }, () => 'repos/o/r/actions/runs'), ...Array.from({ length: 3 }, () => 'repos/o/s/actions/runs')]);
    expect(events).toEqual(Array.from({ length: 7 }, () => ['save', 'call', 'save']).flat());
    expect(JSON.parse(saveGhBudget.mock.calls[0][0]).calls).toHaveLength(1);
    // Only the calls of the repo that is not a pool repo count against the rotated share.
    expect(JSON.parse(saveGhBudget.mock.calls[13][0])).toMatchObject({ calls: Array.from({ length: 7 }, () => NOW), rotated: [NOW, NOW, NOW] });
    const github = (await service.view()).github;
    expect(github.state).toBe('read');
    if (github.state !== 'read') return;
    expect(github.coverage).toMatchObject({ listedThrough: null, paused: null });
    expect(github.repos.map((repo) => repo.skip)).toEqual([null, null]);
  });

  it('FC1: a held budget restored at start makes no call, and with no earlier listing the section is paused with the reason', async () => {
    const gh = vi.fn(quietGh);
    const held = JSON.stringify({ calls: [], rotated: [], rate: null, holdUntil: NOW + 30 * MIN });
    const service = new FleetCostService(deps({ gh, loadGhBudget: async () => held }));
    await service.refresh();
    expect(gh).not.toHaveBeenCalled();
    expect((await service.view()).github).toEqual({ state: 'paused', reason: 'back-off', until: NOW + 30 * MIN, readAt: NOW });
  });

  it('FC1: after a restart under a held budget, the restored repos are a lower bound listed through the saved time, and the pool jobs are not known', async () => {
    let cache: string | null = null;
    await new FleetCostService(deps({ saveGhCache: async (body) => { cache = body; } })).refresh();
    expect(cache).not.toBeNull();

    const gh = vi.fn(quietGh);
    const d = deps({ gh, loadGhCache: async () => cache, loadGhBudget: async () => JSON.stringify({ calls: [], rotated: [], rate: null, holdUntil: NOW + 60 * MIN }) });
    d.clock.now = NOW + 10 * MIN;
    const service = new FleetCostService(d);
    await service.refresh();
    expect(gh).not.toHaveBeenCalled();
    const github = (await service.view()).github;
    expect(github.state).toBe('read');
    if (github.state !== 'read') return;
    expect(github.repos.map((repo) => [repo.repo, repo.state, repo.skip, repo.readAt])).toEqual([['o/r', 'read', 'back-off', NOW], ['o/s', 'read', 'back-off', NOW]]);
    expect(github.coverage).toMatchObject({ listedThrough: NOW, paused: { reason: 'back-off', until: NOW + 60 * MIN }, excluded: [] });
    expect(github.poolJobsActive).toBeNull();
    expect(github.poolJobsWhy).toBeNull();
    expect(github.poolJobsNotRead).toMatchObject([{ repo: 'o/r', skip: 'back-off', skipUntil: NOW + 60 * MIN }]);
  });

  it('FC1: a budget that cannot be saved before a call stops the reads with the reason; one warning until a save works', async () => {
    let fail = true;
    const gh = vi.fn(quietGh);
    const d = deps({ gh, saveGhBudget: async () => { if (fail) throw new Error('disk full'); } });
    const service = new FleetCostService(d);
    await service.refresh();
    expect(gh).not.toHaveBeenCalled();
    expect((await service.view()).github).toEqual({ state: 'paused', reason: 'unsaved', until: NOW, readAt: NOW });
    const warned = () => warn.mock.calls.filter(([text]) => String(text).startsWith('gh call budget not saved'));
    expect(warned()).toEqual([['gh call budget not saved, so no GitHub call runs: disk full']]);
    d.clock.now += 2 * MIN;
    await service.refresh();
    expect(warned()).toHaveLength(1);
    fail = false;
    d.clock.now += 2 * MIN;
    await service.refresh();
    expect(repoCalls(gh)).toHaveLength(6);
    expect((await service.view()).github.state).toBe('read');
    fail = true;
    d.clock.now += 2 * MIN;
    await service.refresh();
    expect(warned()).toHaveLength(2);
  });

  it('FC1: a budget file that is missing, does not read or is damaged counts the hour as spent, saved at once; the section says why', async () => {
    const cases: [() => Promise<string | null>, string][] = [
      [async () => null, 'gh call budget file is missing or does not read: the hour counts as spent'],
      [async () => { throw new Error('EACCES'); }, 'gh call budget file is missing or does not read: the hour counts as spent'],
      [async () => 'not json', 'gh call budget file is not a saved budget: the hour counts as spent'],
    ];
    for (const [loadGhBudget, why] of cases) {
      warn.mockClear();
      const gh = vi.fn(quietGh);
      const saved: string[] = [];
      const d = deps({ gh, loadGhBudget, saveGhBudget: async (body) => { saved.push(body); } });
      const service = new FleetCostService(d);
      await service.refresh();
      expect(gh).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(([text]) => text)).toContain(why);
      expect((await service.view()).github).toEqual({ state: 'paused', reason: 'no-count', until: NOW + 60 * MIN, readAt: NOW });
      // Saved before any call, so a restart inside the hour keeps the same hold.
      expect(JSON.parse(saved[0])).toEqual({ calls: [], rotated: [], rate: null, holdUntil: NOW + 60 * MIN, holdReason: 'no-count' });
      const again = new FleetCostService(deps({ gh, loadGhBudget: async () => saved[0] }));
      await again.refresh();
      expect((await again.view()).github).toMatchObject({ state: 'paused', reason: 'no-count', until: NOW + 60 * MIN });
      d.clock.now = NOW + 60 * MIN;
      await service.refresh();
      expect(repoCalls(gh)).toHaveLength(6);
    }
  });

  it('FC1 review r1: a pool run queued or running whose jobs are not read leaves the pool jobs not known, never 0, and stops the idle clock', async () => {
    const run = { id: 1, created_at: iso(NOW - MIN), updated_at: iso(NOW - MIN), status: 'queued', run_attempt: 1, repository: { private: true } };
    const gh = vi.fn(async (args: string[]): Promise<TGhResult> => (args[3] === 'repos/o/r/actions/runs'
      ? { ok: true, stdout: JSON.stringify({ workflow_runs: [run] }) }
      : quietGh(args)));
    // Room for four calls: the rate read and the pool repo's three lists. Its job read is over the cap.
    const budget = JSON.stringify({ calls: Array.from({ length: CALL_CAP - 4 }, () => NOW - MIN), rotated: [], rate: null, holdUntil: null });
    const service = new FleetCostService(deps({ gh, loadGhBudget: async () => budget }));
    await service.refresh();
    expect(gh.mock.calls.map(([args]) => args[3])).toEqual(['rate_limit', 'repos/o/r/actions/runs', 'repos/o/r/actions/runs', 'repos/o/r/actions/runs']);
    const view = await service.view();
    const github = view.github;
    expect(github.state).toBe('read');
    if (github.state !== 'read') return;
    expect(github.poolJobsActive).toBeNull();
    expect(github.poolJobsNotRead).toMatchObject([{ repo: 'o/r', state: 'read', skip: null, activeRunsUnread: 1 }]);
    expect(view.idleSince).toBeNull();
  });

  it('FC1 review r1, 2: a rate read that fails makes no other call and serves a paused section with its reason', async () => {
    const gh = vi.fn(async (args: string[]): Promise<TGhResult> => (isRateRead(args) ? TIMEOUT : quietGh(args)));
    const service = new FleetCostService(deps({ gh }));
    await service.refresh();
    expect(gh).toHaveBeenCalledTimes(1);
    expect((await service.view()).github).toEqual({ state: 'paused', reason: 'no-rate', until: NOW, readAt: NOW });
  });

  it('FC1 review r2, LOW 1: a Retry inside the cycle runs no GitHub pass and serves the last figures; the pools still read', async () => {
    const gh = vi.fn(quietGh);
    const aws = vi.fn(okAws(3));
    const d = deps({ gh, aws });
    const service = new FleetCostService(d);
    await service.refresh();
    const passCalls = gh.mock.calls.length;
    const ec2 = () => aws.mock.calls.filter(([args]) => args[0] === 'ec2').length;
    // A Retry 30 s later, then one at 1 min 59 s: no GitHub call, the same read time; the boxes read again each time.
    for (const at of [30_000, 2 * MIN - 1]) {
      d.clock.now = NOW + at;
      await service.refresh();
      expect(gh.mock.calls).toHaveLength(passCalls);
      expect((await service.view()).github).toMatchObject({ state: 'read', readAt: NOW });
    }
    expect(ec2()).toBe(3);
    // The next cycle, 2 min after the last pass started, runs the pass.
    d.clock.now = NOW + 2 * MIN;
    await service.refresh();
    expect(gh.mock.calls.length).toBeGreaterThan(passCalls);
    expect((await service.view()).github).toMatchObject({ state: 'read', readAt: NOW + 2 * MIN });
  });
});
