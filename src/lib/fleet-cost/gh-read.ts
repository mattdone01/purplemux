import { isJobActive, type IGhJob } from '@/lib/fleet-cost/estimate';
import {
  CALL_CAP, GhCallBudget, POOL_READS_PER_CYCLE, RATE_FLOOR, ROTATED_SHARE, type IGhBudgetState, type IGhSkip, type TGhCallClass,
} from '@/lib/fleet-cost/gh-budget';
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
// It spends from the shared agent account's REST budget, inside the limits of gh-budget.ts (FC1): the floor, its own
// hourly cap and the back-off. A call those limits refuse is not made, and the cycle stops where it is:
//
// - A repo the cut cycle did not list keeps what it read before, as a lower bound: its row names why, and the figures
//   say "at least" for the runs created after its last complete listing. A repo with no complete listing yet is left
//   out of the figures, with why.
// - The newest run seen moves only when a listing ends, so a listing cut between its pages is listed again from the
//   same point: a cut leaves no gap that `coverSince` does not show.
// - Each cycle has two passes (FC1 review r1, ruling (a)). The pool repos go first, in the `pool` class: their listing
//   in every cycle that is not cut, then at most POOL_READS_PER_CYCLE run and job reads. The other repos go next, in
//   the `rotated` class, which stops at its share of the cap: the repo whose last complete listing is oldest first, so
//   a cut cannot starve one repo. So the pool's idle signal stays known while the other repos rotate.
// - Before the first call of a budget window (no core rate known, or its reset passed), the reader reads GET
//   /rate_limit, which GitHub does not count against the budget (review r1, 2). No other call runs while no rate is
//   known.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;
const PAGE = 100;
/**
 * New runs are listed from this long before the newest one seen: a run can appear late in the list, and a run that
 * ends within this time of the newest run is seen ended in the listing, with no direct read (FC1 review r1: the pool's
 * direct reads were most of its cost). The page holds 100 runs: treasury-management lists about 33 in 30 min.
 */
const RELIST_OVERLAP_MS = 30 * 60_000;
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
/** A repo the agent account may not read is asked again after this long. */
export const REFUSED_RETRY_MS = 30 * 60_000;
/** Of POOL_READS_PER_CYCLE, at most this many are direct run reads; the rest read jobs. */
export const POOL_RUN_READS_PER_CYCLE = 1;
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

type TRepoRead =
  | { state: 'read'; at: number }
  | { state: 'refused' | 'failed'; reason: string; at: number }
  /** The cycle stopped before it listed this repo (FC1). */
  | { state: 'skipped'; skip: IGhSkip; reason: string; at: number };

export interface IGhRepoState {
  runs: Map<number, IGhRun>;
  /** The oldest creation time listed without a gap; null before the first listing. */
  coverSince: number | null;
  newestSeen: number | null;
  /** From the runs' `repository.private`; null until a run says. */
  private: boolean | null;
  read: TRepoRead | null;
  /** When the last complete listing (new and active runs) started: every run created before it is listed. */
  listedAt: number | null;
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
  /**
   * Saves the call budget: before each call (so the call counts after a restart) and after each answer. It throws
   * when the save failed: a call whose count is not saved first is not made.
   */
  saveBudget?: (body: string) => Promise<void>;
}

const emptyRepo = (): IGhRepoState => ({ runs: new Map(), coverSince: null, newestSeen: null, private: null, read: null, listedAt: null });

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

/** The core budget from a GET /rate_limit answer; null when the answer has none. */
export const parseRateLimit = (body: string): IGhRate | null => {
  const core = (JSON.parse(body) as { resources?: { core?: Record<string, unknown> } })?.resources?.core;
  const whole = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  if (!core || !whole(core.limit) || !whole(core.remaining) || !whole(core.reset)) return null;
  const used = whole(core.used) ? core.used : core.limit - core.remaining;
  return { resource: 'core', limit: core.limit, remaining: core.remaining, used, resetAt: core.reset * 1000, resetEpochS: core.reset };
};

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
  constructor(readonly refused: boolean, message: string, readonly notFound = false) {
    super(message);
  }
}

/** Why the reader made no call, as a sentence for a row's reason; the face shows the reason word from `skip`. */
export const skipReason = (skip: IGhSkip): string => {
  switch (skip.reason) {
    case 'back-off': return `rate limited: no GitHub call until ${iso(skip.until)}`;
    case 'floor': return `the shared GitHub REST budget is under the reader's floor of ${RATE_FLOOR} calls left, until ${iso(skip.until)}`;
    case 'cap': return `the reader's own cap of ${CALL_CAP} GitHub calls an hour is reached, until ${iso(skip.until)}`;
    case 'share': return `the repos other than the pool repos used their share of ${ROTATED_SHARE} GitHub calls an hour (the rest is kept for the pool repos), until ${iso(skip.until)}`;
    case 'no-rate': return 'the reader could not read the shared GitHub budget (GET /rate_limit), so it makes no call until it can';
    case 'unsaved': return 'the reader could not save its count of GitHub calls, so it makes none until a save works';
    case 'no-count': return `no saved count of the reader's GitHub calls (a first start, or a lost or damaged file): the hour counts as spent, until ${iso(skip.until)}`;
    default: return `paused until ${iso(skip.until)}`;
  }
};

/** A call the budget did not make (FC1): the cycle stops where it is. */
class GhSkip extends Error {
  constructor(readonly skip: IGhSkip) {
    super(skipReason(skip));
  }
}

/** A 404 on one run or its jobs: the run is gone (deleted), not the repo refused (review r2, N2). */
const isRunGone = (err: unknown): boolean => err instanceof GhReadFailure && err.notFound;

const describeFailure = (result: Extract<TGhResult, { ok: false }>): GhReadFailure => {
  switch (result.code) {
    case 'http-404': return new GhReadFailure(true, 'not readable by the agent account (HTTP 404)', true);
    case 'http-403': return new GhReadFailure(true, `refused for the agent account (HTTP 403): ${result.message}`);
    case 'auth': return new GhReadFailure(true, `gh is not signed in: ${result.message}`);
    case 'timeout': return new GhReadFailure(false, 'gh did not answer in time');
    case 'gh-missing': return new GhReadFailure(false, 'the gh CLI is not installed on this host');
    default: return new GhReadFailure(false, result.message);
  }
};

const isCompleted = (run: Pick<IGhRun, 'status'>): boolean => run.status === 'completed';

/**
 * A run queued or running whose read jobs show none queued or running: never read, or read for an earlier attempt. Its
 * jobs may be on the pool and no read says so, so the pool's jobs are not known while one lasts (FC1 review r1).
 */
const jobsUnknown = (run: IGhRun): boolean => !isCompleted(run) && jobsStale(run) && !(run.jobs ?? []).some(isJobActive);

/**
 * The order of job reads: an active run whose jobs are not known (it keeps the pool's jobs not known), a run never read
 * (its labels say whose runner it uses), a completed run (its minutes), then an active run read before.
 */
const jobRank = (run: IGhRun): number => (jobsUnknown(run) ? 0 : run.jobs === null ? 1 : isCompleted(run) ? 2 : 3);

/** The statuses the two status lists show each cycle. */
const LISTED_STATUS = new Set(['in_progress', 'queued']);

/**
 * A job's status as the face counts it. GitHub completes a run only when its last job ends, so a job read before its
 * run completed is not queued or running now: it is `completed`, with no end time until its jobs are read again (the
 * run counts as unread, so the minutes say "at least").
 */
const jobStatus = (run: IGhRun, job: IGhJob): string => (isCompleted(run) && isJobActive(job) ? 'completed' : job.status);

export interface IGhReaderView {
  repos: IGhRepoRow[];
  /** The jobs of the repos that read; each carries whether its repo is public. */
  jobs: IGhJob[];
  /** Runs in the 7-day window, in the repos that read, whose jobs are not read for their current update. */
  unreadRuns: number;
  /** The latest `coverSince` of the repos that read: a window that starts before it is covered only since then. */
  coverSince: number | null;
  /** The oldest last complete listing of a repo in the figures that the last cycle did not list; null when none. */
  listedThrough: number | null;
  /** Why the last cycle stopped before it read everything, and until when; null when it did not stop. */
  paused: IGhSkip | null;
}

export class GhActionsReader {
  private readonly repos = new Map<string, IGhRepoState>();
  private budget = new GhCallBudget();
  /** The last budget save failed: the state in memory is newer than the file. */
  private unsaved = false;
  /** Why this cycle stopped; null while it may call. */
  private cut: IGhSkip | null = null;
  /** Why the last cycle stopped; null when it did not. */
  private pause: IGhSkip | null = null;
  /** The class of the pass that runs now: the pool repos first, then the rotated repos. */
  private pass: TGhCallClass = 'pool';

  constructor(private readonly deps: IGhReaderDeps) {}

  restoreBudget(state: IGhBudgetState): void {
    this.budget = new GhCallBudget(state);
  }

  budgetBody(): string {
    return this.budget.serialize();
  }

  stateOf(repo: string): IGhRepoState | undefined {
    return this.repos.get(repoKey(repo));
  }

  restore(repo: string, state: IGhRepoState): void {
    this.repos.set(repoKey(repo), { ...state, read: null });
  }

  /** Whether the budget saved; a reader with no save hook keeps it in memory only. A failed save is tried again first. */
  private async saveBudget(): Promise<boolean> {
    try {
      await this.deps.saveBudget?.(this.budget.serialize());
      this.unsaved = false;
    } catch {
      this.unsaved = true;
    }
    return !this.unsaved;
  }

  /**
   * One GitHub call of class `cls`, inside the budget: a call the floor, the cap, the share or a hold refuses is not
   * made (GhSkip). The call counts, and the count is saved, before it runs: when that save fails, the call is not made
   * (it fails closed). A rate-limited answer starts the back-off and stops the cycle. A failed save after the answer
   * keeps the answer: the call is already counted. What that save lost (a back-off, a new rate) is saved before the
   * budget is next asked, so a restart inside a back-off keeps it even when no call runs in between.
   */
  private async request(path: string, params: Record<string, string>, cls: TGhCallClass): Promise<string> {
    const args = ['api', '-X', 'GET', path, ...Object.entries(params).flatMap(([key, value]) => ['-f', `${key}=${value}`])];
    if (this.unsaved) await this.saveBudget();
    const skip = this.budget.blocked(this.deps.now(), cls);
    if (skip) throw new GhSkip(skip);
    this.budget.spend(this.deps.now(), cls);
    if (!(await this.saveBudget())) throw new GhSkip({ reason: 'unsaved', until: this.deps.now() });
    const result = await this.deps.gh(args);
    if (result.rate) this.budget.observe(result.rate);
    const held = !result.ok && result.code === 'rate-limited' ? this.budget.backOff(this.deps.now(), result.retryAt) : null;
    await this.saveBudget();
    if (held) throw new GhSkip(held);
    if (!result.ok) throw describeFailure(result);
    return result.stdout;
  }

  /**
   * GET /rate_limit, when no core rate is known: before the first call of a budget window. GitHub does not count it
   * against the budget; the reader counts it against its own cap, in the pool class. An answer with no core budget, a
   * failure, or a rate whose window has already reset stops the cycle (`no-rate`): no other call runs blind.
   */
  private async readRate(): Promise<void> {
    let rate: IGhRate | null;
    try {
      rate = parseRateLimit(await this.request('rate_limit', {}, 'pool'));
    } catch (err) {
      if (err instanceof GhSkip) throw err;
      rate = null;
    }
    if (rate) this.budget.observe(rate);
    if (!this.budget.rateKnown(this.deps.now())) throw new GhSkip({ reason: 'no-rate', until: this.deps.now() });
  }

  /** One call of the pass that runs now; the rate read comes first when no rate is known. */
  private async call(path: string, params: Record<string, string> = {}): Promise<string> {
    if (!this.budget.rateKnown(this.deps.now())) await this.readRate();
    return this.request(path, params, this.pass);
  }

  /** The newest run seen moves to the newest of `runs`. */
  private advance(state: IGhRepoState, runs: readonly IListedRun[]): void {
    for (const run of runs) if (state.newestSeen === null || run.createdAt > state.newestSeen) state.newestSeen = run.createdAt;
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
    }
  }

  /**
   * The runs created since `since`, up to `pages` pages; true when the listing reached `since`. The newest run seen
   * moves only when the listing ends: a listing that stops between pages (a cut or a failure) starts again from the
   * same point next cycle, so the runs it did not reach are never skipped.
   */
  private async listSince(repo: string, state: IGhRepoState, since: number, pages: number): Promise<{ complete: boolean; oldest: number | null }> {
    let oldest: number | null = null;
    const seen: IListedRun[] = [];
    let complete = false;
    for (let page = 1; page <= pages && !complete; page += 1) {
      const runs = parseRuns(await this.call(`repos/${repo}/actions/runs`, { per_page: String(PAGE), page: String(page), created: `>=${iso(since)}` }));
      this.remember(state, runs);
      seen.push(...runs);
      for (const run of runs) oldest = oldest === null ? run.createdAt : Math.min(oldest, run.createdAt);
      complete = runs.length < PAGE;
    }
    this.advance(state, seen);
    return { complete, oldest };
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
    state.read = { state: failure.refused ? 'refused' : 'failed', reason: failure.message, at: this.deps.now() };
  }

  /** This cycle stops: the first reason stays. */
  private stop(skip: IGhSkip): void {
    this.cut ??= skip;
  }

  /** A repo the cycle did not list. A refused repo stays refused: a skip says nothing new about it. */
  private skipRepo(state: IGhRepoState, skip: IGhSkip): void {
    if (state.read?.state === 'refused') return;
    state.read = { state: 'skipped', skip, reason: skipReason(skip), at: this.deps.now() };
  }

  /** Steps 1 and 2 for one repo: its new and active runs. Null when the repo is skipped, cut or failed. */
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
        this.advance(state, runs);
        runs.forEach((run) => seen.add(run.id));
      }
      state.listedAt = now;
      return seen;
    } catch (err) {
      if (err instanceof GhSkip) {
        this.stop(err.skip);
        this.skipRepo(state, err.skip);
      } else {
        this.fail(state, err);
      }
      return null;
    }
  }

  /**
   * Steps 3 and 4 spend one budget across every repo that listed, in one order across repos, so a repo early in the
   * list cannot starve a later one (review r3, N1x). A 404 on one run means the run is gone: it is dropped, and the
   * repo still reads (r2, N2). A call the budget refuses stops the whole cycle (FC1); the repo keeps what it listed. Any
   * other failure marks that repo failed and stops its reads this cycle.
   */
  private async readAcross(
    listed: readonly IListedRepo[],
    failed: Set<IGhRepoState>,
    pick: (entry: IListedRepo) => IGhRun[],
    order: (a: IGhRun, b: IGhRun) => number,
    budget: number,
    read: (repo: string, state: IGhRepoState, run: IGhRun) => Promise<void>,
  ): Promise<number> {
    const queue = listed.flatMap((entry) => pick(entry).map((run) => ({ ...entry, run }))).sort((a, b) => order(a.run, b.run));
    let left = budget;
    for (const { repo, state, run } of queue) {
      if (left <= 0 || this.cut !== null) break;
      if (failed.has(state)) continue;
      left -= 1;
      try {
        await read(repo, state, run);
      } catch (err) {
        if (err instanceof GhSkip) {
          this.stop(err.skip);
        } else if (isRunGone(err)) {
          state.runs.delete(run.id);
        } else {
          this.fail(state, err);
          failed.add(state);
        }
      }
    }
    return budget - left;
  }

  /** The repos in listing order: the one whose last complete listing is oldest first (never listed is oldest). */
  private listingOrder(repos: readonly string[]): string[] {
    const listedAt = (repo: string): number => this.repos.get(repoKey(repo))?.listedAt ?? 0;
    return [...repos].sort((a, b) => listedAt(a) - listedAt(b));
  }

  /** Steps 1 and 2 for each repo in listing order. Once the cycle is cut, the rest are skipped, not called. */
  private async listAll(repos: readonly string[], listed: IListedRepo[]): Promise<void> {
    for (const repo of this.listingOrder(repos)) {
      const state = this.repos.get(repoKey(repo)) ?? emptyRepo();
      this.repos.set(repoKey(repo), state);
      if (this.cut !== null) {
        this.skipRepo(state, this.cut);
        continue;
      }
      const seen = await this.listRepo(repo, state);
      if (seen) listed.push({ repo, state, seen });
    }
  }

  /**
   * Steps 3 and 4 for the repos one pass listed: at most `runReads` direct run reads, then at most `jobReads(used)` job
   * reads, where `used` is the run reads made.
   */
  private async readAll(listed: readonly IListedRepo[], failed: Set<IGhRepoState>, now: number, runReads: number, jobReads: (used: number) => number): Promise<void> {
    // 3. A run not completed and in neither list (pending, waiting, requested, or just finished) is read itself: the one
    //    checked longest ago first, across every repo, so runs that wait for days cannot take every read (r2 N1, r3 N1x).
    const recent = now - RELIST_OVERLAP_MS;
    const used = await this.readAcross(
      listed, failed,
      ({ state, seen }) => [...state.runs.values()].filter((run) => !isCompleted(run) && !seen.has(run.id) && run.createdAt < recent),
      // A run last seen in progress or queued is in neither list now, so it changed: it goes first (FC1 review r1).
      (a, b) => Number(!LISTED_STATUS.has(a.status)) - Number(!LISTED_STATUS.has(b.status))
        || (a.checkedAt ?? -Infinity) - (b.checkedAt ?? -Infinity) || a.createdAt - b.createdAt,
      runReads,
      async (repo, state, run) => { this.remember(state, [parseRun(await this.call(`repos/${repo}/actions/runs/${run.id}`))]); },
    );
    // 4. Jobs of every run whose update is not read yet, across every repo, in jobRank order and newest first within a
    //    rank. Under the cap this spends the reads on what the idle signal and the figures need (FC1 review r1).
    await this.readAcross(
      listed, failed,
      ({ state }) => [...state.runs.values()].filter(jobsStale),
      (a, b) => jobRank(a) - jobRank(b) || b.createdAt - a.createdAt,
      jobReads(used),
      async (repo, _state, run) => { await this.readJobs(repo, run); },
    );
  }

  /**
   * One cycle. The pool repos (`poolRepos`, any letter case) go first, in the pool class: their listing whenever the
   * cycle is not cut, then POOL_READS_PER_CYCLE run and job reads in all. The other repos go next, in the rotated class,
   * oldest listing first, with the usual read limits. A cut stops both passes where it is; the rotated share stops the
   * second pass only, which runs last.
   */
  async refresh(repos: readonly string[], poolRepos: readonly string[] = []): Promise<void> {
    const keys = new Set(repos.map(repoKey));
    for (const known of [...this.repos.keys()]) if (!keys.has(known)) this.repos.delete(known);
    const now = this.deps.now();
    this.cut = null;
    const pool = new Set(poolRepos.map(repoKey));
    const failed = new Set<IGhRepoState>();
    const poolListed: IListedRepo[] = [];
    this.pass = 'pool';
    await this.listAll(repos.filter((repo) => pool.has(repoKey(repo))), poolListed);
    await this.readAll(poolListed, failed, now, POOL_RUN_READS_PER_CYCLE, (used) => POOL_READS_PER_CYCLE - used);
    const rotatedListed: IListedRepo[] = [];
    this.pass = 'rotated';
    await this.listAll(repos.filter((repo) => !pool.has(repoKey(repo))), rotatedListed);
    await this.readAll(rotatedListed, failed, now, RUN_READS_PER_CYCLE, () => JOB_READS_PER_CYCLE);
    for (const { state } of [...poolListed, ...rotatedListed]) {
      if (failed.has(state)) continue;
      // A completed run leaves after 8 days; a run GitHub never completes leaves after 30.
      for (const [id, run] of state.runs) {
        if (run.createdAt < now - WEEK_MS - DAY_MS && (isCompleted(run) || run.createdAt < now - 30 * DAY_MS)) state.runs.delete(id);
      }
      state.read = { state: 'read', at: this.deps.now() };
    }
    this.pause = this.cut;
  }

  view(repos: readonly string[]): IGhReaderView {
    const weekStart = this.deps.now() - WEEK_MS;
    const rows: IGhRepoRow[] = [];
    const jobs: IGhJob[] = [];
    let unreadRuns = 0;
    let coverSince: number | null = null;
    let listedThrough: number | null = null;
    for (const repo of repos) {
      const state = this.repos.get(repoKey(repo));
      const read = state?.read ?? null;
      const runs = state ? [...state.runs.values()].filter((run) => run.createdAt >= weekStart) : [];
      // Jobs out of date count too: a run that changed since its jobs were read may hold minutes not counted (r2, N1).
      const unread = runs.filter(jobsStale).length;
      const skipped = read?.state === 'skipped' ? read : null;
      // A repo the last cycle did not list stays in the figures, as a lower bound, when an earlier listing is complete.
      const stale = skipped !== null && state !== undefined ? state.listedAt : null;
      const counted = read?.state === 'read' || stale !== null;
      rows.push({
        repo,
        state: counted ? 'read' : read === null || read.state === 'skipped' ? 'failed' : read.state,
        reason: read === null ? 'not read yet' : read.state === 'read' ? null : read.reason,
        readAt: stale ?? read?.at ?? null,
        skip: skipped?.skip.reason ?? null,
        skipUntil: skipped?.skip.until ?? null,
        runs7d: runs.length,
        runsWithJobs7d: runs.length - unread,
        activeRunsUnread: state ? [...state.runs.values()].filter(jobsUnknown).length : 0,
        coverSince: state?.coverSince ?? null,
        publicRepo: state?.private === false,
      });
      if (!counted || !state) continue;
      if (stale !== null) listedThrough = listedThrough === null ? stale : Math.min(listedThrough, stale);
      unreadRuns += unread;
      if (state.coverSince !== null) coverSince = coverSince === null ? state.coverSince : Math.max(coverSince, state.coverSince);
      const publicRepo = state.private === false;
      for (const run of state.runs.values()) for (const job of run.jobs ?? []) jobs.push({ ...job, publicRepo, status: jobStatus(run, job) });
    }
    return { repos: rows, jobs, unreadRuns, coverSince, listedThrough, paused: this.pause };
  }

  /** Every repo's whole state, unread and active runs included; jobs are kept as compact tuples. */
  serialize(): string {
    return this.snapshot(true);
  }

  /**
   * The state without the listing times: it changes only when a read changed the figures. A cycle that only listed
   * again moves `listedAt` and nothing else, and is no reason to write the cache (review r1 nit). A saved `listedAt`
   * that is older than the real one only understates how far the figures reach.
   */
  contentKey(): string {
    return this.snapshot(false);
  }

  private snapshot(withListedAt: boolean): string {
    return JSON.stringify(Object.fromEntries([...this.repos].map(([repo, state]) => [repo, {
      coverSince: state.coverSince,
      newestSeen: state.newestSeen,
      private: state.private,
      ...(withListedAt ? { listedAt: state.listedAt } : {}),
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
    const v = value as { coverSince?: unknown; newestSeen?: unknown; private?: unknown; listedAt?: unknown; runs?: unknown };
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
      listedAt: typeof v.listedAt === 'number' ? v.listedAt : null,
    });
  }
  return out;
};
