import { describe, expect, it } from 'vitest';
import { activityOf, agentHostRows, type IAgentTabFact } from '@/lib/fleet-cost/agent-hosts';
import type { TPoolHostRead } from '@/types/pool';

const tab = (overrides: Partial<IAgentTabFact> = {}): IAgentTabFact => ({
  host: null, providerId: 'claude', model: 'claude-opus-5-5', effort: 'high', cliState: 'busy', ...overrides,
});

const known = (host: string, local: boolean): TPoolHostRead => ({
  host, local, state: 'known', readAt: 1_000, via: null,
  metrics: { threads: 32, load1: 4.5, load5: 4, memTotalBytes: 64 * 1024 ** 3, memAvailableBytes: 40 * 1024 ** 3, disks: [], gpus: null, sccacheSweep: null },
});

describe('agent tabs by machine', () => {
  it('reads busy, idle and unknown from the served state', () => {
    expect(activityOf('busy')).toBe('busy');
    expect(activityOf('needs-input')).toBe('busy');
    expect(activityOf('idle')).toBe('idle');
    expect(activityOf('ready-for-review')).toBe('idle');
    expect(activityOf(null)).toBe('unknown');
    expect(activityOf('a-new-state')).toBe('unknown');
  });

  it('puts a tab with no host on this server and a remote tab on its host, grouped by agent, model and effort', () => {
    const rows = agentHostRows([
      tab(), tab({ cliState: 'idle' }), tab({ effort: 'xhigh' }),
      tab({ host: 'ai-server', providerId: 'codex', model: null, effort: null, cliState: null }),
    ], [known('mdserver1', true), known('ai-server', false)], 'mdserver1');
    expect(rows.map((row) => [row.host, row.local, row.tabs, row.busy, row.idle, row.unknown])).toEqual([
      ['mdserver1', true, 3, 2, 1, 0],
      ['ai-server', false, 1, 0, 0, 1],
    ]);
    expect(rows[0].groups).toEqual([
      { providerId: 'claude', model: 'claude-opus-5-5', effort: 'high', busy: 1, idle: 1, unknown: 0 },
      { providerId: 'claude', model: 'claude-opus-5-5', effort: 'xhigh', busy: 1, idle: 0, unknown: 0 },
    ]);
    expect(rows[0].metrics).toEqual({ state: 'measured', threads: 32, load1: 4.5, memTotalBytes: 64 * 1024 ** 3, memAvailableBytes: 40 * 1024 ** 3, readAt: 1_000 });
  });

  it('says "not measured" with the reason for a host the pool could not read, never 0', () => {
    const rows = agentHostRows([tab({ host: 'ai-server' })], [
      known('mdserver1', true),
      { host: 'ai-server', local: false, state: 'unknown', readAt: null, via: null, reason: 'read failed (ssh timeout)', retryAt: 0 },
    ], 'mdserver1');
    expect(rows[1].metrics).toEqual({ state: 'not-measured', reason: 'read failed (ssh timeout)' });
  });

  it('says "not measured" for a tab host the pool does not read at all', () => {
    const rows = agentHostRows([tab({ host: 'laptop' })], [known('mdserver1', true)], 'mdserver1');
    expect(rows.find((row) => row.host === 'laptop')!.metrics).toEqual({ state: 'not-measured', reason: 'not a pool host: no read of its CPU or memory' });
  });

  it('lists a pool host with no tab, at 0 tabs', () => {
    const rows = agentHostRows([], [known('mdserver1', true), known('ai-server', false)], 'mdserver1');
    expect(rows.map((row) => [row.host, row.tabs])).toEqual([['mdserver1', 0], ['ai-server', 0]]);
  });
});
