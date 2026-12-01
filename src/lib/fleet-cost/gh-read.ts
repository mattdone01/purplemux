import type { IFleetCostConfig } from '@/lib/fleet-cost/config';
import type { IGhJob } from '@/lib/fleet-cost/estimate';
import type { IGhRate, TGhResult } from '@/lib/gh-api';
import type { IGhRepoRow } from '@/types/fleet-cost';

// GitHub Actions job minutes for the watched repos (MC-2). One repo lists ~2,500 runs a week, and each run's jobs are
// one more call, so the reader is incremental: it lists new runs each cycle, walks back one page toward 7 days, reads
// the jobs of a completed run once and keeps them (a completed run never changes), and re-reads only the runs still
// active. It spends from the shared agent account's REST budget, so it stops back-filling below RATE_FLOOR.

const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
const PAGE = 100;
/** New runs are listed from this long before the newest one seen: a run can appear late in the list. */
const RELIST_OVERLAP_MS = 10 * 60_000;
/** Completed runs whose jobs are read per cycle, across all repos. */
export const JOB_READS_PER_CYCLE = 30;
/** Below this many REST calls left, the reader reads no back-fill: the watches need the budget. */
export const RATE_FLOOR = 1_500;
const MAX_JOB_PAGES = 3;
const ACTIVE_STATUSES = ['in_progress', 'queued', 'waiting', 'pending', 'requested'] as const;

export interface IGhRun {
  id: number;
  createdAt: number;
  status: string;
  /** null: not read yet. */
  jobs: IGhJob[] | null;
}

export interface IGhRepoState {
  runs: Map<number, IGhRun>;
  /** The oldest creation time listed; the back-fill walks from here toward 7 days back. */
  listedSince: number | null;
  listComplete: boolean;
  newestSeen: number | null;
  read: { state: 'read'; at: number } | { state: 'refused' | 'failed'; reason: string; at: number } | null;
}

export interface IGhReaderDeps {
  gh: (args: string[]) => Promise<TGhResult>;
  now: () => number;
}

const emptyRepo = (): IGhRepoState => ({ runs: new Map(), listedSince: null, listComplete: false, newestSeen: null, read: null });

const ms = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const n = Date.parse(value);
  return Number.isFinite(n) ? n : null;
};

const iso = (n: number): string => new Date(n).toISOString().replace(/\.\d{3}Z$/, 'Z');

interface IRunsBody { total_count?: number; workflow_runs?: Array<{ id?: unknown; created_at?: unknown; status?: unknown }> }
interface IJobsBody { total_count?: number; jobs?: Array<{ labels?: unknown; status?: unknown; created_at?: unknown; started_at?: unknown; completed_at?: unknown }> }

export const parseRuns = (body: string): Array<{ id: number; createdAt: number; status: string }> => {
  const parsed = JSON.parse(body) as IRunsBody;
  if (!Array.isArray(parsed?.workflow_runs)) throw new Error('runs answer without workflow_runs');
  return parsed.workflow_runs.flatMap((run) => {
    const createdAt = ms(run.created_at);
    return typeof run.id === 'number' && createdAt !== null ? [{ id: run.id, createdAt, status: String(run.status ?? 'unknown') }] : [];
  });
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
    })),
  };
};

class GhReadFailure extends Error {
  constructor(readonly refused: boolean, message: string) {
    super(message);
  }
}

const describeFailure = (result: Extract<TGhResult, { ok: false }>): GhReadFailure => {
  switch (result.code) {
    case 'http-404': return new GhReadFailure(true, 'not readable by the agent account (HTTP 404)');
    case 'http-403': return new GhReadFailure(true, `refused for the agent account (HTTP 403): ${result.message}`);
    case 'auth': return new GhReadFailure(true, `gh is not signed in: ${result.message}`);
    case 'rate-limited': return new GhReadFailure(false, `rate limited until ${result.retryAt ? iso(result.retryAt) : 'unknown'}`);
    case 'timeout': return new GhReadFailure(false, 'gh did not answer in time');
    case 'gh-missing': return new GhReadFailure(false, 'the gh CLI is not installed on this host');
    default: return new GhReadFailure(false, result.message);
  }
};

export class GhActionsReader {
  private readonly repos = new Map<string, IGhRepoState>();
  private rate: IGhRate | null = null;

  constructor(private readonly deps: IGhReaderDeps) {}

  /** The state as kept, for the persisted cache and the tests. */
  stateOf(repo: string): IGhRepoState | undefined {
    return this.repos.get(repo);
  }

  restore(repo: string, state: IGhRepoState): void {
    this.repos.set(repo, { ...state, read: null });
  }

  private async call(path: string, params: Record<string, string>): Promise<string> {
    const args = ['api', '-X', 'GET', path, ...Object.entries(params).flatMap(([key, value]) => ['-f', `${key}=${value}`])];
    const result = await this.deps.gh(args);
    if (result.rate) this.rate = result.rate;
    if (!result.ok) throw describeFailure(result);
    return result.stdout;
  }

  private lowBudget(): boolean {
    return this.rate !== null && this.rate.remaining < RATE_FLOOR;
  }

  private remember(state: IGhRepoState, runs: Array<{ id: number; createdAt: number; status: string }>): void {
    for (const run of runs) {
      const known = state.runs.get(run.id);
      if (known && known.status === 'completed') continue;
      // A run that changed status since its jobs were read is read again.
      const jobs = known && known.status === run.status ? known.jobs : null;
      state.runs.set(run.id, { id: run.id, createdAt: run.createdAt, status: run.status, jobs });
      if (state.newestSeen === null || run.createdAt > state.newestSeen) state.newestSeen = run.createdAt;
    }
  }

  private async readJobs(repo: string, run: IGhRun): Promise<void> {
    const jobs: IGhJob[] = [];
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const read = parseJobs(await this.call(`repos/${repo}/actions/runs/${run.id}/jobs`, { per_page: String(PAGE), page: String(page), filter: 'latest' }), run.id);
      jobs.push(...read.jobs);
      if (jobs.length >= read.total || read.jobs.length < PAGE) break;
    }
    run.jobs = jobs;
  }

  /** One cycle for one repo; `jobBudget` is shared across repos and returns what is left. */
  private async refreshRepo(repo: string, jobBudget: number): Promise<number> {
    const state = this.repos.get(repo) ?? emptyRepo();
    this.repos.set(repo, state);
    const now = this.deps.now();
    const weekStart = now - WEEK_MS;
    let budget = jobBudget;
    try {
      // 1. New runs since the newest seen (the first cycle: the newest page).
      const since = state.newestSeen === null ? weekStart : Math.max(weekStart, state.newestSeen - RELIST_OVERLAP_MS);
      const fresh = parseRuns(await this.call(`repos/${repo}/actions/runs`, { per_page: String(PAGE), created: `>=${iso(since)}` }));
      this.remember(state, fresh);
      if (state.listedSince === null) {
        state.listedSince = fresh.length ? Math.min(...fresh.map((run) => run.createdAt)) : weekStart;
        state.listComplete = fresh.length < PAGE;
      }
      // 2. The runs active now, whatever their age, so a run that ended is read once more.
      const activeIds = new Set<number>();
      for (const status of ['in_progress', 'queued'] as const) {
        const runs = parseRuns(await this.call(`repos/${repo}/actions/runs`, { per_page: String(PAGE), status }));
        runs.forEach((run) => activeIds.add(run.id));
        this.remember(state, runs);
      }
      for (const run of state.runs.values()) {
        const wasActive = (ACTIVE_STATUSES as readonly string[]).includes(run.status);
        if (wasActive && !activeIds.has(run.id)) {
          run.status = 'completed';
          run.jobs = null;
        }
      }
      // 3. Back-fill one page toward 7 days back.
      if (!state.listComplete && state.listedSince !== null && !this.lowBudget()) {
        const page = parseRuns(await this.call(`repos/${repo}/actions/runs`, {
          per_page: String(PAGE), created: `${iso(weekStart)}..${iso(state.listedSince)}`,
        }));
        this.remember(state, page);
        const oldest = page.length ? Math.min(...page.map((run) => run.createdAt)) : weekStart;
        // A full page whose oldest run is the cursor itself would list the same second again: step past it.
        state.listedSince = oldest >= state.listedSince ? state.listedSince - 1_000 : oldest;
        if (page.length < PAGE || state.listedSince <= weekStart) state.listComplete = true;
      }
      // 4. Jobs: every active run each cycle; completed runs not read yet, newest first, within the budget.
      for (const run of state.runs.values()) {
        if ((ACTIVE_STATUSES as readonly string[]).includes(run.status)) await this.readJobs(repo, run);
      }
      const unread = [...state.runs.values()].filter((run) => run.jobs === null && run.status === 'completed' && run.createdAt >= weekStart)
        .sort((a, b) => b.createdAt - a.createdAt);
      for (const run of unread) {
        if (budget <= 0 || this.lowBudget()) break;
        await this.readJobs(repo, run);
        budget -= 1;
      }
      for (const [id, run] of state.runs) if (run.createdAt < weekStart - DAY_MS) state.runs.delete(id);
      state.read = { state: 'read', at: this.deps.now() };
    } catch (err) {
      const failure = err instanceof GhReadFailure ? err : new GhReadFailure(false, `answer not readable: ${(err as Error).message}`);
      state.read = { state: failure.refused ? 'refused' : 'failed', reason: failure.message, at: this.deps.now() };
    }
    return budget;
  }

  async refresh(config: IFleetCostConfig): Promise<void> {
    for (const known of [...this.repos.keys()]) if (!config.ghRepos.includes(known)) this.repos.delete(known);
    let budget = JOB_READS_PER_CYCLE;
    for (const repo of config.ghRepos) budget = await this.refreshRepo(repo, budget);
  }

  /** The rows of every watched repo, and the jobs of the repos that read. */
  view(config: IFleetCostConfig): { repos: IGhRepoRow[]; jobs: IGhJob[] } {
    const weekStart = this.deps.now() - WEEK_MS;
    const repos: IGhRepoRow[] = [];
    const jobs: IGhJob[] = [];
    for (const repo of config.ghRepos) {
      const state = this.repos.get(repo);
      const read = state?.read ?? null;
      const runs = state ? [...state.runs.values()].filter((run) => run.createdAt >= weekStart) : [];
      repos.push({
        repo,
        state: read === null ? 'failed' : read.state,
        reason: read === null ? 'not read yet' : read.state === 'read' ? null : read.reason,
        readAt: read?.at ?? null,
        runs7d: runs.length,
        runsWithJobs7d: runs.filter((run) => run.jobs !== null).length,
        listedSince: state?.listedSince ?? null,
        listComplete: state?.listComplete ?? false,
      });
      if (read?.state === 'read' && state) for (const run of state.runs.values()) jobs.push(...(run.jobs ?? []));
    }
    return { repos, jobs };
  }

  /** What the cache file keeps: completed runs with their jobs, per repo. */
  serialize(): Record<string, { listedSince: number | null; listComplete: boolean; newestSeen: number | null; runs: IGhRun[] }> {
    return Object.fromEntries([...this.repos].map(([repo, state]) => [repo, {
      listedSince: state.listedSince,
      listComplete: state.listComplete,
      newestSeen: state.newestSeen,
      runs: [...state.runs.values()].filter((run) => run.status === 'completed' && run.jobs !== null),
    }]));
  }
}

/** A cache file's body back into repo states; anything malformed is dropped, never half-read. */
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
    const v = value as { listedSince?: unknown; listComplete?: unknown; newestSeen?: unknown; runs?: unknown };
    if (!Array.isArray(v?.runs)) continue;
    const runs = new Map<number, IGhRun>();
    for (const run of v.runs as IGhRun[]) {
      if (typeof run?.id === 'number' && typeof run.createdAt === 'number' && Array.isArray(run.jobs)) runs.set(run.id, { ...run, status: 'completed' });
    }
    out.set(repo, {
      runs,
      listedSince: typeof v.listedSince === 'number' ? v.listedSince : null,
      listComplete: v.listComplete === true,
      newestSeen: typeof v.newestSeen === 'number' ? v.newestSeen : null,
      read: null,
    });
  }
  return out;
};
