import { describe, expect, it, vi } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import { BILLED_READ_INTERVAL_MS, FleetCostService, type IFleetCostDeps } from '@/lib/fleet-cost/fleet-cost-service';
import type { TAwsRunner } from '@/lib/fleet-cost/aws-read';
import type { TGhResult } from '@/lib/gh-api';
import type { IFleetConfigState } from '@/types/fleet-config';

const NOW = Date.parse('2026-12-01T23:00:00Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const CE_DENIED = 'An error occurred (AccessDeniedException): User: arn:aws:sts::449591255807:assumed-role/agent-run-dev/x is not authorized to perform: ce:GetCostAndUsage';

const config = (() => {
  const state: IFleetConfigState = {
    values: { 'github.watch.repos': { value: 'o/r', version: 1, setAt: 0, setBy: { workspaceId: null, tabId: null, admin: true } } }, versions: {}, history: [],
  };
  return parseFleetCostConfig(state);
})();

const instances = (n: number) => JSON.stringify({ Reservations: [{ Instances: Array.from({ length: n }, (_, i) => ({
  InstanceId: `i-${i}`, InstanceType: 'm7i.8xlarge', State: { Name: 'running' }, LaunchTime: iso(NOW - 60 * MIN),
  Tags: [{ Key: 'tier', Value: 'elastic' }, { Key: 'role', Value: 'dense' }],
})) }] });

const okAws = (boxes: number): TAwsRunner => async (args) => (args[0] === 'ec2' ? { ok: true, stdout: instances(boxes) } : { ok: false, stderr: CE_DENIED });

/** A repo with no runs: every list answers empty. */
const quietGh = async (): Promise<TGhResult> => ({ ok: true, stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }) });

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
    ...overrides,
  };
};

describe('FleetCostService', () => {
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

  it('asks Cost Explorer at most once a day', async () => {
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
    const service = new FleetCostService(deps({ gh: async () => ({ ok: false, code: 'http-404', message: 'HTTP 404' }) }));
    await service.refresh();
    expect((await service.view()).github).toEqual({ state: 'refused', reason: 'o/r: not readable by the agent account (HTTP 404)', readAt: NOW });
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

  it('keeps the idle clock unknown when no repo reads', async () => {
    const service = new FleetCostService(deps({ gh: async () => ({ ok: false, code: 'timeout', message: 'killed' }) }));
    await service.refresh();
    expect((await service.view()).idleSince).toBeNull();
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
});
