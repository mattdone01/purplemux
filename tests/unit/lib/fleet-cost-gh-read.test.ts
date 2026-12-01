import { describe, expect, it } from 'vitest';
import { parseFleetCostConfig } from '@/lib/fleet-cost/config';
import { GhActionsReader, JOB_READS_PER_CYCLE, parseGhCache, parseJobs, parseRuns } from '@/lib/fleet-cost/gh-read';
import type { IGhRate, TGhResult } from '@/lib/gh-api';
import type { IFleetConfigState } from '@/types/fleet-config';

const NOW = Date.parse('2026-12-01T23:00:00Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const configFor = (repos: string): ReturnType<typeof parseFleetCostConfig> => {
  const state: IFleetConfigState = {
    values: { 'github.watch.repos': { value: repos, version: 1, setAt: 0, setBy: { workspaceId: null, tabId: null, admin: true } } }, versions: {}, history: [],
  };
  return parseFleetCostConfig(state);
};

interface IFakeRun { id: number; created: number; status: string; jobs: Array<{ labels: string[]; status: string; started: number | null; completed: number | null }> }

/** A fake `gh api` over a set of runs per repo; a repo in `refuse` answers that code. */
const fakeGh = (repos: Record<string, IFakeRun[]>, refuse: Record<string, TGhResult> = {}, rate?: IGhRate) => {
  const calls: string[][] = [];
  const gh = async (args: string[]): Promise<TGhResult> => {
    calls.push(args);
    const path = args[3];
    const params = Object.fromEntries(args.slice(4).filter((_, i) => i % 2 === 1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
    const repo = path.split('/').slice(1, 3).join('/');
    if (refuse[repo]) return refuse[repo];
    const runs = repos[repo] ?? [];
    const jobsMatch = /actions\/runs\/(\d+)\/jobs$/.exec(path);
    if (jobsMatch) {
      const run = runs.find((r) => r.id === Number(jobsMatch[1]))!;
      return { ok: true, ...(rate ? { rate } : {}), stdout: JSON.stringify({ total_count: run.jobs.length, jobs: run.jobs.map((job) => ({
        labels: job.labels, status: job.status, created_at: iso(run.created),
        started_at: job.started === null ? null : iso(job.started), completed_at: job.completed === null ? null : iso(job.completed),
      })) }) };
    }
    let list = runs;
    if (params.status) list = list.filter((run) => run.status === params.status);
    if (params.created?.startsWith('>=')) list = list.filter((run) => run.created >= Date.parse(params.created.slice(2)));
    else if (params.created?.includes('..')) {
      const [from, to] = params.created.split('..').map((part: string) => Date.parse(part));
      list = list.filter((run) => run.created >= from && run.created <= to);
    }
    const sorted = [...list].sort((a, b) => b.created - a.created).slice(0, Number(params.per_page ?? 30));
    return { ok: true, ...(rate ? { rate } : {}), stdout: JSON.stringify({ total_count: list.length, workflow_runs: sorted.map((run) => ({ id: run.id, created_at: iso(run.created), status: run.status })) }) };
  };
  return { gh, calls };
};

const done = (id: number, created: number, label = 'ubuntu-24.04', minutes = 3): IFakeRun => ({
  id, created, status: 'completed', jobs: [{ labels: [label], status: 'completed', started: created + MIN, completed: created + MIN + minutes * MIN }],
});

describe('GitHub runs and jobs parsing', () => {
  it('reads runs and jobs, dropping a run with no id or time', () => {
    expect(parseRuns(JSON.stringify({ workflow_runs: [{ id: 1, created_at: iso(NOW), status: 'queued' }, { id: 'x' }] })))
      .toEqual([{ id: 1, createdAt: NOW, status: 'queued' }]);
    expect(parseJobs(JSON.stringify({ total_count: 1, jobs: [{ labels: ['a'], status: 'completed', started_at: iso(NOW), completed_at: null }] }), 7))
      .toEqual({ total: 1, jobs: [{ runId: 7, labels: ['a'], status: 'completed', createdAt: null, startedAt: NOW, completedAt: null }] });
    expect(() => parseRuns('{}')).toThrow('workflow_runs');
  });
});

describe('GhActionsReader', () => {
  it('lists runs, reads their jobs and reports coverage', async () => {
    const { gh } = fakeGh({ 'o/r': [done(1, NOW - 60 * MIN), done(2, NOW - 30 * MIN, 'ubuntu-latest-8-core', 5)] });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/r');
    await reader.refresh(config);
    const { repos, jobs } = reader.view(config);
    expect(repos).toEqual([{ repo: 'o/r', state: 'read', reason: null, readAt: NOW, runs7d: 2, runsWithJobs7d: 2, listedSince: NOW - 60 * MIN, listComplete: true }]);
    expect(jobs.map((job) => job.labels[0]).sort()).toEqual(['ubuntu-24.04', 'ubuntu-latest-8-core']);
  });

  it('reads a completed run once and does not read it again', async () => {
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - 60 * MIN)] });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/r');
    await reader.refresh(config);
    const before = calls.filter((args) => args[3].endsWith('/jobs')).length;
    await reader.refresh(config);
    expect(calls.filter((args) => args[3].endsWith('/jobs')).length).toBe(before);
  });

  it('re-reads an active run each cycle and once more when it ends', async () => {
    const run: IFakeRun = { id: 9, created: NOW - 5 * MIN, status: 'in_progress', jobs: [{ labels: ['v2-ci-ec2'], status: 'in_progress', started: NOW - 4 * MIN, completed: null }] };
    const { gh } = fakeGh({ 'o/r': [run] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    const config = configFor('o/r');
    await reader.refresh(config);
    expect(reader.view(config).jobs).toMatchObject([{ status: 'in_progress', completedAt: null }]);
    run.status = 'completed';
    run.jobs[0] = { ...run.jobs[0], status: 'completed', completed: NOW };
    now = NOW + 2 * MIN;
    await reader.refresh(config);
    expect(reader.view(config).jobs).toMatchObject([{ status: 'completed', completedAt: NOW }]);
  });

  it('reads at most JOB_READS_PER_CYCLE completed runs per cycle, newest first', async () => {
    const runs = Array.from({ length: JOB_READS_PER_CYCLE + 5 }, (_, i) => done(i + 1, NOW - (i + 1) * MIN));
    const { gh } = fakeGh({ 'o/r': runs });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/r');
    await reader.refresh(config);
    expect(reader.view(config).repos[0]).toMatchObject({ runs7d: JOB_READS_PER_CYCLE + 5, runsWithJobs7d: JOB_READS_PER_CYCLE });
    expect(reader.stateOf('o/r')!.runs.get(1)!.jobs).not.toBeNull();
  });

  it('walks back one page per cycle until 7 days are listed', async () => {
    const runs = Array.from({ length: 250 }, (_, i) => done(i + 1, NOW - (i + 1) * 10 * MIN));
    const { gh } = fakeGh({ 'o/r': runs });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/r');
    await reader.refresh(config);
    // The back-fill's upper bound is the oldest run listed, so its page lists that run again: 100 + 99.
    expect(reader.view(config).repos[0]).toMatchObject({ runs7d: 199, listComplete: false });
    await reader.refresh(config);
    expect(reader.view(config).repos[0]).toMatchObject({ runs7d: 250, listComplete: true });
  });

  it('reads no back-fill once the shared REST budget is low', async () => {
    const low: IGhRate = { resource: 'core', limit: 5000, remaining: 100, used: 4900, resetAt: NOW + 60 * MIN, resetEpochS: 0 };
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - 60 * MIN)] }, {}, low);
    const reader = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/r');
    await reader.refresh(config);
    expect(calls.some((args) => args[3].endsWith('/jobs'))).toBe(false);
    expect(reader.view(config).repos[0]).toMatchObject({ runs7d: 1, runsWithJobs7d: 0 });
  });

  it('shows a 404 repo as a refusal row and keeps it out of the jobs', async () => {
    const { gh } = fakeGh({ 'o/r': [done(1, NOW - 60 * MIN)] }, { 'o/private': { ok: false, code: 'http-404', message: 'HTTP 404: Not Found' } });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/r,o/private');
    await reader.refresh(config);
    const { repos, jobs } = reader.view(config);
    expect(repos[1]).toMatchObject({ repo: 'o/private', state: 'refused', reason: 'not readable by the agent account (HTTP 404)' });
    expect(jobs).toHaveLength(1);
  });

  it('shows a rate limit or timeout as a failure with the reason', async () => {
    const { gh } = fakeGh({}, {
      'o/a': { ok: false, code: 'rate-limited', message: 'limit', retryAt: NOW + 5 * MIN },
      'o/b': { ok: false, code: 'timeout', message: 'killed' },
    });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/a,o/b');
    await reader.refresh(config);
    const [a, b] = reader.view(config).repos;
    expect(a).toMatchObject({ state: 'failed', reason: `rate limited until ${new Date(NOW + 5 * MIN).toISOString().replace(/\.\d{3}Z$/, 'Z')}` });
    expect(b).toMatchObject({ state: 'failed', reason: 'gh did not answer in time' });
  });

  it('shows a repo not read yet as such', () => {
    const reader = new GhActionsReader({ gh: async () => ({ ok: true, stdout: '{}' }), now: () => NOW });
    expect(reader.view(configFor('o/r')).repos[0]).toMatchObject({ state: 'failed', reason: 'not read yet' });
  });

  it('keeps completed runs across a restart through the cache body', async () => {
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - 60 * MIN)] });
    const first = new GhActionsReader({ gh, now: () => NOW });
    const config = configFor('o/r');
    await first.refresh(config);
    const restored = parseGhCache(JSON.stringify(first.serialize()));
    const second = new GhActionsReader({ gh, now: () => NOW });
    second.restore('o/r', restored.get('o/r')!);
    calls.length = 0;
    await second.refresh(config);
    expect(calls.some((args) => args[3].endsWith('/jobs'))).toBe(false);
    expect(second.view(config).repos[0]).toMatchObject({ runsWithJobs7d: 1 });
  });

  it('drops a malformed cache body whole', () => {
    expect(parseGhCache('nope').size).toBe(0);
    expect(parseGhCache(JSON.stringify({ 'o/r': { runs: 'x' } })).size).toBe(0);
  });
});
