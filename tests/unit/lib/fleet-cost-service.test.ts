import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import {
  BILLED_READ_INTERVAL_MS, BILLED_RETRY_MS, FleetCostService, reposOf, type IFleetCostDeps,
} from '@/lib/fleet-cost/fleet-cost-service';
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

/** Every repo answers with no runs. */
const quietGh = async (): Promise<TGhResult> => ({ ok: true, stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }) });

/** Each repo answers as `answers` says: a result, or quiet. */
const ghBy = (answers: Record<string, TGhResult>) => async (args: string[]): Promise<TGhResult> => {
  const repo = args[3].split('/').slice(1, 3).join('/');
  return answers[repo] ?? quietGh();
};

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
const EMPTY_BUDGET = JSON.stringify({ calls: [], rate: null, holdUntil: null });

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
    const service = new FleetCostService(deps({ gh: async () => NOT_FOUND }));
    await service.refresh();
    const github = (await service.view()).github;
    expect(github.state).toBe('refused');
  });

  it('r1 F3 (P4), FC1: a rate-limited first read serves a paused section with the reason word, never ~$0.00', async () => {
    const gh = vi.fn(async () => RATE_LIMITED);
    const service = new FleetCostService(deps({ gh }));
    await service.refresh();
    // The first answer starts the back-off, so the second repo is not asked.
    expect(gh).toHaveBeenCalledTimes(1);
    expect((await service.view()).github).toEqual({ state: 'paused', reason: 'back-off', until: NOW + 60 * MIN, readAt: NOW });
  });

  it('FC1: a refused repo and a repo the budget skipped, none with figures: a failed section that names each reason', async () => {
    const service = new FleetCostService(deps({ gh: ghBy({ 'o/r': NOT_FOUND, 'o/s': RATE_LIMITED }) }));
    await service.refresh();
    expect((await service.view()).github).toMatchObject({
      state: 'failed',
      reason: `o/r: not readable by the agent account (HTTP 404); o/s: rate limited: no GitHub call until ${isoS(NOW + 60 * MIN)}`,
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
    expect(github.poolJobsWhy).toBe('o/r not read: gh did not answer in time');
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
    const gh = vi.fn(async (): Promise<TGhResult> => { events.push('call'); return quietGh(); });
    const saveGhBudget = vi.fn(async (_body: string) => { events.push('save'); });
    const service = new FleetCostService(deps({ gh, saveGhBudget }));
    await service.refresh();
    // Two repos, three calls each: the list since the newest run, then the in-progress and the queued runs.
    expect(gh).toHaveBeenCalledTimes(6);
    expect(events).toEqual(Array.from({ length: 6 }, () => ['save', 'call', 'save']).flat());
    expect(JSON.parse(saveGhBudget.mock.calls[0][0]).calls).toHaveLength(1);
    expect(JSON.parse(saveGhBudget.mock.calls[11][0]).calls).toHaveLength(6);
    const github = (await service.view()).github;
    expect(github.state).toBe('read');
    if (github.state !== 'read') return;
    expect(github.coverage).toMatchObject({ listedThrough: null, paused: null });
    expect(github.repos.map((repo) => repo.skip)).toEqual([null, null]);
  });

  it('FC1: a held budget restored at start makes no call, and with no earlier listing the section is paused with the reason', async () => {
    const gh = vi.fn(quietGh);
    const held = JSON.stringify({ calls: [], rate: null, holdUntil: NOW + 30 * MIN });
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
    const d = deps({ gh, loadGhCache: async () => cache, loadGhBudget: async () => JSON.stringify({ calls: [], rate: null, holdUntil: NOW + 60 * MIN }) });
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
    expect(github.poolJobsWhy).toBe(`o/r not read: rate limited: no GitHub call until ${isoS(NOW + 60 * MIN)}`);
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
    expect(gh).toHaveBeenCalledTimes(6);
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
      expect(JSON.parse(saved[0])).toEqual({ calls: [], rate: null, holdUntil: NOW + 60 * MIN, holdReason: 'no-count' });
      const again = new FleetCostService(deps({ gh, loadGhBudget: async () => saved[0] }));
      await again.refresh();
      expect((await again.view()).github).toMatchObject({ state: 'paused', reason: 'no-count', until: NOW + 60 * MIN });
      d.clock.now = NOW + 60 * MIN;
      await service.refresh();
      expect(gh).toHaveBeenCalledTimes(6);
    }
  });
});
