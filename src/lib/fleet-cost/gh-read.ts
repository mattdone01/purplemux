import type { IGhJob } from '@/lib/fleet-cost/estimate';
import type { IGhRate, TGhResult } from '@/lib/gh-api';
import type { IGhRepoRow } from '@/types/fleet-cost';

// GitHub Actions job minutes for the watched repos (MC-2, review r1). A bounded tracker, not a back-fill:
//
// - Its first read of a repo lists the runs created in the last 24 h. Then each cycle lists the runs created since the
//   newest one seen, plus the runs in progress and queued now (a re-run of an old run shows up there).
// - A run that is not `completed` is read again each cycle until GitHub says it is completed. No run is marked
//   completed from its absence in a list.
// - A run's jobs (all attempts) are read again whenever the run's `updated_at` or attempt changes.
// - The whole state, unread and active runs included, is persisted, so a restart loses nothing.
// - Coverage is honest. `coverSince` is the oldest creation time the tracker has listed without a gap. A figure for a
//   window that starts before it says "since"; a window with runs whose jobs are not read yet says "at least".
//
// It spends from the shared agent account's REST budget: below RATE_FLOOR it reads lists only, and a rate-limited
// answer holds every read until GitHub's retry time, as the watch manager does.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;
const PAGE = 100;
/** New runs are listed from this long before the newest one seen: a run can appear late in the list. */
const RELIST_OVERLAP_MS = 10 * 60_000;
/** Pages of new runs per repo per cycle; a listing that fills them all leaves a gap, and coverage restarts after it. */
export const LIST_PAGES_PER_CYCLE = 5;
/**
 * Pages on a repo's first read: treasury-management lists over 500 runs a day (measured 2 Dec), and GitHub answers at
 * most 1,000 runs to a filtered list.
 */
export const FIRST_READ_PAGES = 10;
/** Job reads per cycle across all repos (active runs first). */
export const JOB_READS_PER_CYCLE = 25;
/** Direct reads of runs not yet completed and in no list this cycle, per cycle across all repos. */
export const RUN_READS_PER_CYCLE = 10;
/** Below this many REST calls left, the reader reads lists only. */
export const RATE_FLOOR = 1_500;
/** A repo the agent account may not read is asked again after this long. */
export const REFUSED_RETRY_MS = 30 * 60_000;
const MAX_JOB_PAGES = 3;

export interface IGhRun {
  id: number;
  createdAt: number;
  updatedAt: number | null;
  status: string;
  attempt: number;
  /** null: not read yet for this run's current update. */
  jobs: IGhJob[] | null;
  /** The `updated_at` and attempt the jobs were read at. */
  jobsKey: string | null;
  /**
   * When GitHub last told the reader this run's status (a list or a direct read); null before that in this process.
   * Direct reads go to the run checked longest ago first, so runs that wait for days cannot starve the rest (review r2, N1).
   */
  checkedAt: number | null;
}

type TRepoRead = { state: 'read'; at: number } | { state: 'refused' | 'failed'; reason: string; at: number };

export interface IGhRepoState {
  runs: Map<number, IGhRun>;
  /** The oldest creation time listed without a gap; null before the first listing. */
  coverSince: number | null;
  newestSeen: number | null;
  /** From the runs' `repository.private`; null until a run says. */
  private: boolean | null;
  read: TRepoRead | null;
}

/** A repo whose lists read this cycle, with the runs those lists showed active. */
interface IListedRepo {
  repo: string;
  state: IGhRepoState;
  seen: Set<number>;
}

export interface IGhReaderDeps {
  gh: (args: string[]) => Promise<TGhResult>;
  now: () => number;
}

const emptyRepo = (): IGhRepoState => ({ runs: new Map(), coverSince: null, newestSeen: null, private: null, read: null });

const ms = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : null;
};

const iso = (n: number): string => new Date(n).toISOString().replace(/\.\d{3}Z$/, 'Z');

const jobsKeyOf = (run: Pick<IGhRun, 'updatedAt' | 'attempt'>): string => `${run.updatedAt ?? 'none'}#${run.attempt}`;

/** A run whose jobs are not read for its current update: never read, or out of date (review r2, N1). */
const jobsStale = (run: IGhRun): boolean => run.jobsKey !== jobsKeyOf(run);

/** GitHub repo names do not depend on letter case: one state per repo, whatever the spelling (review r2, N3). */
const repoKey = (repo: string): string => repo.toLowerCase();

export interface IListedRun {
  id: number;
  createdAt: number;
  updatedAt: number | null;
  status: string;
  attempt: number;
  private: boolean | null;
}

interface IRunBody { id?: unknown; created_at?: unknown; updated_at?: unknown; status?: unknown; run_attempt?: unknown; repository?: { private?: unknown } }

const listedRun = (run: IRunBody): IListedRun | null => {
  const createdAt = ms(run.created_at);
  if (typeof run.id !== 'number' || createdAt === null) return null;
  return {
    id: run.id,
    createdAt,
    updatedAt: ms(run.updated_at),
    status: typeof run.status === 'string' ? run.status : 'unknown',
    attempt: typeof run.run_attempt === 'number' ? run.run_attempt : 1,
    private: typeof run.repository?.private === 'boolean' ? run.repository.private : null,
  };
};

export const parseRuns = (body: string): IListedRun[] => {
  const parsed = JSON.parse(body) as { workflow_runs?: IRunBody[] };
  if (!Array.isArray(parsed?.workflow_runs)) throw new Error('runs answer without workflow_runs');
  return parsed.workflow_runs.flatMap((run) => listedRun(run) ?? []);
};

export const parseRun = (body: string): IListedRun => {
  const run = listedRun(JSON.parse(body) as IRunBody);
  if (!run) throw new Error('run answer without id or created_at');
  return run;
};

interface IJobsBody { total_count?: number; jobs?: Array<{ labels?: unknown; status?: unknown; created_at?: unknown; started_at?: unknown; completed_at?: unknown }> }

export const parseJobs = (body: string, runId: number): { jobs: IGhJob[]; total: number } => {
  const parsed = JSON.parse(body) as IJobsBody;
  if (!Array.isArray(parsed?.jobs)) throw new Error('jobs answer without jobs');
  return {
    total: typeof parsed.total_count === 'number' ? parsed.total_count : parsed.jobs.length,
    jobs: parsed.jobs.map((job) => ({
      runId,
      labels: Array.isArray(job.labels) ? job.labels.filter((label): label is string => typeof label === 'string') : [],
      status: String(job.status ?? 'unknown'),
      createdAt: ms(job.created_at),
      startedAt: ms(job.started_at),
      completedAt: ms(job.completed_at),
      publicRepo: false,
    })),
  };
};

class GhReadFailure extends Error {
  constructor(readonly refused: boolean, message: string, readonly retryAt: number | null = null, readonly notFound = false) {
    super(message);
  }
}

/** A 404 on one run or its jobs: the run is gone (deleted), not the repo refused (review r2, N2). */
const isRunGone = (err: unknown): boolean => err instanceof GhReadFailure && err.notFound;

const describeFailure = (result: Extract<TGhResult, { ok: false }>): GhReadFailure => {
  switch (result.code) {
    case 'http-404': return new GhReadFailure(true, 'not readable by the agent account (HTTP 404)', null, true);
    case 'http-403': return new GhReadFailure(true, `refused for the agent account (HTTP 403): ${result.message}`);
    case 'auth': return new GhReadFailure(true, `gh is not signed in: ${result.message}`);
    case 'rate-limited': return new GhReadFailure(false, `rate limited until ${result.retryAt ? iso(result.retryAt) : 'unknown'}`, result.retryAt ?? null);
    case 'timeout': return new GhReadFailure(false, 'gh did not answer in time');
    case 'gh-missing': return new GhReadFailure(false, 'the gh CLI is not installed on this host');
    default: return new GhReadFailure(false, result.message);
  }
};

const isCompleted = (run: Pick<IGhRun, 'status'>): boolean => run.status === 'completed';

export interface IGhReaderView {
  repos: IGhRepoRow[];
  /** The jobs of the repos that read; each carries whether its repo is public. */
  jobs: IGhJob[];
  /** Runs in the 7-day window, in the repos that read, whose jobs are not read for their current update. */
  unreadRuns: number;
  /** The latest `coverSince` of the repos that read: a window that starts before it is covered only since then. */
  coverSince: number | null;
}

export class GhActionsReader {
  private readonly repos = new Map<string, IGhRepoState>();
  private rate: IGhRate | null = null;
  /** A rate limit holds every read until then. */
  private holdUntil: number | null = null;
  private holdReason: string | null = null;

  constructor(private readonly deps: IGhReaderDeps) {}

  stateOf(repo: string): IGhRepoState | undefined {
    return this.repos.get(repoKey(repo));
  }

  restore(repo: string, state: IGhRepoState): void {
    this.repos.set(repoKey(repo), { ...state, read: null });
  }

  private async call(path: string, params: Record<string, string> = {}): Promise<string> {
    const args = ['api', '-X', 'GET', path, ...Object.entries(params).flatMap(([key, value]) => ['-f', `${key}=${value}`])];
    const result = await this.deps.gh(args);
    if (result.rate) this.rate = result.rate;
    if (!result.ok) throw describeFailure(result);
    return result.stdout;
  }

  private lowBudget(): boolean {
    return this.rate !== null && this.rate.remaining < RATE_FLOOR;
  }

  private remember(state: IGhRepoState, runs: readonly IListedRun[]): void {
    const checkedAt = this.deps.now();
    for (const listed of runs) {
      if (listed.private !== null) state.private = listed.private;
      const known = state.runs.get(listed.id);
      const run: IGhRun = {
        id: listed.id, createdAt: listed.createdAt, updatedAt: listed.updatedAt, status: listed.status, attempt: listed.attempt,
        jobs: known?.jobs ?? null, jobsKey: known?.jobsKey ?? null, checkedAt,
      };
      state.runs.set(listed.id, run);
      if (state.newestSeen === null || listed.createdAt > state.newestSeen) state.newestSeen = listed.createdAt;
    }
  }

  /** The runs created since `since`, up to LIST_PAGES_PER_CYCLE pages; true when the listing reached `since`. */
  private async listSince(repo: string, state: IGhRepoState, since: number, pages: number): Promise<{ complete: boolean; oldest: number | null }> {
    let oldest: number | null = null;
    for (let page = 1; page <= pages; page += 1) {
      const runs = parseRuns(await this.call(`repos/${repo}/actions/runs`, { per_page: String(PAGE), page: String(page), created: `>=${iso(since)}` }));
      this.remember(state, runs);
      for (const run of runs) oldest = oldest === null ? run.createdAt : Math.min(oldest, run.createdAt);
      if (runs.length < PAGE) return { complete: true, oldest };
    }
    return { complete: false, oldest };
  }

  private async readJobs(repo: string, run: IGhRun): Promise<void> {
    const key = jobsKeyOf(run);
    const jobs: IGhJob[] = [];
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const read = parseJobs(await this.call(`repos/${repo}/actions/runs/${run.id}/jobs`, { per_page: String(PAGE), page: String(page), filter: 'all' }), run.id);
      jobs.push(...read.jobs);
      if (jobs.length >= read.total || read.jobs.length < PAGE) break;
    }
    run.jobs = jobs;
    run.jobsKey = key;
  }

  private fail(state: IGhRepoState, err: unknown): void {
    const failure = err instanceof GhReadFailure ? err : new GhReadFailure(false, `answer not readable: ${(err as Error).message}`);
    if (failure.retryAt !== null) {
      this.holdUntil = failure.retryAt;
      this.holdReason = failure.message;
    }
    state.read = { state: failure.refused ? 'refused' : 'failed', reason: failure.message, at: this.deps.now() };
  }

  /** Steps 1 and 2 for one repo: its new and active runs. Null when the repo is skipped or failed. */
  private async listRepo(repo: string, state: IGhRepoState): Promise<Set<number> | null> {
    const now = this.deps.now();
    if (state.read?.state === 'refused' && now - state.read.at < REFUSED_RETRY_MS) return null;
    try {
      // 1. New runs: the last 24 h on the first read, else since the newest seen. A listing cut short leaves a gap:
      //    coverage restarts at the oldest run it reached, and older runs are dropped.
      const firstRead = state.coverSince === null;
      const since = firstRead || state.newestSeen === null ? now - DAY_MS : state.newestSeen - RELIST_OVERLAP_MS;
      const listed = await this.listSince(repo, state, since, firstRead ? FIRST_READ_PAGES : LIST_PAGES_PER_CYCLE);
      if (!listed.complete && listed.oldest !== null) {
        state.coverSince = listed.oldest;
        for (const [id, run] of state.runs) if (run.createdAt < listed.oldest && isCompleted(run)) state.runs.delete(id);
      } else if (firstRead) {
        state.coverSince = since;
      }
      // 2. The runs active now, whatever their age: a re-run of an old run shows up here.
      const seen = new Set<number>();
      for (const status of ['in_progress', 'queued'] as const) {
        const runs = parseRuns(await this.call(`repos/${repo}/actions/runs`, { per_page: String(PAGE), status }));
        this.remember(state, runs);
        runs.forEach((run) => seen.add(run.id));
      }
      return seen;
    } catch (err) {
      this.fail(state, err);
      return null;
    }
  }

  /**
   * Steps 3 and 4 spend one budget across every repo that listed, in one order across repos, so a repo early in the
   * list cannot starve a later one (review r3, N1x). A 404 on one run means the run is gone: it is dropped, and the
   * repo still reads (r2, N2). Any other failure marks that repo failed and stops its reads this cycle.
   */
  private async readAcross(
    listed: readonly IListedRepo[],
    failed: Set<IGhRepoState>,
    pick: (entry: IListedRepo) => IGhRun[],
    order: (a: IGhRun, b: IGhRun) => number,
    budget: number,
    read: (repo: string, state: IGhRepoState, run: IGhRun) => Promise<void>,
  ): Promise<void> {
    const queue = listed.flatMap((entry) => pick(entry).map((run) => ({ ...entry, run }))).sort((a, b) => order(a.run, b.run));
    let left = budget;
    for (const { repo, state, run } of queue) {
      if (left <= 0 || this.lowBudget() || this.holdUntil !== null) break;
      if (failed.has(state)) continue;
      left -= 1;
      try {
        await read(repo, state, run);
      } catch (err) {
        if (isRunGone(err)) {
          state.runs.delete(run.id);
        } else {
          this.fail(state, err);
          failed.add(state);
        }
      }
    }
  }

  async refresh(repos: readonly string[]): Promise<void> {
    const keys = new Set(repos.map(repoKey));
    for (const known of [...this.repos.keys()]) if (!keys.has(known)) this.repos.delete(known);
    const now = this.deps.now();
    if (this.holdUntil !== null && now < this.holdUntil) {
      for (const repo of repos) {
        const state = this.repos.get(repoKey(repo)) ?? emptyRepo();
        state.read = { state: 'failed', reason: this.holdReason ?? 'rate limited', at: now };
        this.repos.set(repoKey(repo), state);
      }
      return;
    }
    this.holdUntil = null;
    // 1-2. Each repo's new and active runs.
    const listed: IListedRepo[] = [];
    for (const repo of repos) {
      if (this.holdUntil !== null) break;
      const state = this.repos.get(repoKey(repo)) ?? emptyRepo();
      this.repos.set(repoKey(repo), state);
      const seen = await this.listRepo(repo, state);
      if (seen) listed.push({ repo, state, seen });
    }
    const failed = new Set<IGhRepoState>();
    // 3. A run not completed and in neither list (pending, waiting, requested, or just finished) is read itself: the one
    //    checked longest ago first, across every repo, so runs that wait for days cannot take every read (r2 N1, r3 N1x).
    const recent = now - RELIST_OVERLAP_MS;
    await this.readAcross(
      listed, failed,
      ({ state, seen }) => [...state.runs.values()].filter((run) => !isCompleted(run) && !seen.has(run.id) && run.createdAt < recent),
      (a, b) => (a.checkedAt ?? -Infinity) - (b.checkedAt ?? -Infinity) || a.createdAt - b.createdAt,
      RUN_READS_PER_CYCLE,
      async (repo, state, run) => { this.remember(state, [parseRun(await this.call(`repos/${repo}/actions/runs/${run.id}`))]); },
    );
    // 4. Jobs of every run whose update is not read yet, across every repo: active runs first, then the newest.
    await this.readAcross(
      listed, failed,
      ({ state }) => [...state.runs.values()].filter(jobsStale),
      (a, b) => Number(isCompleted(a)) - Number(isCompleted(b)) || b.createdAt - a.createdAt,
      JOB_READS_PER_CYCLE,
      async (repo, _state, run) => { await this.readJobs(repo, run); },
    );
    for (const { state } of listed) {
      if (failed.has(state)) continue;
      // A completed run leaves after 8 days; a run GitHub never completes leaves after 30.
      for (const [id, run] of state.runs) {
        if (run.createdAt < now - WEEK_MS - DAY_MS && (isCompleted(run) || run.createdAt < now - 30 * DAY_MS)) state.runs.delete(id);
      }
      state.read = { state: 'read', at: this.deps.now() };
    }
    if (this.holdUntil !== null) {
      for (const repo of repos) {
        const state = this.repos.get(repoKey(repo)) ?? emptyRepo();
        this.repos.set(repoKey(repo), state);
        if (state.read?.state !== 'refused') state.read = { state: 'failed', reason: this.holdReason ?? 'rate limited', at: this.deps.now() };
      }
    }
  }

  view(repos: readonly string[]): IGhReaderView {
    const weekStart = this.deps.now() - WEEK_MS;
    const rows: IGhRepoRow[] = [];
    const jobs: IGhJob[] = [];
    let unreadRuns = 0;
    let coverSince: number | null = null;
    for (const repo of repos) {
      const state = this.repos.get(repoKey(repo));
      const read = state?.read ?? null;
      const runs = state ? [...state.runs.values()].filter((run) => run.createdAt >= weekStart) : [];
      // Jobs out of date count too: a run that changed since its jobs were read may hold minutes not counted (r2, N1).
      const unread = runs.filter(jobsStale).length;
      rows.push({
        repo,
        state: read === null ? 'failed' : read.state,
        reason: read === null ? 'not read yet' : read.state === 'read' ? null : read.reason,
        readAt: read?.at ?? null,
        runs7d: runs.length,
        runsWithJobs7d: runs.length - unread,
        coverSince: state?.coverSince ?? null,
        publicRepo: state?.private === false,
      });
      if (read?.state !== 'read' || !state) continue;
      unreadRuns += unread;
      if (state.coverSince !== null) coverSince = coverSince === null ? state.coverSince : Math.max(coverSince, state.coverSince);
      const publicRepo = state.private === false;
      for (const run of state.runs.values()) for (const job of run.jobs ?? []) jobs.push({ ...job, publicRepo });
    }
    return { repos: rows, jobs, unreadRuns, coverSince };
  }

  /** Every repo's whole state, unread and active runs included; jobs are kept as compact tuples. */
  serialize(): string {
    return JSON.stringify(Object.fromEntries([...this.repos].map(([repo, state]) => [repo, {
      coverSince: state.coverSince,
      newestSeen: state.newestSeen,
      private: state.private,
      runs: [...state.runs.values()].map((run) => [
        run.id, run.createdAt, run.updatedAt, run.status, run.attempt, run.jobsKey,
        run.jobs === null ? null : run.jobs.map((job) => [job.labels, job.status, job.startedAt, job.completedAt]),
      ]),
    }])));
  }
}

type TRunTuple = [number, number, number | null, string, number, string | null, Array<[string[], string, number | null, number | null]> | null];

const isRunTuple = (value: unknown): value is TRunTuple => Array.isArray(value) && value.length === 7
  && typeof value[0] === 'number' && typeof value[1] === 'number' && typeof value[3] === 'string' && typeof value[4] === 'number'
  && (value[6] === null || Array.isArray(value[6]));

/** A cache body back into repo states; a malformed repo is dropped whole, never half-read. */
export const parseGhCache = (body: string): Map<string, IGhRepoState> => {
  const out = new Map<string, IGhRepoState>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object') return out;
  for (const [repo, value] of Object.entries(parsed as Record<string, unknown>)) {
    const v = value as { coverSince?: unknown; newestSeen?: unknown; private?: unknown; runs?: unknown };
    if (!Array.isArray(v?.runs) || typeof v.coverSince !== 'number' || !v.runs.every(isRunTuple)) continue;
    const runs = new Map<number, IGhRun>();
    for (const [id, createdAt, updatedAt, status, attempt, jobsKey, jobs] of v.runs as TRunTuple[]) {
      runs.set(id, {
        id, createdAt, updatedAt, status, attempt, jobsKey, checkedAt: null,
        jobs: jobs === null ? null : jobs.map(([labels, jobStatus, startedAt, completedAt]) => ({
          runId: id, labels, status: jobStatus, createdAt: null, startedAt, completedAt, publicRepo: false,
        })),
      });
    }
    out.set(repo, {
      runs,
      coverSince: v.coverSince,
      newestSeen: typeof v.newestSeen === 'number' ? v.newestSeen : null,
      private: typeof v.private === 'boolean' ? v.private : null,
      read: null,
    });
  }
  return out;
};
