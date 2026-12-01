import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAILED_RETRY_MS, GithubBoardService, REFRESH_MS } from '@/lib/github-board/service';
import type { IGithubBoardDeps } from '@/lib/github-board/service';
import type { TGhResult } from '@/lib/gh-api';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const NOW = Date.UTC(2026, 11, 1, 22, 45);
const MIN = 60_000;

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
  const body = JSON.stringify({ data, ...(errors.length ? { errors } : {}) });
  return errors.length ? { ok: false, code: 'http-404', message: 'gh: Could not resolve', body } : { ok: true, stdout: body };
};

describe('GithubBoardService', () => {
  let dir: string;
  let now: number;
  let config: { watched: string[]; ownerLogin: string; watchVersion: number };
  let run: ReturnType<typeof vi.fn<(query: string) => Promise<TGhResult>>>;
  let deps: IGithubBoardDeps;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-gh-board-'));
    now = NOW;
    config = { watched: ['NomuPay/treasury-management', 'mattdone01/purplemux-mobile'], ownerLogin: 'mattdone01', watchVersion: 0 };
    run = vi.fn<(query: string) => Promise<TGhResult>>(async (query: string) => fakeGithub(['mattdone01/purplemux-mobile'])(query));
    deps = { runGraphql: run, now: () => now, readConfig: async () => config, cacheFile: () => path.join(dir, 'github-board.json') };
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
    expect(run).toHaveBeenCalledTimes(3);
    const { board, watchVersion } = await service.board();
    expect(watchVersion).toBe(0);
    expect(board).toMatchObject({ readAt: NOW, readAs: 'mattdone-ai', ownerLogin: 'mattdone01', lastError: null, nextReadAt: NOW + REFRESH_MS, servedAt: NOW });
    expect(board.repos[0]).toMatchObject({ state: 'data', openIssues: 5 });
    expect(board.repos[1]).toMatchObject({ state: 'refused' });
    expect(board.totalsExclude).toEqual(['mattdone01/purplemux-mobile']);
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'github-board.json'), 'utf-8'));
    expect(file).toMatchObject({ version: 1, readAt: NOW, watched: config.watched });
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

  it('one read at a time: a second refresh while one runs joins it', async () => {
    const service = new GithubBoardService(deps);
    await Promise.all([service.refresh(), service.refresh()]);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
