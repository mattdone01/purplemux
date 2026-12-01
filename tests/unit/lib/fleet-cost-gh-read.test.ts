import { describe, expect, it } from 'vitest';
import {
  FIRST_READ_PAGES, GhActionsReader, JOB_READS_PER_CYCLE, LIST_PAGES_PER_CYCLE, REFUSED_RETRY_MS, parseGhCache, parseJobs, parseRun, parseRuns,
} from '@/lib/fleet-cost/gh-read';
import type { IGhRate, TGhResult } from '@/lib/gh-api';

const NOW = Date.parse('2026-12-01T23:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

interface IFakeJob { labels: string[]; status: string; started: number | null; completed: number | null }
interface IFakeRun { id: number; created: number; updated: number; status: string; attempt: number; jobs: IFakeJob[] }

/** A fake `gh api` over runs per repo, honouring `created`, `status`, `page`, a run read and a jobs read. */
const fakeGh = (
  repos: Record<string, IFakeRun[]>,
  options: { refuse?: Record<string, TGhResult>; rate?: IGhRate; private?: boolean; gone?: Set<number> } = {},
) => {
  const calls: string[] = [];
  const gh = async (args: string[]): Promise<TGhResult> => {
    const path = args[3];
    calls.push(path);
    const params = Object.fromEntries(args.slice(4).filter((_, i) => i % 2 === 1).map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
    const repo = path.split('/').slice(1, 3).join('/');
    if (options.refuse?.[repo]) return options.refuse[repo];
    // A deleted run: GitHub answers 404 to the run and to its jobs.
    const runId = /actions\/runs\/(\d+)/.exec(path);
    if (runId && options.gone?.has(Number(runId[1]))) return { ok: false, code: 'http-404', message: 'HTTP 404: Not Found' };
    const rate = options.rate ? { rate: options.rate } : {};
    const runs = repos[repo] ?? [];
    const runBody = (run: IFakeRun) => ({
      id: run.id, created_at: iso(run.created), updated_at: iso(run.updated), status: run.status, run_attempt: run.attempt,
      repository: { private: options.private ?? true },
    });
    const jobs = /actions\/runs\/(\d+)\/jobs$/.exec(path);
    if (jobs) {
      const run = runs.find((r) => r.id === Number(jobs[1]))!;
      return { ok: true, ...rate, stdout: JSON.stringify({ total_count: run.jobs.length, jobs: run.jobs.map((job) => ({
        labels: job.labels, status: job.status, created_at: iso(run.created),
        started_at: job.started === null ? null : iso(job.started), completed_at: job.completed === null ? null : iso(job.completed),
      })) }) };
    }
    const one = /actions\/runs\/(\d+)$/.exec(path);
    if (one) return { ok: true, ...rate, stdout: JSON.stringify(runBody(runs.find((r) => r.id === Number(one[1]))!)) };
    let list = runs;
    if (params.status) list = list.filter((run) => run.status === params.status);
    if (params.created?.startsWith('>=')) list = list.filter((run) => run.created >= Date.parse(params.created.slice(2)));
    const page = Number(params.page ?? 1);
    const per = Number(params.per_page ?? 30);
    const sorted = [...list].sort((a, b) => b.created - a.created).slice((page - 1) * per, page * per);
    return { ok: true, ...rate, stdout: JSON.stringify({ total_count: list.length, workflow_runs: sorted.map(runBody) }) };
  };
  return { gh, calls };
};

const done = (id: number, created: number, label = 'ubuntu-24.04', minutes = 3): IFakeRun => ({
  id, created, updated: created + (minutes + 1) * MIN, status: 'completed', attempt: 1,
  jobs: [{ labels: [label], status: 'completed', started: created + MIN, completed: created + MIN + minutes * MIN }],
});

const minutesOf = (reader: GhActionsReader, repos: string[], label: string): number => reader.view(repos).jobs
  .filter((job) => job.labels[0] === label && job.startedAt !== null && job.completedAt !== null)
  .reduce((sum, job) => sum + Math.ceil((job.completedAt! - job.startedAt!) / MIN), 0);

describe('GitHub runs and jobs parsing', () => {
  it('reads runs, one run and jobs; drops a run with no id or time', () => {
    expect(parseRuns(JSON.stringify({ workflow_runs: [{ id: 1, created_at: iso(NOW), updated_at: iso(NOW), status: 'queued', run_attempt: 2, repository: { private: false } }, { id: 'x' }] })))
      .toEqual([{ id: 1, createdAt: NOW, updatedAt: NOW, status: 'queued', attempt: 2, private: false }]);
    expect(parseRun(JSON.stringify({ id: 3, created_at: iso(NOW), status: 'pending' }))).toMatchObject({ id: 3, status: 'pending', attempt: 1, private: null });
    expect(parseJobs(JSON.stringify({ total_count: 1, jobs: [{ labels: ['a'], status: 'completed', started_at: iso(NOW), completed_at: null }] }), 7).jobs[0])
      .toMatchObject({ runId: 7, labels: ['a'], startedAt: NOW, completedAt: null });
    expect(() => parseRuns('{}')).toThrow('workflow_runs');
    expect(() => parseRun('{}')).toThrow('created_at');
  });
});

describe('GhActionsReader', () => {
  const R = ['o/r'];

  it('reads the last 24 h on its first read and covers since then', async () => {
    const { gh } = fakeGh({ 'o/r': [done(1, NOW - 2 * HOUR), done(2, NOW - 30 * MIN, 'ubuntu-latest-8-core', 5), done(3, NOW - 30 * HOUR)] });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(R);
    const view = reader.view(R);
    expect(view.repos).toEqual([{ repo: 'o/r', state: 'read', reason: null, readAt: NOW, runs7d: 2, runsWithJobs7d: 2, coverSince: NOW - 24 * HOUR, publicRepo: false }]);
    expect(view.coverSince).toBe(NOW - 24 * HOUR);
    expect(view.unreadRuns).toBe(0);
  });

  it('P1: a pending run is never marked completed from its absence; it is read until it truly completes, and its minutes count', async () => {
    const run: IFakeRun = { id: 9, created: NOW - 60 * MIN, updated: NOW - 60 * MIN, status: 'pending', attempt: 1, jobs: [] };
    const { gh } = fakeGh({ 'o/r': [run] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    expect(reader.stateOf('o/r')!.runs.get(9)!.status).toBe('pending');
    now += 20 * MIN;
    await reader.refresh(R);
    expect(reader.stateOf('o/r')!.runs.get(9)!.status).toBe('pending');
    // It leaves the concurrency queue, runs 20 min on the 8-core runner, and completes.
    Object.assign(run, { status: 'completed', updated: now + 21 * MIN, jobs: [{ labels: ['ubuntu-latest-8-core'], status: 'completed', started: now, completed: now + 20 * MIN }] });
    now += 25 * MIN;
    await reader.refresh(R);
    expect(reader.stateOf('o/r')!.runs.get(9)!.status).toBe('completed');
    expect(minutesOf(reader, R, 'ubuntu-latest-8-core')).toBe(20);
    expect(reader.view(R).jobs.filter((job) => job.status === 'queued')).toEqual([]);
  });

  it('P3: a re-run of a completed run is read again, with every attempt', async () => {
    const run = done(5, NOW - 3 * HOUR);
    const { gh } = fakeGh({ 'o/r': [run] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    Object.assign(run, { status: 'in_progress', attempt: 2, updated: now + MIN });
    run.jobs.push({ labels: ['ubuntu-24.04'], status: 'in_progress', started: now + MIN, completed: null });
    now += 2 * MIN;
    await reader.refresh(R);
    const jobs = reader.view(R).jobs;
    expect(jobs.filter((job) => job.status === 'in_progress')).toHaveLength(1);
    expect(jobs.filter((job) => job.status === 'completed')).toHaveLength(1);
  });

  it('reads a completed run once while it does not change', async () => {
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - HOUR)] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    const before = calls.filter((path) => path.endsWith('/jobs')).length;
    now += 2 * MIN;
    await reader.refresh(R);
    expect(calls.filter((path) => path.endsWith('/jobs')).length).toBe(before);
  });

  it('reads at most JOB_READS_PER_CYCLE jobs per cycle, says how many runs are unread, and reads the rest next cycle', async () => {
    const runs = Array.from({ length: JOB_READS_PER_CYCLE + 5 }, (_, i) => done(i + 1, NOW - (i + 1) * MIN));
    const { gh } = fakeGh({ 'o/r': runs });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    expect(reader.view(R)).toMatchObject({ unreadRuns: 5 });
    now += 2 * MIN;
    await reader.refresh(R);
    expect(reader.view(R)).toMatchObject({ unreadRuns: 0 });
  });

  it('P2: a restart keeps unread and active runs, so nothing listed is lost', async () => {
    const runs = Array.from({ length: JOB_READS_PER_CYCLE + 20 }, (_, i) => done(i + 1, NOW - (i + 1) * 10 * MIN));
    runs.push({ id: 999, created: NOW - 5 * MIN, updated: NOW - 4 * MIN, status: 'in_progress', attempt: 1, jobs: [{ labels: ['v2-ci-ec2'], status: 'in_progress', started: NOW - 4 * MIN, completed: null }] });
    const { gh } = fakeGh({ 'o/r': runs });
    let now = NOW;
    const first = new GhActionsReader({ gh, now: () => now });
    await first.refresh(R);
    const tracked = first.view(R).repos[0].runs7d;
    expect(first.view(R).unreadRuns).toBeGreaterThan(0);
    // The server restarts; the active run completes while it is down.
    runs[runs.length - 1] = { ...runs[runs.length - 1], status: 'completed', updated: now + 10 * MIN, jobs: [{ labels: ['v2-ci-ec2'], status: 'completed', started: NOW - 4 * MIN, completed: NOW + 6 * MIN }] };
    now += 30 * MIN;
    const second = new GhActionsReader({ gh, now: () => now });
    second.restore('o/r', parseGhCache(first.serialize()).get('o/r')!);
    await second.refresh(R);
    await second.refresh(R);
    const view = second.view(R);
    expect(view.repos[0].runs7d).toBe(tracked);
    expect(view.unreadRuns).toBe(0);
    expect(minutesOf(second, R, 'v2-ci-ec2')).toBe(10);
  });

  it('a first listing cut short covers only from the oldest run it reached, never claiming more', async () => {
    const runs = Array.from({ length: FIRST_READ_PAGES * 100 + 200 }, (_, i) => done(i + 1, NOW - (i + 1) * MIN));
    const { gh } = fakeGh({ 'o/r': runs });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(R);
    expect(reader.view(R).coverSince).toBe(NOW - FIRST_READ_PAGES * 100 * MIN);
  });

  it('a later listing cut short (a long stop) restarts coverage after the gap and drops the runs before it', async () => {
    const runs = [done(1, NOW - 20 * HOUR)];
    const { gh } = fakeGh({ 'o/r': runs });
    let now = NOW - 19 * HOUR;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    // The server is down for 19 h; 700 runs start meanwhile, more than one cycle lists.
    for (let i = 0; i < 700; i += 1) runs.push(done(100 + i, NOW - (i + 1) * MIN));
    now = NOW;
    await reader.refresh(R);
    expect(reader.view(R).coverSince).toBe(NOW - LIST_PAGES_PER_CYCLE * 100 * MIN);
    expect(reader.stateOf('o/r')!.runs.has(1)).toBe(false);
  });

  it('reads lists only once the shared REST budget is low', async () => {
    const low: IGhRate = { resource: 'core', limit: 5000, remaining: 100, used: 4900, resetAt: NOW + HOUR, resetEpochS: 0 };
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - HOUR)] }, { rate: low });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(R);
    expect(calls.some((path) => path.endsWith('/jobs'))).toBe(false);
    expect(reader.view(R)).toMatchObject({ unreadRuns: 1 });
  });

  it('holds every read until a rate limit lifts, and marks the repos failed meanwhile', async () => {
    let limited = true;
    const inner = fakeGh({ 'o/r': [done(1, NOW - HOUR)] });
    const calls: string[] = [];
    const gh = async (args: string[]): Promise<TGhResult> => {
      calls.push(args[3]);
      return limited ? { ok: false, code: 'rate-limited', message: 'limit', retryAt: NOW + 10 * MIN } : inner.gh(args);
    };
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(['o/r', 'o/s']);
    expect(calls).toHaveLength(1);
    expect(reader.view(['o/r', 'o/s']).repos.map((repo) => [repo.state, repo.reason])).toEqual([
      ['failed', 'rate limited until 2026-12-01T23:10:00Z'], ['failed', 'rate limited until 2026-12-01T23:10:00Z'],
    ]);
    now += 2 * MIN;
    await reader.refresh(['o/r', 'o/s']);
    expect(calls).toHaveLength(1);
    limited = false;
    now = NOW + 11 * MIN;
    await reader.refresh(['o/r']);
    expect(reader.view(['o/r']).repos[0].state).toBe('read');
  });

  it('shows a 404 repo as a refusal row, kept out of the jobs, and asks it again only after 30 minutes', async () => {
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - HOUR)] }, { refuse: { 'o/private': { ok: false, code: 'http-404', message: 'HTTP 404: Not Found' } } });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    const repos = ['o/r', 'o/private'];
    await reader.refresh(repos);
    expect(reader.view(repos).repos[1]).toMatchObject({ state: 'refused', reason: 'not readable by the agent account (HTTP 404)' });
    expect(reader.view(repos).jobs).toHaveLength(1);
    const asked = () => calls.filter((path) => path.includes('o/private')).length;
    expect(asked()).toBe(1);
    now += 2 * MIN;
    await reader.refresh(repos);
    expect(asked()).toBe(1);
    now += REFUSED_RETRY_MS;
    await reader.refresh(repos);
    expect(asked()).toBe(2);
  });

  it('marks the jobs of a public repo as such', async () => {
    const { gh } = fakeGh({ 'o/r': [done(1, NOW - HOUR)] }, { private: false });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(R);
    expect(reader.view(R).repos[0].publicRepo).toBe(true);
    expect(reader.view(R).jobs[0].publicRepo).toBe(true);
  });

  it('shows a timeout as a failure and a repo not read yet as such', async () => {
    const { gh } = fakeGh({}, { refuse: { 'o/b': { ok: false, code: 'timeout', message: 'killed' } } });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    expect(reader.view(['o/b']).repos[0]).toMatchObject({ state: 'failed', reason: 'not read yet' });
    await reader.refresh(['o/b']);
    expect(reader.view(['o/b']).repos[0]).toMatchObject({ state: 'failed', reason: 'gh did not answer in time' });
  });

  it('r2 N1: runs that wait for days do not starve a finished pool run of its direct read', async () => {
    // Ten runs wait for an environment approval: they are in neither list, so each takes a direct read every cycle.
    const waiting = Array.from({ length: 10 }, (_, i): IFakeRun => ({
      id: 100 + i, created: NOW - 5 * HOUR + i * MIN, updated: NOW - 5 * HOUR + i * MIN, status: 'waiting', attempt: 1, jobs: [],
    }));
    const runs: IFakeRun[] = [...waiting];
    const { gh } = fakeGh({ 'o/r': runs });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    // A pool run starts after them, so it is tracked after them.
    const pool: IFakeRun = {
      id: 500, created: NOW + MIN, updated: NOW + MIN, status: 'in_progress', attempt: 1,
      jobs: [{ labels: ['v2-ci-ec2'], status: 'in_progress', started: NOW + MIN, completed: null }],
    };
    runs.push(pool);
    let next = 1_000;
    const cycle = async () => {
      now += 2 * MIN;
      runs.push(done(next, now - MIN)); // newer runs move the relist window past the pool run
      next += 1;
      await reader.refresh(R);
    };
    while (now < NOW + 20 * MIN) await cycle();
    expect(reader.stateOf('o/r')!.runs.get(500)!.status).toBe('in_progress');
    // It completes after it left the relist window: only a direct read can see that.
    Object.assign(pool, {
      status: 'completed', updated: NOW + 20 * MIN,
      jobs: [{ labels: ['v2-ci-ec2'], status: 'completed', started: NOW + MIN, completed: NOW + 19 * MIN }],
    });
    for (let i = 0; i < 3; i += 1) await cycle();
    expect(reader.stateOf('o/r')!.runs.get(500)!.status).toBe('completed');
    expect(minutesOf(reader, R, 'v2-ci-ec2')).toBe(18);
    expect(reader.view(R).jobs.filter((job) => job.labels.includes('v2-ci-ec2') && job.status !== 'completed')).toEqual([]);
  });

  it('r2 N1: a run whose jobs are out of date counts as unread, so the totals say "at least"', async () => {
    const run = done(5, NOW - 3 * HOUR);
    const inner = fakeGh({ 'o/r': [run] });
    const low: IGhRate = { resource: 'core', limit: 5000, remaining: 100, used: 4900, resetAt: NOW + HOUR, resetEpochS: 0 };
    let lowBudget = false;
    const gh = async (args: string[]): Promise<TGhResult> => {
      const result = await inner.gh(args);
      return lowBudget ? { ...result, rate: low } : result;
    };
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    expect(reader.view(R).unreadRuns).toBe(0);
    // A re-run starts while the budget is low: the lists see it, its jobs are not read.
    Object.assign(run, { status: 'in_progress', attempt: 2, updated: now + MIN });
    lowBudget = true;
    now += 2 * MIN;
    await reader.refresh(R);
    expect(reader.view(R)).toMatchObject({ unreadRuns: 1 });
    expect(reader.view(R).repos[0].runsWithJobs7d).toBe(0);
  });

  it('r3 N1x: waiting runs in the first repo do not starve a finished run in a later repo', async () => {
    const waiting = Array.from({ length: 10 }, (_, i): IFakeRun => ({
      id: 100 + i, created: NOW - 5 * HOUR + i * MIN, updated: NOW - 5 * HOUR + i * MIN, status: 'waiting', attempt: 1, jobs: [],
    }));
    const pool: IFakeRun = {
      id: 500, created: NOW - 3 * HOUR, updated: NOW - 3 * HOUR, status: 'in_progress', attempt: 1,
      jobs: [{ labels: ['v2-ci-ec2'], status: 'in_progress', started: NOW - 3 * HOUR, completed: null }],
    };
    const b: IFakeRun[] = [pool];
    const { gh } = fakeGh({ 'o/a': waiting, 'o/b': b });
    const repos = ['o/a', 'o/b'];
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    let next = 1_000;
    const cycle = async () => {
      b.push(done(next, now - MIN)); // newer runs in o/b move its relist window past the pool run
      next += 1;
      await reader.refresh(repos);
      now += 2 * MIN;
    };
    await cycle();
    await cycle();
    // The pool run completes after it left o/b's relist window: only a direct read can see that.
    Object.assign(pool, {
      status: 'completed', updated: now,
      jobs: [{ labels: ['v2-ci-ec2'], status: 'completed', started: NOW - 3 * HOUR, completed: NOW - 3 * HOUR + 30 * MIN }],
    });
    for (let i = 0; i < 3; i += 1) await cycle();
    expect(reader.stateOf('o/b')!.runs.get(500)!.status).toBe('completed');
    expect(minutesOf(reader, repos, 'v2-ci-ec2')).toBe(30);
    expect(reader.view(repos).repos.map((repo) => repo.state)).toEqual(['read', 'read']);
  });

  it('r2 N2: a deleted run (404 on the run) is dropped and the repo still reads', async () => {
    const pending: IFakeRun = { id: 9, created: NOW - HOUR, updated: NOW - HOUR, status: 'pending', attempt: 1, jobs: [] };
    const runs = [pending, done(1, NOW - 2 * HOUR)];
    const gone = new Set<number>();
    const { gh } = fakeGh({ 'o/r': runs }, { gone });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    expect(reader.stateOf('o/r')!.runs.has(9)).toBe(true);
    // A person deletes the pending run.
    runs.splice(0, 1);
    gone.add(9);
    now += 2 * MIN;
    await reader.refresh(R);
    expect(reader.view(R).repos[0]).toMatchObject({ state: 'read', reason: null });
    expect(reader.stateOf('o/r')!.runs.has(9)).toBe(false);
    expect(minutesOf(reader, R, 'ubuntu-24.04')).toBe(3);
  });

  it('r2 N2: a 404 on one run\'s jobs drops that run, not the repo', async () => {
    const { gh } = fakeGh({ 'o/r': [done(1, NOW - 2 * HOUR), done(2, NOW - HOUR)] }, { gone: new Set([2]) });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(R);
    expect(reader.view(R).repos[0]).toMatchObject({ state: 'read', reason: null, runs7d: 1, runsWithJobs7d: 1 });
    expect(reader.view(R).unreadRuns).toBe(0);
  });

  it('r2 N3: one state per repo whatever the letter case', async () => {
    const { gh, calls } = fakeGh({ 'NomuPay/x': [done(1, NOW - HOUR)] });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(['NomuPay/x']);
    expect(reader.view(['nomupay/x']).repos[0]).toMatchObject({ repo: 'nomupay/x', state: 'read', runs7d: 1 });
    expect(reader.stateOf('nomupay/X')).toBe(reader.stateOf('NomuPay/x'));
    // A later refresh with another spelling keeps the state, and reads no job twice.
    const jobReads = calls.filter((path) => path.endsWith('/jobs')).length;
    await reader.refresh(['NomuPay/x', 'nomupay/x']);
    expect(reader.view(['NomuPay/x'])).toMatchObject({ unreadRuns: 0 });
    expect(reader.view(['NomuPay/x']).repos[0].runs7d).toBe(1);
    expect(calls.filter((path) => path.endsWith('/jobs')).length).toBe(jobReads);
  });

  it('drops a malformed cache body whole', () => {
    expect(parseGhCache('nope').size).toBe(0);
    expect(parseGhCache(JSON.stringify({ 'o/r': { coverSince: 1, runs: [[1, 'x']] } })).size).toBe(0);
    expect(parseGhCache(JSON.stringify({ 'o/r': { runs: [] } })).size).toBe(0);
  });
});
