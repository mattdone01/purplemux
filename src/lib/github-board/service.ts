import fs from 'fs/promises';
import path from 'path';
import { aedtTime } from '@/components/features/mission-control/board-model';
import { runGhApi } from '@/lib/gh-api';
import type { TGhResult } from '@/lib/gh-api';
import { GITHUB_OWNER_LOGIN_KEY, GITHUB_WATCH_REPOS_KEY, parseOwnerLogin, parseWatchedRepos } from '@/lib/github-board/config';
import { CONNECTIONS_PER_REQUEST, applyPages, endedOf, listFailures, mergeEnded, pageRequest, planEndedRead, storeFrom } from '@/lib/github-board/exact';
import type { TEndedStore } from '@/lib/github-board/exact';
import { GithubReadError, parseBoardAnswers, readableRepos } from '@/lib/github-board/parse';
import type { IGraphqlAnswer, TParsedBoard } from '@/lib/github-board/parse';
import { buildBoardQueries } from '@/lib/github-board/query';
import { readFleetConfig, valueOf, versionOf } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';
import type { IGithubBoard, IGithubBoardResponse, IGithubList, IGithubRepoBoard, IGithubSection } from '@/types/github-board';
import { serverHome } from '@/lib/homes';

// The GitHub board's poller and cache (MC-1). The server reads GitHub every 10 minutes through the shared `gh`
// runner, keeps the last good read in memory and in ~/.purplemux/github-board.json, and serves it with its age: a
// restart serves the last read at once, and a failed read keeps the last answer beside the reason it failed.
//
// Every request is paced (MC-1b review r3): after a request the next one waits at least as long as it took, so the
// board spends at most half of any stretch of time on GitHub's GraphQL API. GitHub's secondary limit is 60 s of
// GraphQL time per 60 s, on the account every agent's `gh` shares. The exact read (exact.ts) keeps what merged and
// closed in the last 30 days and reads only what is newer, so a read after the first is a few light requests.

const log = createLogger('github-board');

export const REFRESH_MS = 10 * 60_000;
/**
 * A read that failed for a reason other than a rate limit runs again this soon; each failure in a row doubles the
 * wait, up to REFRESH_MS (review r1, finding 2).
 */
export const FAILED_RETRY_MS = 2 * 60_000;

/** The wait after the n-th failed read in a row (n >= 1). */
export const failureBackoffMs = (failures: number): number => Math.min(REFRESH_MS, FAILED_RETRY_MS * 2 ** Math.max(0, failures - 1));

export interface IGithubConfig {
  watched: string[];
  ownerLogin: string;
  watchVersion: number;
}

export interface IGithubBoardDeps {
  runGraphql: (query: string) => Promise<TGhResult>;
  now: () => number;
  /** The pause between requests. */
  sleep: (ms: number) => Promise<void>;
  readConfig: () => Promise<IGithubConfig>;
  cacheFile: () => string;
}

export const readGithubConfig = async (): Promise<IGithubConfig> => {
  const state = await readFleetConfig();
  return {
    watched: parseWatchedRepos(valueOf(state, GITHUB_WATCH_REPOS_KEY)?.value),
    ownerLogin: parseOwnerLogin(valueOf(state, GITHUB_OWNER_LOGIN_KEY)?.value),
    watchVersion: versionOf(state, GITHUB_WATCH_REPOS_KEY),
  };
};

export const githubBoardFile = (): string => path.join(serverHome(), '.purplemux', 'github-board.json');

const defaultDeps: IGithubBoardDeps = {
  runGraphql: (query) => runGhApi(['api', 'graphql', '-f', `query=${query}`]),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
  readConfig: readGithubConfig,
  cacheFile: githubBoardFile,
};

interface ICache {
  /** 2 adds `ended`; a version 1 file is served, and the next read is a full one. */
  version: 1 | 2;
  readAt: number;
  ownerLogin: string;
  watched: string[];
  parsed: TParsedBoard;
  ended?: TEndedStore;
}

type TLastError = NonNullable<IGithubBoard['lastError']>;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const isCache = (v: unknown): v is ICache => isRecord(v) && (v.version === 1 || v.version === 2) && Number.isSafeInteger(v.readAt)
  && typeof v.ownerLogin === 'string' && Array.isArray(v.watched) && v.watched.every((r) => typeof r === 'string')
  && isRecord(v.parsed) && Array.isArray(v.parsed.repos) && Array.isArray(v.parsed.totalsExclude)
  && isRecord(v.parsed.waitingForMe) && isRecord(v.parsed.noActivity) && isRecord(v.parsed.daily);

/** A GraphQL answer from one run: the body of a success, or the body of a partial answer (gh exits 1 on any error). */
const answerOf = (result: TGhResult): { answer: IGraphqlAnswer } | { error: { code: string; message: string; retryAt: number | null } } => {
  const body = result.ok ? result.stdout : result.body;
  if (body !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
    }
    if (isRecord(parsed) && isRecord(parsed.data)) return { answer: { data: parsed.data, errors: Array.isArray(parsed.errors) ? parsed.errors : [] } };
    if (!result.ok && isRecord(parsed) && Array.isArray(parsed.errors) && isRecord(parsed.errors[0]) && typeof parsed.errors[0].message === 'string') {
      return { error: { code: result.code, message: parsed.errors[0].message, retryAt: result.retryAt ?? null } };
    }
    if (result.ok) return { error: { code: 'invalid-answer', message: 'GitHub answered with something that is not GraphQL JSON', retryAt: null } };
  }
  if (result.ok) return { error: { code: 'invalid-answer', message: 'GitHub sent no body', retryAt: null } };
  return { error: { code: result.code, message: result.message, retryAt: result.retryAt ?? null } };
};

const keep = (list: IGithubList, watched: Set<string>): IGithubList => {
  const rows = list.rows.filter((row) => watched.has(row.repo.toLowerCase()));
  return rows.length === list.rows.length ? list : { ...list, rows, total: list.truncated ? null : rows.length };
};

const keepSection = <T,>(sectionIn: IGithubSection<T>, fn: (data: T) => T): IGithubSection<T> =>
  (sectionIn.data === null ? sectionIn : { data: fn(sectionIn.data), reason: null });

export class GithubBoardService {
  private cache: ICache | null = null;
  private ended: TEndedStore = {};
  private lastError: TLastError | null = null;
  private nextReadAt: number | null = null;
  private inflight: Promise<void> | null = null;
  private failures = 0;

  constructor(private readonly deps: IGithubBoardDeps = defaultDeps) {}

  /** Read the cache file once at start; a file that is not a board is ignored. */
  async load(): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(this.deps.cacheFile(), 'utf-8'));
      if (isCache(parsed)) {
        this.cache = parsed;
        this.ended = storeFrom(parsed.ended);
        // A version 1 file holds sampled durations: serve it, and read at once so they last only one read (review r4).
        this.nextReadAt = parsed.version === 1 ? this.deps.now() : parsed.readAt + REFRESH_MS;
      } else {
        log.warn(`${this.deps.cacheFile()} is not a GitHub board; it is ignored until the next read replaces it`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`GitHub board cache unreadable: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** When the next read is due: now when no read is known. */
  dueAt(): number {
    return this.nextReadAt ?? this.deps.now();
  }

  /** A rate limit GitHub named and that has not passed: no read runs before it, whoever asks. */
  private heldUntil(): number | null {
    const error = this.lastError;
    return error?.code === 'rate-limited' && error.retryAt !== null && error.retryAt > this.deps.now() ? error.retryAt : null;
  }

  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.heldUntil() !== null) return Promise.resolve();
    this.inflight = this.read().finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /** The poller's read: only when due, so a read a watch change started does not run twice. */
  refreshIfDue(): Promise<void> {
    return this.dueAt() <= this.deps.now() ? this.refresh() : Promise.resolve();
  }

  /**
   * A read that sees the current watched list: after the one in flight (which read the old list), or now. A rate-limit
   * hold still holds it: the poller reads the new list when the hold ends.
   */
  readAgain(): Promise<void> {
    const running = this.inflight;
    return running ? running.then(() => this.refresh()) : this.refresh();
  }

  private async read(): Promise<void> {
    const started = this.deps.now();
    const fail = (error: { code: string; message: string; retryAt: number | null }) => {
      this.lastError = { ...error, at: started };
      this.failures += 1;
      this.nextReadAt = error.retryAt ?? started + failureBackoffMs(this.failures);
      log.warn(`GitHub board read failed (${error.code}): ${error.message}`);
    };
    let config: IGithubConfig;
    try {
      config = await this.deps.readConfig();
    } catch (err) {
      fail({ code: 'config-unreadable', message: err instanceof Error ? err.message : String(err), retryAt: null });
      return;
    }
    const { queries, plan } = buildBoardQueries({ repos: config.watched, ownerLogin: config.ownerLogin, now: started });
    const run = this.pacedRunner();
    const answers: IGraphqlAnswer[] = [];
    for (const query of queries) {
      const outcome = answerOf(await run.request(query));
      if ('error' in outcome) return fail(outcome.error);
      answers.push(outcome.answer);
    }
    let parsed: TParsedBoard;
    let ended: TEndedStore;
    try {
      const cursors = planEndedRead(readableRepos(answers, plan), this.ended, started);
      for (let open = cursors.filter((c) => !c.done); open.length; open = cursors.filter((c) => !c.done)) {
        const asked = open.slice(0, CONNECTIONS_PER_REQUEST);
        const outcome = answerOf(await run.request(pageRequest(asked)));
        if ('error' in outcome) {
          // Keep what finished, so the retry reads only what did not (review r4); it is saved with the next good read.
          this.ended = mergeEnded(this.ended, cursors, started, false);
          return fail(outcome.error);
        }
        applyPages(asked, outcome.answer);
      }
      ended = mergeEnded(this.ended, cursors, started, true);
      const failures = listFailures(cursors);
      parsed = parseBoardAnswers(answers, plan, (repo) => endedOf(ended, repo), (repo) => failures.get(repo.toLowerCase()) ?? null);
      log.info(`read GitHub: ${run.count()} requests, ${Math.round(run.spentMs() / 1000)} s of requests, `
        + `${Math.round((this.deps.now() - started) / 1000)} s in all; ${cursors.filter((c) => c.full).length} of ${cursors.length} lists read whole`
        + `${failures.size ? `; failed: ${[...failures.values()].join('; ')}` : ''}`);
    } catch (err) {
      if (err instanceof GithubReadError) return fail({ code: 'other', message: err.message, retryAt: null });
      throw err;
    }
    this.ended = ended;
    this.cache = { version: 2, readAt: started, ownerLogin: config.ownerLogin, watched: config.watched, parsed, ended };
    this.lastError = null;
    this.failures = 0;
    this.nextReadAt = started + REFRESH_MS;
    await this.write(this.cache);
  }

  /** One read's requests, in sequence: each after a pause at least as long as the request before it took. */
  private pacedRunner(): { request: (query: string) => Promise<TGhResult>; count: () => number; spentMs: () => number } {
    let last = 0;
    let count = 0;
    let spent = 0;
    return {
      request: async (query) => {
        if (count > 0 && last > 0) await this.deps.sleep(last);
        const t0 = this.deps.now();
        const result = await this.deps.runGraphql(query);
        last = Math.max(0, this.deps.now() - t0);
        count += 1;
        spent += last;
        return result;
      },
      count: () => count,
      spentMs: () => spent,
    };
  }

  private async write(cache: ICache): Promise<void> {
    const file = this.deps.cacheFile();
    const tmp = `${file}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(cache), { mode: 0o600 });
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      log.warn(`GitHub board cache write failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** The board for the current watched list, from the last read. */
  async board(): Promise<IGithubBoardResponse> {
    const config = await this.deps.readConfig();
    const now = this.deps.now();
    const cache = this.cache;
    const watchedSet = new Set(config.watched.map((r) => r.toLowerCase()));
    const cachedRepos = new Map((cache?.parsed.repos ?? []).map((r) => [r.repo.toLowerCase(), r]));
    const notRead = (repo: string): IGithubRepoBoard => ({
      repo, state: 'not-read', readAt: null, issuesEnabled: null, openIssues: null, openPrs: null, issuesInProgress: null, issuesInProgressAtLeast: false,
      windows: null, milestones: null, milestonesMore: 0,
      reason: cache ? `added after the last read (${aedtTime(cache.readAt)}); the next read includes it`
        : this.lastError ? `the read of GitHub failed: ${this.lastError.message}` : 'the first read of GitHub has not finished',
    });
    const repos = config.watched.map((repo) => cachedRepos.get(repo.toLowerCase()) ?? notRead(repo));
    const sameList = !!cache && cache.watched.length === config.watched.length
      && cache.watched.every((r) => watchedSet.has(r.toLowerCase()));
    const noData = (reason: string) => ({ data: null, reason });
    const before = cache ? null : (this.lastError ? `the read of GitHub failed: ${this.lastError.message}` : 'the first read of GitHub has not finished');
    let totalsReason: string | null = null;
    if (!cache) totalsReason = before;
    else if (!sameList) totalsReason = 'the watched list changed after the last read; totals return with the next read';
    else if (!cache.parsed.totals) totalsReason = 'no watched repository could be read';
    const board: IGithubBoard = {
      readAt: cache?.readAt ?? null,
      readAs: cache?.parsed.readAs ?? null,
      ownerLogin: config.ownerLogin,
      watched: config.watched,
      repos,
      totals: totalsReason === null ? cache!.parsed.totals : null,
      totalsReason,
      totalsExclude: repos.filter((r) => r.state !== 'data').map((r) => r.repo),
      readCovers: cache?.watched ?? [],
      waitingForMe: cache ? keepSection(cache.parsed.waitingForMe, (d) => ({ prs: keep(d.prs, watchedSet), issues: keep(d.issues, watchedSet) })) : noData(before!),
      noActivity: cache ? keepSection(cache.parsed.noActivity, (d) => keep(d, watchedSet)) : noData(before!),
      daily: cache ? cache.parsed.daily : noData(before!),
      lastError: this.lastError,
      nextReadAt: this.nextReadAt,
      servedAt: now,
    };
    return { board, watchVersion: config.watchVersion };
  }
}

// ─── one service and one poller per process ───────────────────────────────

const g = globalThis as unknown as { __ptGithubBoard?: { service: GithubBoardService; loaded: Promise<void> }; __ptGithubBoardPoller?: { timer: NodeJS.Timeout | null } };

export const getGithubBoardService = (): { service: GithubBoardService; loaded: Promise<void> } => {
  if (!g.__ptGithubBoard) {
    const service = new GithubBoardService();
    g.__ptGithubBoard = { service, loaded: service.load() };
  }
  return g.__ptGithubBoard;
};

/** Read when due, then whenever the service says the next read is due (10 min, sooner after a failure). */
export const startGithubBoardPoller = (): void => {
  if (g.__ptGithubBoardPoller) return;
  const state: { timer: NodeJS.Timeout | null } = { timer: null };
  g.__ptGithubBoardPoller = state;
  const { service, loaded } = getGithubBoardService();
  const schedule = () => {
    if (g.__ptGithubBoardPoller !== state) return;
    state.timer = setTimeout(tick, Math.max(1_000, service.dueAt() - Date.now()));
    state.timer.unref?.();
  };
  const tick = async () => {
    try {
      await service.refreshIfDue();
    } catch (err) {
      log.warn(`GitHub board read threw: ${err instanceof Error ? err.message : err}`);
    }
    schedule();
  };
  void loaded.then(schedule);
};

export const stopGithubBoardPoller = (): void => {
  const state = g.__ptGithubBoardPoller;
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  delete g.__ptGithubBoardPoller;
};
