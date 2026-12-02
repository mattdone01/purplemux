import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBoardQueries } from '@/lib/github-board/query';
import { FAILED_RETRY_MS, GithubBoardService, REFRESH_MS, failureBackoffMs } from '@/lib/github-board/service';
import type { IGithubBoardDeps } from '@/lib/github-board/service';
import type { TGhResult } from '@/lib/gh-api';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const NOW = Date.UTC(2026, 11, 1, 22, 45);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TM = 'NomuPay/treasury-management';
/** Search requests in one read of the two test repositories; the query tests pin the layout. */
const SEARCHES = buildBoardQueries({ repos: [TM, 'mattdone01/purplemux-mobile'], ownerLogin: 'mattdone01', now: NOW }).queries.length;
/** A read: the searches, then one page request for treasury-management's merged and closed lists (the other is refused). */
const BATCHES = SEARCHES + 1;

interface IPageItem { number: number; createdAt: number; endedAt: number; updatedAt: number }
/** The exact read's pages GitHub serves, by `repo|merged` or `repo|closed`, newest update first. */
let pages: Record<string, IPageItem[][]> = {};
/** Lists (`repo|merged`, `repo|closed`) whose pages GitHub answers with an error. */
let pageErrors = new Set<string>();
const iso = (ms: number) => new Date(ms).toISOString();
const isPage = (query: string) => /c\d+: repository\(/.test(query);
const pageCalls = (calls: string[][]) => calls.filter(([q]) => isPage(q)).length;

/** A GitHub that answers every alias in the query: counts 1, empty rows, a NOT_FOUND for the repositories in `refused`. */
const fakeGithub = (refused: string[] = []) => (query: string): TGhResult => {
  const data: Record<string, unknown> = {};
  const errors: unknown[] = [];
  if (query.includes('viewer { login }')) data.viewer = { login: 'mattdone-ai' };
  for (const m of query.matchAll(/(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)) {
    const repo = `${m[2]}/${m[3]}`;
    if (refused.includes(repo)) {
      data[m[1]] = null;
      errors.push({ type: 'NOT_FOUND', path: [m[1]], message: `Could not resolve to a Repository with the name '${repo}'.` });
    } else {
      data[m[1]] = { nameWithOwner: repo, issues: { totalCount: 5 }, pullRequests: { totalCount: 2 }, milestones: { totalCount: 0, nodes: [] } };
    }
  }
  for (const m of query.matchAll(/(\w+): search\(type: ISSUE, query: "(?:[^"\\]|\\.)*", first: (\d+)\)/g)) {
    data[m[1]] = m[2] === '0' ? { issueCount: 1 } : { issueCount: 0, nodes: [] };
  }
  for (const m of query.matchAll(/(c\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ (pullRequests|issues)\([^)]*?(?:after: "p(\d+)")?\)/g)) {
    const kind = m[4] === 'pullRequests' ? 'merged' : 'closed';
    if (pageErrors.has(`${m[2]}/${m[3]}|${kind}`)) {
      data[m[1]] = null;
      errors.push({ type: 'SERVICE_UNAVAILABLE', path: [m[1]], message: 'Something went wrong' });
      continue;
    }
    const list = pages[`${m[2]}/${m[3]}|${kind}`] ?? [];
    const index = m[5] ? Number(m[5]) : 0;
    const end = kind === 'merged' ? 'mergedAt' : 'closedAt';
    data[m[1]] = { [m[4]]: {
      pageInfo: { hasNextPage: index + 1 < list.length, endCursor: index + 1 < list.length ? `p${index + 1}` : null },
      nodes: (list[index] ?? []).map((i) => ({ number: i.number, createdAt: iso(i.createdAt), [end]: iso(i.endedAt), updatedAt: iso(i.updatedAt) })),
    } };
  }
  const body = JSON.stringify({ data, ...(errors.length ? { errors } : {}) });
  return errors.length ? { ok: false, code: 'http-404', message: 'gh: Could not resolve', body } : { ok: true, stdout: body };
};

describe('GithubBoardService', () => {
  let dir: string;
  let now: number;
  let config: { watched: string[]; ownerLogin: string; watchVersion: number };
  let run: ReturnType<typeof vi.fn<(query: string) => Promise<TGhResult>>>;
  let deps: IGithubBoardDeps;
  let sleeps: number[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-gh-board-'));
    now = NOW;
    config = { watched: ['NomuPay/treasury-management', 'mattdone01/purplemux-mobile'], ownerLogin: 'mattdone01', watchVersion: 0 };
    run = vi.fn<(query: string) => Promise<TGhResult>>(async (query: string) => fakeGithub(['mattdone01/purplemux-mobile'])(query));
    sleeps = [];
    pages = {};
    pageErrors = new Set();
    deps = {
      runGraphql: run, now: () => now, readConfig: async () => config, cacheFile: () => path.join(dir, 'github-board.json'),
      sleep: async (ms) => { sleeps.push(ms); now += ms; },
    };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('before any read: every repository is "not read yet" and no figure is served', async () => {
    const service = new GithubBoardService(deps);
    const { board } = await service.board();
    expect(board.readAt).toBeNull();
    expect(board.repos.map((r) => [r.repo, r.state, r.reason])).toEqual([
      ['NomuPay/treasury-management', 'not-read', 'the first read of GitHub has not finished'],
      ['mattdone01/purplemux-mobile', 'not-read', 'the first read of GitHub has not finished'],
    ]);
    expect(board.totals).toBeNull();
    expect(board.waitingForMe.data).toBeNull();
  });

  it('a read runs the batches in order, serves the figures with readAt, and writes the cache file', async () => {
    const service = new GithubBoardService(deps);
    await service.refresh();
    expect(SEARCHES).toBe(3);
    expect(run).toHaveBeenCalledTimes(BATCHES);
    expect(pageCalls(run.mock.calls)).toBe(1);
    const { board, watchVersion } = await service.board();
    expect(watchVersion).toBe(0);
    expect(board).toMatchObject({ readAt: NOW, readAs: 'mattdone-ai', ownerLogin: 'mattdone01', lastError: null, nextReadAt: NOW + REFRESH_MS, servedAt: NOW });
    expect(board.repos[0]).toMatchObject({ state: 'data', openIssues: 5 });
    expect(board.repos[1]).toMatchObject({ state: 'refused' });
    expect(board.totalsExclude).toEqual(['mattdone01/purplemux-mobile']);
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'github-board.json'), 'utf-8'));
    expect(file).toMatchObject({ version: 2, readAt: NOW, watched: config.watched, ended: { 'nomupay/treasury-management': { merged: { items: [], fullReadAt: NOW } } } });
  });

  it('a restart serves the last read from the file with its age, and reads again when it is due', async () => {
    await new GithubBoardService(deps).refresh();
    now = NOW + 4 * MIN;
    const restarted = new GithubBoardService(deps);
    await restarted.load();
    const { board } = await restarted.board();
    expect(board).toMatchObject({ readAt: NOW, servedAt: NOW + 4 * MIN, nextReadAt: NOW + REFRESH_MS });
    expect(board.repos[0].state).toBe('data');
    expect(restarted.dueAt()).toBe(NOW + REFRESH_MS);
  });

  it('a cache file that is not a board is ignored, never served', async () => {
    fs.writeFileSync(path.join(dir, 'github-board.json'), '{"version":1,"readAt":"yesterday"}');
    const service = new GithubBoardService(deps);
    await service.load();
    expect((await service.board()).board.readAt).toBeNull();
    expect(service.dueAt()).toBe(NOW);
  });

  it('a failed read keeps the last answer and says why; it retries sooner', async () => {
    const service = new GithubBoardService(deps);
    await service.refresh();
    now = NOW + REFRESH_MS;
    run.mockResolvedValueOnce({ ok: false, code: 'timeout', message: 'gh timed out' });
    await service.refresh();
    const { board } = await service.board();
    expect(board.readAt).toBe(NOW);
    expect(board.repos[0].state).toBe('data');
    expect(board.lastError).toEqual({ code: 'timeout', message: 'gh timed out', at: NOW + REFRESH_MS, retryAt: null });
    expect(board.nextReadAt).toBe(NOW + REFRESH_MS + FAILED_RETRY_MS);
  });

  it('a rate limit waits for the time GitHub names', async () => {
    const service = new GithubBoardService(deps);
    run.mockResolvedValueOnce({ ok: false, code: 'rate-limited', message: 'API rate limit exceeded', retryAt: NOW + 30 * MIN });
    await service.refresh();
    const { board } = await service.board();
    expect(board.lastError).toMatchObject({ code: 'rate-limited', retryAt: NOW + 30 * MIN });
    expect(board.nextReadAt).toBe(NOW + 30 * MIN);
    expect(board.repos[0]).toMatchObject({ state: 'not-read', reason: 'the read of GitHub failed: API rate limit exceeded' });
  });

  it('a body that is not JSON, or a read error with no alias, fails the read', async () => {
    const service = new GithubBoardService(deps);
    run.mockResolvedValueOnce({ ok: true, stdout: '<html>' });
    await service.refresh();
    expect((await service.board()).board.lastError).toMatchObject({ code: 'invalid-answer' });
    run.mockResolvedValueOnce({ ok: false, code: 'other', message: 'gh: Parse error', body: '{"errors":[{"message":"Parse error on \\"}\\""}]}' });
    await service.refresh();
    expect((await service.board()).board.lastError).toMatchObject({ code: 'other', message: 'Parse error on "}"' });
  });

  it('a repository added after the read is "not read yet" and the totals wait for the next read', async () => {
    const service = new GithubBoardService(deps);
    await service.refresh();
    config = { ...config, watched: [...config.watched, 'mattdone01/purplemux'], watchVersion: 1 };
    const { board } = await service.board();
    expect(board.repos[2]).toMatchObject({ repo: 'mattdone01/purplemux', state: 'not-read' });
    expect(board.repos[2].reason).toMatch(/^added after the last read \(.* AEDT\); the next read includes it$/);
    expect(board.totals).toBeNull();
    expect(board.totalsReason).toMatch(/^the watched list changed after the last read; totals return with the next read$/);
  });

  it('a removed repository leaves the board and its rows leave the lists', async () => {
    run.mockImplementation(async (query: string) => {
      const result = fakeGithub(['mattdone01/purplemux-mobile'])(query);
      const text = result.ok ? result.stdout : result.body!;
      const parsed = JSON.parse(text) as { data: Record<string, unknown> };
      if (parsed.data.w_idle) parsed.data.w_idle = { issueCount: 1, nodes: [{ __typename: 'PullRequest', number: 7, title: 'Old', url: 'https://github.com/NomuPay/treasury-management/pull/7', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z', repository: { nameWithOwner: 'NomuPay/treasury-management' } }] };
      return result.ok ? { ...result, stdout: JSON.stringify(parsed) } : { ...result, body: JSON.stringify(parsed) };
    });
    const service = new GithubBoardService(deps);
    await service.refresh();
    expect((await service.board()).board.noActivity.data!.rows).toHaveLength(1);
    config = { ...config, watched: ['mattdone01/purplemux-mobile'] };
    const { board } = await service.board();
    expect(board.repos.map((r) => r.repo)).toEqual(['mattdone01/purplemux-mobile']);
    expect(board.noActivity.data!.rows).toEqual([]);
  });

  it('a rate limit holds every read until GitHub\'s time, the read a watch change asks for included (review r1, finding 2)', async () => {
    const service = new GithubBoardService(deps);
    run.mockResolvedValueOnce({ ok: false, code: 'rate-limited', message: 'API rate limit exceeded', retryAt: NOW + 30 * MIN });
    await service.refresh();
    expect(run).toHaveBeenCalledTimes(1);
    now = NOW + 5 * MIN;
    await service.readAgain();
    await service.refresh();
    expect(run).toHaveBeenCalledTimes(1);
    now = NOW + 30 * MIN + 1;
    await service.readAgain();
    expect(run).toHaveBeenCalledTimes(1 + BATCHES);
    expect((await service.board()).board.lastError).toBeNull();
  });

  it('the poller reads only when due, so the read a watch change ran is not run again at the old due time', async () => {
    const service = new GithubBoardService(deps);
    await service.refreshIfDue();
    expect(run).toHaveBeenCalledTimes(BATCHES);
    now = NOW + 3 * MIN;
    await service.readAgain();
    expect(run).toHaveBeenCalledTimes(2 * BATCHES);
    now = NOW + REFRESH_MS;
    await service.refreshIfDue();
    expect(run).toHaveBeenCalledTimes(2 * BATCHES);
    now = NOW + 3 * MIN + REFRESH_MS;
    await service.refreshIfDue();
    expect(run).toHaveBeenCalledTimes(3 * BATCHES);
  });

  it('failures in a row back off: 2, 4, 8 min, then at most the 10 min read interval; a good read resets it', async () => {
    expect([1, 2, 3, 4, 9].map(failureBackoffMs)).toEqual([2 * MIN, 4 * MIN, 8 * MIN, REFRESH_MS, REFRESH_MS]);
    const service = new GithubBoardService(deps);
    run.mockResolvedValue({ ok: false, code: 'timeout', message: 'gh timed out' });
    await service.refresh();
    expect(service.dueAt()).toBe(NOW + 2 * MIN);
    now = NOW + 2 * MIN;
    await service.refresh();
    expect(service.dueAt()).toBe(NOW + 6 * MIN);
    run.mockImplementation(async (query: string) => fakeGithub(['mattdone01/purplemux-mobile'])(query));
    now = NOW + 6 * MIN;
    await service.refresh();
    expect(service.dueAt()).toBe(NOW + 6 * MIN + REFRESH_MS);
    run.mockResolvedValueOnce({ ok: false, code: 'timeout', message: 'gh timed out' });
    now = NOW + 6 * MIN + REFRESH_MS;
    await service.refresh();
    expect(service.dueAt()).toBe(now + 2 * MIN);
  });

  it('one read at a time: a second refresh while one runs joins it', async () => {
    const service = new GithubBoardService(deps);
    await Promise.all([service.refresh(), service.refresh()]);
    expect(run).toHaveBeenCalledTimes(BATCHES);
  });

  describe('the exact read (MC-1b review r3)', () => {
    const merged = (number: number, endedAgo: number, took: number, updatedAt = NOW - endedAgo): IPageItem =>
      ({ number, createdAt: NOW - endedAgo - took, endedAt: NOW - endedAgo, updatedAt });
    const monthOf = async (service: GithubBoardService) => (await service.board()).board.repos[0].windows!.find((w) => w.window === '30d')!;

    beforeEach(() => {
      pages = { [`${TM}|merged`]: [[merged(1, HOUR, 10 * MIN), merged(2, 2 * HOUR, 20 * MIN)], [merged(3, 5 * DAY, 30 * MIN), merged(4, 6 * DAY, 40 * MIN)]] };
    });

    it('the first read pages every list whole: the counts and the durations are exact', async () => {
      const service = new GithubBoardService(deps);
      await service.refresh();
      expect(pageCalls(run.mock.calls)).toBe(2);
      expect(await monthOf(service)).toMatchObject({ prsMerged: 4, timeToMerge: { count: 4, medianMs: 20 * MIN, p90Ms: 40 * MIN } });
    });

    it('a later read pages only what is newer, and a pull request updated again replaces itself: no double count', async () => {
      const service = new GithubBoardService(deps);
      await service.refresh();
      const before = pageCalls(run.mock.calls);
      now = NOW + REFRESH_MS;
      // Number 5 merged since; number 2 got a comment after its merge; number 1 is older than the newest update held.
      pages[`${TM}|merged`] = [[merged(5, -5 * MIN, 50 * MIN), merged(2, 2 * HOUR, 20 * MIN, NOW + 6 * MIN), merged(1, HOUR, 10 * MIN, NOW - 3 * HOUR)],
        [merged(3, 5 * DAY, 30 * MIN), merged(4, 6 * DAY, 40 * MIN)]];
      await service.refresh();
      expect(pageCalls(run.mock.calls) - before).toBe(1);
      expect(await monthOf(service)).toMatchObject({ prsMerged: 5, timeToMerge: { count: 5, medianMs: 30 * MIN, p90Ms: 50 * MIN } });
    });

    it('a restart reads the held lists from the cache file, so its next read is incremental too', async () => {
      await new GithubBoardService(deps).refresh();
      now = NOW + REFRESH_MS;
      const restarted = new GithubBoardService(deps);
      await restarted.load();
      run.mockClear();
      await restarted.refresh();
      expect(pageCalls(run.mock.calls)).toBe(1);
      expect((await monthOf(restarted)).prsMerged).toBe(4);
    });

    it('a cache file from before the exact read (version 1) is served, and the next read pages every list whole', async () => {
      await new GithubBoardService(deps).refresh();
      const file = path.join(dir, 'github-board.json');
      const v1 = JSON.parse(fs.readFileSync(file, 'utf-8'));
      delete v1.ended;
      fs.writeFileSync(file, JSON.stringify({ ...v1, version: 1 }));
      const restarted = new GithubBoardService(deps);
      await restarted.load();
      expect((await restarted.board()).board.readAt).toBe(NOW);
      run.mockClear();
      now = NOW + REFRESH_MS;
      await restarted.refresh();
      expect(pageCalls(run.mock.calls)).toBe(2);
    });

    it('pacing: after each request the next waits at least as long as it took, so GitHub time is at most half the read', async () => {
      const took: number[] = [];
      run.mockImplementation(async (query: string) => {
        const ms = 1_000 + 700 * took.length;
        took.push(ms);
        now += ms;
        return fakeGithub(['mattdone01/purplemux-mobile'])(query);
      });
      const service = new GithubBoardService(deps);
      await service.refresh();
      expect(took).toHaveLength(SEARCHES + 2);
      expect(sleeps).toEqual(took.slice(0, -1));
      const wall = now - NOW;
      expect(took.reduce((a, b) => a + b, 0)).toBe(wall - sleeps.reduce((a, b) => a + b, 0));
      expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(took.reduce((a, b) => a + b, 0) - took[took.length - 1]);
    });

    it('a rate limit on a page holds the read, keeps the last board, and commits nothing of the pages read', async () => {
      const service = new GithubBoardService(deps);
      await service.refresh();
      now = NOW + REFRESH_MS;
      pages[`${TM}|merged`] = [[merged(5, -5 * MIN, 50 * MIN), merged(1, HOUR, 10 * MIN, NOW - 3 * HOUR)]];
      run.mockImplementation(async (query: string) => (isPage(query)
        ? { ok: false, code: 'rate-limited', message: 'API rate limit exceeded', retryAt: NOW + REFRESH_MS + 30 * MIN }
        : fakeGithub(['mattdone01/purplemux-mobile'])(query)));
      await service.refresh();
      const { board } = await service.board();
      expect(board).toMatchObject({ readAt: NOW, lastError: { code: 'rate-limited' }, nextReadAt: NOW + REFRESH_MS + 30 * MIN });
      expect((await monthOf(service)).prsMerged).toBe(4);
    });

    it('a page GitHub cannot answer fails that repository with the reason, not the read (review r4)', async () => {
      const service = new GithubBoardService(deps);
      await service.refresh();
      now = NOW + REFRESH_MS;
      run.mockImplementation(async (query: string) => (isPage(query)
        ? { ok: true, stdout: JSON.stringify({ data: { c0: null, c1: null }, errors: [{ path: ['c0'], message: 'Something went wrong' }] }) }
        : fakeGithub(['mattdone01/purplemux-mobile'])(query)));
      await service.refresh();
      const { board } = await service.board();
      expect(board.lastError).toBeNull();
      expect(board.readAt).toBe(NOW + REFRESH_MS);
      expect(board.repos[0]).toMatchObject({ state: 'failed', reason: 'GitHub could not answer the merged pull requests of NomuPay/treasury-management: Something went wrong' });
      expect(board.totals).toBeNull();
    });

    it('a version 1 cache file is read again at once, not after 10 minutes (review r4)', async () => {
      await new GithubBoardService(deps).refresh();
      const file = path.join(dir, 'github-board.json');
      const v1 = JSON.parse(fs.readFileSync(file, 'utf-8'));
      delete v1.ended;
      fs.writeFileSync(file, JSON.stringify({ ...v1, version: 1 }));
      now = NOW + MIN;
      const restarted = new GithubBoardService(deps);
      await restarted.load();
      expect(restarted.dueAt()).toBe(NOW + MIN);
      run.mockClear();
      await restarted.refreshIfDue();
      expect(pageCalls(run.mock.calls)).toBe(2);
    });

    it('one list failing fails only its repository, with the reason; the others are served, and the read is good (review r4)', async () => {
      config = { ...config, watched: [TM, 'NomuPay/engineering', 'mattdone01/purplemux-mobile'] };
      pages['NomuPay/engineering|merged'] = [[merged(11, HOUR, 5 * MIN)]];
      pageErrors.add(`${TM}|merged`);
      const service = new GithubBoardService(deps);
      await service.refresh();
      const { board } = await service.board();
      expect(board.lastError).toBeNull();
      expect(board.repos.map((r) => [r.repo, r.state])).toEqual([[TM, 'failed'], ['NomuPay/engineering', 'data'], ['mattdone01/purplemux-mobile', 'refused']]);
      expect(board.repos[0].reason).toBe(`GitHub could not answer the merged pull requests of ${TM}: Something went wrong`);
      expect(board.totalsExclude).toEqual([TM, 'mattdone01/purplemux-mobile']);
      expect(board.totals!.find((w) => w.window === '30d')).toMatchObject({ prsMerged: 1 });
      expect(board.nextReadAt).toBe(NOW + REFRESH_MS);
      // The next read pages the failed list whole, and the lists that read only past what they hold.
      pageErrors.clear();
      now = NOW + REFRESH_MS;
      await service.refresh();
      const file = JSON.parse(fs.readFileSync(path.join(dir, 'github-board.json'), 'utf-8'));
      expect(file.ended['nomupay/treasury-management'].merged.fullReadAt).toBe(NOW + REFRESH_MS);
      expect(file.ended['nomupay/engineering'].merged.fullReadAt).toBe(NOW);
      expect((await monthOf(service)).prsMerged).toBe(4);
    });

    it('a request that fails mid-read keeps the lists that finished: the retry does not page them whole again (review r4)', async () => {
      config = { ...config, watched: [TM, 'NomuPay/engineering', 'mattdone01/purplemux-mobile'] };
      pages['NomuPay/engineering|merged'] = [[merged(11, HOUR, 5 * MIN)]];
      pages['NomuPay/engineering|closed'] = [[merged(21, HOUR, 10 * MIN)]];
      let timedOut = false;
      run.mockImplementation(async (query: string) => {
        // The request for treasury-management's second merged page times out, once; the other lists finished.
        if (isPage(query) && query.includes('after: "p1"') && !timedOut) {
          timedOut = true;
          return { ok: false, code: 'timeout', message: 'gh timed out' };
        }
        return fakeGithub(['mattdone01/purplemux-mobile'])(query);
      });
      const service = new GithubBoardService(deps);
      await service.refresh();
      expect((await service.board()).board.lastError).toMatchObject({ code: 'timeout' });
      now = NOW + FAILED_RETRY_MS;
      await service.refresh();
      const file = JSON.parse(fs.readFileSync(path.join(dir, 'github-board.json'), 'utf-8'));
      expect(file.ended['nomupay/engineering'].merged.fullReadAt).toBe(NOW);
      expect(file.ended['nomupay/engineering'].closed.fullReadAt).toBe(NOW);
      expect(file.ended['nomupay/treasury-management'].merged.fullReadAt).toBe(NOW + FAILED_RETRY_MS);
      expect((await monthOf(service)).prsMerged).toBe(4);
    });
  });
});
