import { describe, expect, it } from 'vitest';
import {
  FIRST_READ_PAGES, GhActionsReader, JOB_READS_PER_CYCLE, LIST_PAGES_PER_CYCLE, POOL_RUN_READS_PER_CYCLE, REFUSED_RETRY_MS, RUN_READS_PER_CYCLE,
  parseGhCache, parseJobs, parseRateLimit, parseRun, parseRuns,
} from '@/lib/fleet-cost/gh-read';
import {
  BACK_OFF_MS, CALL_CAP, POOL_READS_PER_CYCLE, RATE_FLOOR, ROTATED_SHARE, parseGhBudget, type IGhBudgetState,
} from '@/lib/fleet-cost/gh-budget';
import type { IGhRate, TGhResult } from '@/lib/gh-api';

const NOW = Date.parse('2026-12-01T23:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

interface IFakeJob { labels: string[]; status: string; started: number | null; completed: number | null }
interface IFakeRun { id: number; created: number; updated: number; status: string; attempt: number; jobs: IFakeJob[] }

/** A GET /rate_limit answer: the core budget, with a reset far ahead so one read holds for the whole test. */
const rateLimitBody = (remaining: number, reset = NOW + 365 * 24 * HOUR): string =>
  JSON.stringify({ resources: { core: { limit: 5_000, used: 5_000 - remaining, remaining, reset: Math.floor(reset / 1000) } } });

/** A fake `gh api` over runs per repo, honouring `created`, `status`, `page`, a run read and a jobs read. */
const fakeGh = (
  repos: Record<string, IFakeRun[]>,
  options: { refuse?: Record<string, TGhResult>; rate?: IGhRate; private?: boolean; gone?: Set<number> } = {},
) => {
  const calls: string[] = [];
  const rateReads: number[] = [];
  const gh = async (args: string[]): Promise<TGhResult> => {
    const path = args[3];
    // The rate read (GET /rate_limit) is counted apart: `calls` holds the reads of runs and jobs.
    if (path === 'rate_limit') {
      rateReads.push(rateReads.length + 1);
      return { ok: true, stdout: rateLimitBody(options.rate?.remaining ?? 5_000, options.rate?.resetAt) };
    }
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
  return { gh, calls, rateReads };
};

const done = (id: number, created: number, label = 'ubuntu-24.04', minutes = 3): IFakeRun => ({
  id, created, updated: created + (minutes + 1) * MIN, status: 'completed', attempt: 1,
  jobs: [{ labels: [label], status: 'completed', started: created + MIN, completed: created + MIN + minutes * MIN }],
});

/**
 * A saved budget with `count` calls at `at`: the reader has CALL_CAP - count calls left in that hour. Its core rate is
 * known (a reset far ahead), so no rate read comes first.
 */
const spent = (count: number, at: number, over: Partial<IGhBudgetState> = {}): IGhBudgetState => ({
  calls: Array.from({ length: count }, () => at), rotated: [], rate: { remaining: 5_000, resetAt: NOW + 365 * 24 * HOUR }, holdUntil: null, ...over,
});

const repoOf = (path: string): string => path.split('/').slice(1, 3).join('/');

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

  it('FC1 review r1, 2: reads the core budget from GET /rate_limit; any other shape is no rate', () => {
    const body = (core: unknown) => JSON.stringify({ resources: { core } });
    expect(parseRateLimit(body({ limit: 5_000, used: 1_200, remaining: 3_800, reset: 1_764_630_000 })))
      .toEqual({ resource: 'core', limit: 5_000, remaining: 3_800, used: 1_200, resetAt: 1_764_630_000_000, resetEpochS: 1_764_630_000 });
    expect(parseRateLimit(body({ limit: 5_000, remaining: 3_800, reset: 1 }))).toMatchObject({ used: 1_200 });
    for (const core of [undefined, null, { limit: 5_000, remaining: 3_800 }, { limit: 5_000, remaining: -1, reset: 1 }, { limit: 5_000, remaining: 1.5, reset: 1 }, { limit: '5000', remaining: 1, reset: 1 }]) {
      expect(parseRateLimit(body(core))).toBeNull();
    }
    expect(parseRateLimit('{}')).toBeNull();
    expect(parseRateLimit('null')).toBeNull();
  });
});

describe('GhActionsReader', () => {
  const R = ['o/r'];

  it('reads the last 24 h on its first read and covers since then', async () => {
    const { gh } = fakeGh({ 'o/r': [done(1, NOW - 2 * HOUR), done(2, NOW - 30 * MIN, 'ubuntu-latest-8-core', 5), done(3, NOW - 30 * HOUR)] });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(R);
    const view = reader.view(R);
    expect(view.repos).toEqual([{ repo: 'o/r', state: 'read', reason: null, readAt: NOW, skip: null, skipUntil: null, runs7d: 2, runsWithJobs7d: 2, activeRunsUnread: 0, coverSince: NOW - 24 * HOUR, publicRepo: false }]);
    expect(view).toMatchObject({ listedThrough: null, paused: null });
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
    const cached = parseGhCache(first.serialize()).get('o/r')!;
    expect(cached.listedAt).toBe(NOW);
    second.restore('o/r', cached);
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

  it('FC1 floor: under 3,500 calls left (the last answer) it makes no call at all, lists included; at 3,500 it reads', async () => {
    const left = (remaining: number): IGhRate => ({ resource: 'core', limit: 5000, remaining, used: 5000 - remaining, resetAt: NOW + 30 * MIN, resetEpochS: 0 });
    const runs = [done(1, NOW - HOUR)];
    const at = fakeGh({ 'o/r': runs }, { rate: left(RATE_FLOOR) });
    await new GhActionsReader({ gh: at.gh, now: () => NOW }).refresh(R);
    expect(at.calls).toHaveLength(4);

    const lowRate = left(RATE_FLOOR - 1);
    const low = fakeGh({ 'o/r': runs }, { rate: lowRate });
    let now = NOW;
    const reader = new GhActionsReader({ gh: low.gh, now: () => now });
    await reader.refresh(R);
    // Review r1, 2: the rate read (which GitHub does not count) says 3,499, so no list call runs at all.
    expect([low.rateReads.length, low.calls.length]).toEqual([1, 0]);
    now += 2 * MIN;
    await reader.refresh(R);
    expect([low.rateReads.length, low.calls.length]).toEqual([1, 0]);
    expect(reader.view(R).repos[0]).toMatchObject({ state: 'failed', skip: 'floor', reason: expect.stringContaining("under the reader's floor of 3500") });
    expect(reader.view(R).paused).toEqual({ reason: 'floor', until: NOW + 30 * MIN });
    // GitHub fills the budget at the reset: the rate read learns the new figure, which is low again here.
    now = NOW + 30 * MIN;
    lowRate.resetAt = NOW + 90 * MIN;
    await reader.refresh(R);
    expect([low.rateReads.length, low.calls.length]).toEqual([2, 0]);
    expect(reader.view(R).paused).toEqual({ reason: 'floor', until: NOW + 90 * MIN });
  });

  it('FC1 back-off: after a rate-limited answer no call for 60 min, or to the retry time when later; each repo says why', async () => {
    let limited = true;
    let retryAt: number | undefined = NOW + 10 * MIN;
    const inner = fakeGh({ 'o/r': [done(1, NOW - HOUR)] });
    const calls: string[] = [];
    const gh = async (args: string[]): Promise<TGhResult> => {
      calls.push(args[3]);
      return limited ? { ok: false, code: 'rate-limited', message: 'limit', retryAt } : inner.gh(args);
    };
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(['o/r', 'o/s']);
    expect(calls).toHaveLength(1);
    const why = 'rate limited: no GitHub call until 2026-12-02T00:00:00Z';
    expect(reader.view(['o/r', 'o/s']).repos.map((repo) => [repo.state, repo.skip, repo.reason])).toEqual([
      ['failed', 'back-off', why], ['failed', 'back-off', why],
    ]);
    expect(reader.view(['o/r']).paused).toEqual({ reason: 'back-off', until: NOW + HOUR });
    limited = false;
    now = NOW + HOUR - 1;
    await reader.refresh(['o/r']);
    expect(calls).toHaveLength(1);
    now = NOW + HOUR;
    await reader.refresh(['o/r']);
    expect(reader.view(['o/r']).repos[0]).toMatchObject({ state: 'read', skip: null, reason: null });
    expect(reader.view(['o/r']).paused).toBeNull();

    // A retry time past the 60 minutes holds to it; an answer with no retry time still holds 60 minutes.
    limited = true;
    retryAt = now + 65 * MIN;
    const later = now;
    await reader.refresh(['o/r']);
    const made = calls.length;
    now = later + 65 * MIN - 1;
    await reader.refresh(['o/r']);
    expect(calls).toHaveLength(made);
    retryAt = undefined;
    now = later + 65 * MIN;
    await reader.refresh(['o/r']);
    expect(calls).toHaveLength(made + 1);
    now += HOUR - 1;
    await reader.refresh(['o/r']);
    expect(calls).toHaveLength(made + 1);
  });

  it('FC1 cap: the 301st call in an hour is not made, a failed call counts too, and the window rolls', async () => {
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - HOUR)] }, { refuse: { 'o/t': { ok: false, code: 'timeout', message: 'killed' } } });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    reader.restoreBudget(spent(CALL_CAP - 3, NOW - 30 * MIN));
    await reader.refresh(['o/t', 'o/r']);
    // o/t: one failed call. o/r: the new runs and the runs in progress; its third list would be the 301st call.
    expect(calls).toEqual(['repos/o/t/actions/runs', 'repos/o/r/actions/runs', 'repos/o/r/actions/runs']);
    expect(JSON.parse(reader.budgetBody()).calls).toHaveLength(CALL_CAP);
    expect(reader.view(['o/t', 'o/r'])).toMatchObject({ paused: { reason: 'cap', until: NOW + 30 * MIN } });
    expect(reader.view(['o/r']).repos[0]).toMatchObject({ state: 'failed', skip: 'cap' });
    now = NOW + 30 * MIN - 1;
    await reader.refresh(['o/r']);
    expect(calls).toHaveLength(3);
    now = NOW + 30 * MIN;
    await reader.refresh(['o/r']);
    expect(calls).toHaveLength(7);
    expect(reader.view(['o/r']).repos[0]).toMatchObject({ state: 'read', skip: null });
  });

  it('FC1: a cut cycle stops where it is, even when the limit ends before the cycle does', async () => {
    const inner = fakeGh({ 'o/r': [done(1, NOW - HOUR), done(2, NOW - 2 * HOUR)] });
    const calls: string[] = [];
    let now = NOW;
    const gh = async (args: string[]): Promise<TGhResult> => {
      calls.push(args[3]);
      return args[3].endsWith('/runs/1/jobs') ? { ok: false, code: 'rate-limited', message: 'limit' } : inner.gh(args);
    };
    // The back-off starts at the answer; then the clock passes its end before the next read of the same cycle.
    const saveBudget = async (body: string): Promise<void> => { if (JSON.parse(body).holdUntil !== null) now = NOW + 2 * HOUR; };
    const reader = new GhActionsReader({ gh, now: () => now, saveBudget });
    await reader.refresh(['o/r']);
    expect(calls).toEqual(['rate_limit', 'repos/o/r/actions/runs', 'repos/o/r/actions/runs', 'repos/o/r/actions/runs', 'repos/o/r/actions/runs/1/jobs']);
    expect(reader.view(['o/r']).paused).toEqual({ reason: 'back-off', until: NOW + BACK_OFF_MS });
  });

  it('FC1: the count and the back-off survive a restart, and each call is saved before it runs', async () => {
    const saved: string[] = [];
    const inner = fakeGh({ 'o/r': [done(1, NOW - HOUR)] });
    let made = 0;
    let savedFirst = true;
    let limited = false;
    const gh = async (args: string[]): Promise<TGhResult> => {
      made += 1;
      savedFirst &&= JSON.parse(saved[saved.length - 1]).calls.length === made;
      return limited ? { ok: false, code: 'rate-limited', message: 'limit' } : inner.gh(args);
    };
    const first = new GhActionsReader({ gh, now: () => NOW, saveBudget: async (body) => { saved.push(body); } });
    await first.refresh(R);
    // The rate read, then the three lists and one jobs read: each counted and saved before it runs.
    expect(made).toBe(5);
    expect(savedFirst).toBe(true);
    limited = true;
    await first.refresh(R);
    expect(made).toBe(6);

    // The server restarts 10 minutes later: the new reader holds, and serves what the old one read as a lower bound.
    const second = new GhActionsReader({ gh, now: () => NOW + 10 * MIN });
    second.restore('o/r', parseGhCache(first.serialize()).get('o/r')!);
    second.restoreBudget(parseGhBudget(saved[saved.length - 1], NOW + 10 * MIN)!);
    await second.refresh(R);
    expect(made).toBe(6);
    expect(second.view(R)).toMatchObject({ listedThrough: NOW, paused: { reason: 'back-off', until: NOW + HOUR }, jobs: [expect.anything()] });
    expect(second.view(R).repos[0]).toMatchObject({ state: 'read', skip: 'back-off', readAt: NOW });
  });

  it('FC1 fail-closed: a call whose count cannot be saved first is not made, and every repo says why', async () => {
    const { gh, calls } = fakeGh({ 'o/r': [done(1, NOW - HOUR)], 'o/s': [] });
    const reader = new GhActionsReader({ gh, now: () => NOW, saveBudget: async () => { throw new Error('disk full'); } });
    await reader.refresh(['o/r', 'o/s']);
    expect(calls).toEqual([]);
    const view = reader.view(['o/r', 'o/s']);
    expect(view.paused).toEqual({ reason: 'unsaved', until: NOW });
    expect(view.repos.map((repo) => [repo.state, repo.skip])).toEqual([['failed', 'unsaved'], ['failed', 'unsaved']]);
    expect(view.repos[0].reason).toBe('the reader could not save its count of GitHub calls, so it makes none until a save works');
  });

  it('FC1 fail-closed: a failed save after the answer keeps the answer', async () => {
    let made = 0;
    const inner = fakeGh({ 'o/r': [done(1, NOW - HOUR)] });
    const gh = async (args: string[]): Promise<TGhResult> => { made += 1; return inner.gh(args); };
    // The save before a call holds one call more than were made; the save after the answer fails.
    const saveBudget = async (body: string): Promise<void> => { if (JSON.parse(body).calls.length === made) throw new Error('disk full'); };
    const reader = new GhActionsReader({ gh, now: () => NOW, saveBudget });
    await reader.refresh(R);
    expect(made).toBe(5);
    expect(reader.view(R)).toMatchObject({ paused: null, repos: [{ state: 'read', skip: null }], jobs: [expect.anything()] });
  });

  it('FC1 fail-closed: a back-off that its save lost is saved again before the next cycle asks the budget, with no call', async () => {
    let now = NOW;
    let made = 0;
    let lose = true;
    const saved: string[] = [];
    const gh = async (): Promise<TGhResult> => { made += 1; return { ok: false, code: 'rate-limited', message: 'limit' }; };
    const saveBudget = async (body: string): Promise<void> => {
      if (lose && JSON.parse(body).holdUntil !== null) throw new Error('disk full');
      saved.push(body);
    };
    const reader = new GhActionsReader({ gh, now: () => now, saveBudget });
    await reader.refresh(R);
    expect(made).toBe(1);
    expect(saved.map((body) => JSON.parse(body).holdUntil)).toEqual([null]);
    lose = false;
    now = NOW + 2 * MIN;
    await reader.refresh(R);
    expect(made).toBe(1);
    expect(JSON.parse(saved[saved.length - 1])).toMatchObject({ calls: [NOW], holdUntil: NOW + BACK_OFF_MS, holdReason: 'back-off' });
    const restarted = new GhActionsReader({ gh, now: () => now });
    restarted.restoreBudget(parseGhBudget(saved[saved.length - 1], now)!);
    await restarted.refresh(R);
    expect(made).toBe(1);
    expect(restarted.view(R).paused).toEqual({ reason: 'back-off', until: NOW + BACK_OFF_MS });
  });

  it('FC1: a repo the cut cycle did not list keeps its runs as a lower bound; its pool jobs are as they were then', async () => {
    const a = [done(1, NOW - HOUR)];
    const b = [done(2, NOW - 2 * HOUR, 'ubuntu-latest-8-core', 5)];
    const { gh, calls } = fakeGh({ 'o/a': a, 'o/b': b });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    const repos = ['o/a', 'o/b'];
    await reader.refresh(repos);
    now = NOW + 2 * MIN;
    b.push(done(3, NOW + MIN, 'ubuntu-latest-8-core', 1));
    reader.restoreBudget(spent(CALL_CAP - 3, now - MIN));
    await reader.refresh(repos);
    expect(calls.slice(8).map(repoOf)).toEqual(['o/a', 'o/a', 'o/a']);
    const view = reader.view(repos);
    expect(view.repos[1]).toMatchObject({
      state: 'read', skip: 'cap', readAt: NOW, reason: "the reader's own cap of 300 GitHub calls an hour is reached, until 2026-12-02T00:01:00Z",
    });
    expect(view).toMatchObject({ listedThrough: NOW, paused: { reason: 'cap', until: now - MIN + HOUR }, unreadRuns: 0 });
    expect(minutesOf(reader, repos, 'ubuntu-latest-8-core')).toBe(5);
  });

  it('FC1: a listing cut between its pages starts again from the same point, so the runs it did not reach still count', async () => {
    const runs = [done(1, NOW - 3 * HOUR)];
    const { gh } = fakeGh({ 'o/r': runs });
    let now = NOW - 2 * HOUR;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    // 250 runs start in the next two hours: three pages.
    for (let i = 0; i < 250; i += 1) runs.push(done(100 + i, NOW - (i + 1) * 20_000));
    now = NOW;
    reader.restoreBudget(spent(CALL_CAP - 1, NOW - MIN));
    await reader.refresh(R);
    expect(reader.stateOf('o/r')!.newestSeen).toBe(NOW - 3 * HOUR);
    expect(reader.view(R)).toMatchObject({ listedThrough: NOW - 2 * HOUR, paused: { reason: 'cap' } });
    now = NOW + HOUR;
    await reader.refresh(R);
    expect(reader.stateOf('o/r')!.runs.size).toBe(251);
    expect(reader.view(R)).toMatchObject({ listedThrough: null, paused: null, coverSince: NOW - 2 * HOUR - 24 * HOUR });
  });

  it('FC1: each cycle lists first the repo listed longest ago, so a cut cannot starve one repo', async () => {
    const { gh, calls } = fakeGh({ 'o/a': [], 'o/b': [] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    reader.restoreBudget(spent(CALL_CAP - 3, NOW - MIN));
    await reader.refresh(['o/a', 'o/b']);
    expect(calls.map(repoOf)).toEqual(['o/a', 'o/a', 'o/a']);
    now = NOW + 2 * MIN;
    reader.restoreBudget(spent(CALL_CAP - 3, now - MIN));
    await reader.refresh(['o/a', 'o/b']);
    expect(calls.slice(3).map(repoOf)).toEqual(['o/b', 'o/b', 'o/b']);
  });

  it('FC1: a refused repo stays refused while the reader makes no call', async () => {
    const { gh } = fakeGh({}, { refuse: { 'o/p': { ok: false, code: 'http-404', message: 'HTTP 404: Not Found' } } });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(['o/p']);
    now += REFUSED_RETRY_MS;
    reader.restoreBudget(spent(0, now, { holdUntil: now + HOUR }));
    await reader.refresh(['o/p']);
    expect(reader.view(['o/p']).repos[0]).toMatchObject({ state: 'refused', skip: null, reason: 'not readable by the agent account (HTTP 404)' });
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

  for (const [pass, runReads] of [['rotated', RUN_READS_PER_CYCLE], ['pool', POOL_RUN_READS_PER_CYCLE]] as const) {
    it(`r2 N1, FC1 review r1 (${pass} pass): a run last seen in progress that left both lists takes the first direct read, before runs that wait for days`, async () => {
      // More runs wait for an environment approval than one cycle reads: they are in neither list, so they take the
      // direct reads in turn.
      const waiting = Array.from({ length: runReads + 2 }, (_, i): IFakeRun => ({
        id: 100 + i, created: NOW - 5 * HOUR + i * MIN, updated: NOW - 5 * HOUR + i * MIN, status: 'waiting', attempt: 1, jobs: [],
      }));
      const pool: IFakeRun = {
        id: 500, created: NOW - 3 * HOUR, updated: NOW - 3 * HOUR, status: 'in_progress', attempt: 1,
        jobs: [{ labels: ['v2-ci-ec2'], status: 'in_progress', started: NOW - 3 * HOUR, completed: null }],
      };
      // A newer run puts the relist window (30 min before the newest run) after the pool run.
      const { gh, calls } = fakeGh({ 'o/r': [...waiting, pool, done(1, NOW - MIN)] });
      let now = NOW;
      const reader = new GhActionsReader({ gh, now: () => now });
      const poolRepos = pass === 'pool' ? R : [];
      await reader.refresh(R, poolRepos);
      now += 2 * MIN;
      await reader.refresh(R, poolRepos);
      expect(reader.stateOf('o/r')!.runs.get(500)!.status).toBe('in_progress');
      // It completes: it is in neither list now and before the relist window, so only a direct read can see that. The
      // waiting runs were checked longer ago, or as long ago and created first: by that order alone they go first.
      Object.assign(pool, {
        status: 'completed', updated: now + MIN,
        jobs: [{ labels: ['v2-ci-ec2'], status: 'completed', started: NOW - 3 * HOUR, completed: NOW - 3 * HOUR + 30 * MIN }],
      });
      now += 2 * MIN;
      const before = calls.length;
      await reader.refresh(R, poolRepos);
      const direct = calls.slice(before).filter((path) => /\/runs\/\d+$/.test(path));
      expect(direct).toHaveLength(runReads);
      expect(direct[0]).toBe('repos/o/r/actions/runs/500');
      expect(reader.stateOf('o/r')!.runs.get(500)!.status).toBe('completed');
      // Its job reads as completed at once, before its jobs are read again (a completed run has no active job).
      expect(reader.view(R).jobs.filter((job) => job.labels.includes('v2-ci-ec2') && job.status !== 'completed')).toEqual([]);
      if (pass === 'rotated') expect(minutesOf(reader, R, 'v2-ci-ec2')).toBe(30);
    });
  }

  it('r2 N1: a run whose jobs are out of date counts as unread, so the totals say "at least"', async () => {
    const run = done(5, NOW - 3 * HOUR);
    const { gh } = fakeGh({ 'o/r': [run] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    expect(reader.view(R).unreadRuns).toBe(0);
    // A re-run starts when the reader has three calls left in its hour: the lists see it, its jobs are not read.
    Object.assign(run, { status: 'in_progress', attempt: 2, updated: now + MIN });
    now += 2 * MIN;
    reader.restoreBudget(spent(CALL_CAP - 3, now - MIN));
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

describe('GhActionsReader: the pool share and the rate read (FC1 review r1)', () => {
  const R = ['o/r'];

  it('ruling (a): the pool repo lists in every cycle; the other repos stop at their share, say until when, and list again oldest first', async () => {
    const { gh, calls } = fakeGh({ 'o/pool': [], 'o/a': [], 'o/b': [] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    // The other repos used their whole share 10 minutes ago.
    reader.restoreBudget(spent(ROTATED_SHARE, NOW - 10 * MIN, { rotated: Array.from({ length: ROTATED_SHARE }, () => NOW - 10 * MIN) }));
    const repos = ['o/a', 'o/pool', 'o/b'];
    for (let i = 0; i < 3; i += 1) {
      const before = calls.length;
      // The pool repo is named in another letter case: it is the same repo.
      await reader.refresh(repos, ['O/Pool']);
      expect(calls.slice(before).map(repoOf)).toEqual(['o/pool', 'o/pool', 'o/pool']);
      now += 2 * MIN;
    }
    const view = reader.view(repos);
    expect(view.repos.map((row) => [row.repo, row.skip, row.skipUntil])).toEqual([['o/a', 'share', NOW + 50 * MIN], ['o/pool', null, null], ['o/b', 'share', NOW + 50 * MIN]]);
    expect(view.repos[0].reason).toBe(
      `the repos other than the pool repos used their share of ${ROTATED_SHARE} GitHub calls an hour (the rest is kept for the pool repos), until 2026-12-01T23:50:00Z`,
    );
    expect(view.paused).toEqual({ reason: 'share', until: NOW + 50 * MIN });
    // When the share's calls leave the hour, the other repos list again after the pool repo, the one listed longest ago first.
    now = NOW + 50 * MIN;
    const before = calls.length;
    await reader.refresh(['o/b', 'o/pool', 'o/a'], ['o/pool']);
    expect(calls.slice(before).map(repoOf)).toEqual(['o/pool', 'o/pool', 'o/pool', 'o/b', 'o/b', 'o/b', 'o/a', 'o/a', 'o/a']);
    expect(JSON.parse(reader.budgetBody()).rotated).toEqual(Array.from({ length: 6 }, () => NOW + 50 * MIN));
  });

  it('ruling (a): the pool pass makes at most POOL_READS_PER_CYCLE run and job reads in all; the rest wait for the next cycle', async () => {
    const runs = Array.from({ length: 6 }, (_, i) => done(i + 1, NOW - (i + 1) * MIN, 'v2-ci-ec2'));
    // A run that waits for an approval, in neither list: it takes the one direct read of the cycle.
    const waiting: IFakeRun = { id: 50, created: NOW - 2 * HOUR, updated: NOW - 2 * HOUR, status: 'waiting', attempt: 1, jobs: [] };
    const { gh, calls } = fakeGh({ 'o/r': [...runs, waiting] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    const reads = () => calls.filter((path) => /\/runs\/\d+(\/jobs)?$/.test(path));
    await reader.refresh(R, R);
    expect(reads()).toEqual(['repos/o/r/actions/runs/50', 'repos/o/r/actions/runs/50/jobs', 'repos/o/r/actions/runs/1/jobs']);
    expect(reads()).toHaveLength(POOL_READS_PER_CYCLE);
    expect(reader.view(R).unreadRuns).toBe(5);
    // Each next cycle: the direct read again (the run still waits), then two job reads, until none is left.
    const perCycle: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      now += 2 * MIN;
      const before = reads().length;
      await reader.refresh(R, R);
      perCycle.push(reads().length - before);
    }
    expect(perCycle).toEqual([3, 3, 2]);
    expect(reader.view(R).unreadRuns).toBe(0);
  });

  it('LOW 2: with no rate known, the one call made is the rate read; a failed or empty answer stops the cycle (no-rate); a read rate holds to its reset', async () => {
    let rateAnswer: TGhResult = { ok: false, code: 'timeout', message: 'killed' };
    const inner = fakeGh({ 'o/r': [], 'o/s': [] });
    const paths: string[] = [];
    const gh = async (args: string[]): Promise<TGhResult> => { paths.push(args[3]); return args[3] === 'rate_limit' ? rateAnswer : inner.gh(args); };
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    const repos = ['o/r', 'o/s'];
    await reader.refresh(repos, ['o/r']);
    expect(paths).toEqual(['rate_limit']);
    const view = reader.view(repos);
    expect(view.paused).toEqual({ reason: 'no-rate', until: NOW });
    expect(view.repos.map((row) => [row.skip, row.skipUntil])).toEqual([['no-rate', NOW], ['no-rate', NOW]]);
    expect(view.repos[0].reason).toBe('the reader could not read the shared GitHub budget (GET /rate_limit), so it makes no call until it can');
    // An answer with no core budget is no rate either: the next cycle asks again, and nothing else.
    rateAnswer = { ok: true, stdout: JSON.stringify({ resources: {} }) };
    now += 2 * MIN;
    await reader.refresh(repos, ['o/r']);
    expect(paths).toEqual(['rate_limit', 'rate_limit']);
    // A rate that reads: the lists follow, and no rate read until that rate's reset.
    rateAnswer = { ok: true, stdout: rateLimitBody(4_000, now + 30 * MIN) };
    now += 2 * MIN;
    const resetAt = now + 30 * MIN;
    await reader.refresh(repos, ['o/r']);
    expect(paths.slice(2).map((path) => (path === 'rate_limit' ? path : repoOf(path)))).toEqual(['rate_limit', 'o/r', 'o/r', 'o/r', 'o/s', 'o/s', 'o/s']);
    expect(reader.view(repos).paused).toBeNull();
    now += 2 * MIN;
    await reader.refresh(repos, ['o/r']);
    expect(paths.slice(9)).not.toContain('rate_limit');
    // At the reset the next cycle reads the rate first. An answer whose window has already reset is no rate either.
    now = resetAt;
    let before = paths.length;
    await reader.refresh(repos, ['o/r']);
    expect(paths.slice(before)).toEqual(['rate_limit']);
    expect(reader.view(repos).paused).toEqual({ reason: 'no-rate', until: resetAt });
    rateAnswer = { ok: true, stdout: rateLimitBody(5_000, resetAt + HOUR) };
    now += 2 * MIN;
    before = paths.length;
    await reader.refresh(repos, ['o/r']);
    expect(paths.slice(before).map((path) => (path === 'rate_limit' ? path : repoOf(path)))).toEqual(['rate_limit', 'o/r', 'o/r', 'o/r', 'o/s', 'o/s', 'o/s']);
    // Every rate read counts against the reader's own cap, a failed one too, in the pool class: only o/s is rotated.
    expect(JSON.parse(reader.budgetBody()).calls).toHaveLength(paths.length);
    expect(JSON.parse(reader.budgetBody()).rotated).toHaveLength(9);
  });

  it('LOW 2: a rate-limited answer to the rate read starts the back-off; no other call runs', async () => {
    const paths: string[] = [];
    const gh = async (args: string[]): Promise<TGhResult> => { paths.push(args[3]); return { ok: false, code: 'rate-limited', message: 'limit', retryAt: NOW + 5 * MIN }; };
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(['o/r', 'o/s'], ['o/r']);
    expect(paths).toEqual(['rate_limit']);
    expect(reader.view(['o/r']).paused).toEqual({ reason: 'back-off', until: NOW + BACK_OFF_MS });
  });

  it('LOW 3: a cycle stops where a pre-call save fails: the second repo gets no call in that cycle', async () => {
    const { gh, calls } = fakeGh({ 'o/r': [], 'o/s': [] });
    let failOnce = true;
    const saveBudget = async (body: string): Promise<void> => {
      if (failOnce && JSON.parse(body).calls.length === 1) {
        failOnce = false;
        throw new Error('disk full');
      }
    };
    const reader = new GhActionsReader({ gh, now: () => NOW, saveBudget });
    reader.restoreBudget(spent(0, NOW));
    await reader.refresh(['o/r', 'o/s']);
    expect(failOnce).toBe(false);
    expect(calls).toEqual([]);
    expect(reader.view(['o/r', 'o/s']).repos.map((row) => row.skip)).toEqual(['unsaved', 'unsaved']);
  });

  it('a run that completes inside the relist window is seen by the list, with no direct read', async () => {
    const run: IFakeRun = { id: 7, created: NOW - 20 * MIN, updated: NOW - 19 * MIN, status: 'in_progress', attempt: 1, jobs: [] };
    const { gh, calls } = fakeGh({ 'o/r': [run, done(1, NOW - MIN)] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R);
    Object.assign(run, { status: 'completed', updated: NOW + MIN });
    now += 2 * MIN;
    await reader.refresh(R);
    expect(reader.stateOf('o/r')!.runs.get(7)!.status).toBe('completed');
    expect(calls).not.toContain('repos/o/r/actions/runs/7');
  });

  it('a job of a completed run is never queued or running, even before its jobs are read again', async () => {
    const run: IFakeRun = {
      id: 7, created: NOW - 10 * MIN, updated: NOW - 9 * MIN, status: 'in_progress', attempt: 1,
      jobs: [{ labels: ['v2-ci-ec2'], status: 'in_progress', started: NOW - 9 * MIN, completed: null }],
    };
    const { gh } = fakeGh({ 'o/r': [run] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R, R);
    expect(reader.view(R).jobs.map((job) => job.status)).toEqual(['in_progress']);
    Object.assign(run, { status: 'completed', updated: NOW + MIN, jobs: [{ ...run.jobs[0], status: 'completed', completed: NOW + MIN }] });
    now += 2 * MIN;
    // Only the three lists fit in the hour: the jobs are not read again.
    reader.restoreBudget(spent(CALL_CAP - 3, now - MIN));
    await reader.refresh(R, R);
    expect(reader.stateOf('o/r')!.runs.get(7)!.status).toBe('completed');
    const view = reader.view(R);
    expect(view.jobs.map((job) => [job.status, job.completedAt])).toEqual([['completed', null]]);
    expect(view).toMatchObject({ unreadRuns: 1, repos: [{ activeRunsUnread: 0 }] });
  });

  it('a run held with no job, its jobs read at its current update, does not keep the pool\'s jobs not known', async () => {
    // A run held by a concurrency group or an approval may list no job yet. Read, it says so; it may wait for days.
    const held: IFakeRun = { id: 60, created: NOW - 3 * HOUR, updated: NOW - 3 * HOUR, status: 'pending', attempt: 1, jobs: [] };
    const { gh } = fakeGh({ 'o/r': [held] });
    const reader = new GhActionsReader({ gh, now: () => NOW });
    await reader.refresh(R, R);
    expect(reader.stateOf('o/r')!.runs.get(60)!.jobs).toEqual([]);
    expect(reader.view(R).repos[0].activeRunsUnread).toBe(0);
  });

  it('an active run whose read jobs show one active, read before its last update, does not keep the pool\'s jobs not known', async () => {
    // Its jobs were read while it was queued, and it runs now. The read job is still queued or running, so the pool is
    // known busy: the job counts, and the job's new state waits for the next job read.
    const run: IFakeRun = {
      id: 7, created: NOW - 10 * MIN, updated: NOW - 10 * MIN, status: 'queued', attempt: 1,
      jobs: [{ labels: ['v2-ci-ec2'], status: 'queued', started: null, completed: null }],
    };
    const { gh } = fakeGh({ 'o/r': [run] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R, R);
    Object.assign(run, { status: 'in_progress', updated: NOW + MIN, jobs: [{ ...run.jobs[0], status: 'in_progress', started: NOW + MIN }] });
    now += 2 * MIN;
    // Only the three lists fit in the hour: the jobs are not read again.
    reader.restoreBudget(spent(CALL_CAP - 3, now - MIN));
    await reader.refresh(R, R);
    expect(reader.stateOf('o/r')!.runs.get(7)!.status).toBe('in_progress');
    expect(reader.view(R)).toMatchObject({ unreadRuns: 1, repos: [{ activeRunsUnread: 0 }] });
  });

  it('an active run whose read jobs show none active counts in activeRunsUnread, and its jobs are read first', async () => {
    // Five runs start at once in the pool repo, after an older run; the pool pass reads three jobs a cycle.
    const old = done(1, NOW - 2 * HOUR, 'v2-ci-ec2');
    const burst = Array.from({ length: 5 }, (_, i): IFakeRun => ({
      id: 10 + i, created: NOW - MIN, updated: NOW - MIN, status: 'queued', attempt: 1,
      jobs: [{ labels: ['v2-ci-ec2'], status: 'queued', started: null, completed: null }],
    }));
    const { gh } = fakeGh({ 'o/r': [old, ...burst] });
    let now = NOW;
    const reader = new GhActionsReader({ gh, now: () => now });
    await reader.refresh(R, R);
    expect(reader.view(R).repos[0].activeRunsUnread).toBe(5 - POOL_READS_PER_CYCLE);
    // The older run is never read yet, and waits: the active runs go first.
    expect(reader.stateOf('o/r')!.runs.get(1)!.jobs).toBeNull();
    now += 2 * MIN;
    await reader.refresh(R, R);
    expect(reader.view(R).repos[0].activeRunsUnread).toBe(0);
    expect(reader.stateOf('o/r')!.runs.get(1)!.jobs).not.toBeNull();
    // A re-run of the completed run: its read jobs are of the first attempt, all completed, so none is known active.
    Object.assign(old, { status: 'in_progress', attempt: 2, updated: now + MIN });
    now += 2 * MIN;
    reader.restoreBudget(spent(CALL_CAP - 3, now - MIN));
    await reader.refresh(R, R);
    expect(reader.view(R).repos[0].activeRunsUnread).toBe(1);
  });
});
