import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IGithubBoardResponse } from '@/types/github-board';
import { callRoute, drainRouteLocks, resetRouteGlobals, writeFixture } from './leases-harness';
import { setAuthCredentials } from '@/lib/auth-secret-holder';

// The GitHub board routes (MC-1) against the real fleet-config store, the real token checks and a signed session.
// gh never runs: the runner answers "gh not installed", so a read fails the way a host without gh would.

const mockHome = vi.hoisted(() => ({ value: '' }));
const ghCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('@/lib/gh-api', () => ({
  runGhApi: async () => {
    ghCalls.count += 1;
    return { ok: false, code: 'gh-missing', message: 'gh is not installed' };
  },
}));
vi.mock('@/lib/tmux', () => ({
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));

type THandler = Parameters<typeof callRoute>[0];

describe('GitHub board routes', () => {
  let cookie: string;
  let admin: string;
  let missionRoute: THandler;
  let cliRoute: THandler;
  let configRoute: THandler;

  const get = (headers: Record<string, string> = { cookie: `session-token=${cookie}` }) => callRoute(missionRoute, { method: 'GET', headers });
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    callRoute(missionRoute, { method: 'POST', headers: { cookie: `session-token=${cookie}`, host: 'pmux.test', origin: 'http://pmux.test', ...headers }, body });

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptGithubBoard;
    delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
    ghCalls.count = 0;
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-gh-board-routes-'));
    setAuthCredentials({ passwordHash: 'unused-in-this-test', secret: 'github-board-route-test-secret-at-least-32-bytes' });
    await writeFixture(mockHome.value, [{ id: 'ws-a', name: 'alpha', tabs: [{ id: 'tab-a1', name: 'orchestrator a' }], orchestratorTabId: 'tab-a1' }]);
    admin = (await import('@/lib/cli-token')).getCliToken();
    cookie = await (await import('@/lib/auth')).signSessionToken();
    missionRoute = (await import('@/pages/api/mission-control/github-board')).default as THandler;
    cliRoute = (await import('@/pages/api/cli/github-board')).default as THandler;
    configRoute = (await import('@/pages/api/cli/fleet-config/[key]')).default as THandler;
  });

  afterEach(async () => {
    const board = (globalThis as unknown as { __ptGithubBoard?: { service: { readAgain: () => Promise<void> } } }).__ptGithubBoard;
    await board?.service.readAgain().catch(() => {});
    await drainRouteLocks();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptGithubBoard;
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  it('GET needs a signed-in session', async () => {
    expect((await get({})).status).toBe(401);
  });

  it('GET before any read: the default watched list, each repository "not read yet", version 0', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    const { board, watchVersion } = res.body as unknown as IGithubBoardResponse;
    expect(watchVersion).toBe(0);
    expect(board.watched).toEqual(['NomuPay/treasury-management', 'NomuPay/engineering', 'mattdone01/purplemux', 'mattdone01/purplemux-mobile']);
    expect(board.ownerLogin).toBe('mattdone01');
    expect(board.repos.every((r) => r.state === 'not-read' && r.openIssues === null)).toBe(true);
    expect(ghCalls.count).toBe(0);
  });

  it('POST add writes the fleet value from the default list, audits it, and reads GitHub again', async () => {
    const res = await post({ action: 'add', repo: 'https://github.com/NomuPay/payouts', expectedVersion: 0 });
    expect(res.status).toBe(200);
    const { board, watchVersion } = res.body as unknown as IGithubBoardResponse;
    expect(watchVersion).toBe(1);
    expect(board.watched).toEqual(['NomuPay/treasury-management', 'NomuPay/engineering', 'mattdone01/purplemux', 'mattdone01/purplemux-mobile', 'NomuPay/payouts']);
    const config = JSON.parse(await fs.readFile(path.join(mockHome.value, '.purplemux', 'fleet-config.json'), 'utf-8'));
    expect(config.values['github.watch.repos']).toMatchObject({ value: board.watched.join(','), version: 1, setBy: { admin: true } });
    await (globalThis as unknown as { __ptGithubBoard: { service: { readAgain: () => Promise<void> } } }).__ptGithubBoard.service.readAgain();
    expect(ghCalls.count).toBeGreaterThanOrEqual(1);
    const after = (await get()).body as unknown as IGithubBoardResponse;
    expect(after.board.lastError).toMatchObject({ code: 'gh-missing', message: 'gh is not installed' });
    expect(after.board.repos[0]).toMatchObject({ state: 'not-read', reason: 'the read of GitHub failed: gh is not installed' });
    await drainRouteLocks();
    const audit = await fs.readFile(path.join(mockHome.value, '.purplemux', 'audit', 'coordination.jsonl'), 'utf-8');
    expect(audit).toContain('"key":"github.watch.repos"');
    expect(audit).toContain('Mission Control');
  });

  it('POST remove, then the refusals: already watched, not watched, a malformed name, a stale version, the last one', async () => {
    expect((await post({ action: 'remove', repo: 'mattdone01/purplemux-mobile' })).status).toBe(200);
    const dup = await post({ action: 'add', repo: 'nomupay/engineering' });
    expect(dup).toMatchObject({ status: 400, body: { code: 'invalid-request', error: 'NomuPay/engineering is already watched' } });
    expect((await post({ action: 'remove', repo: 'x/y' })).body.error).toBe('x/y is not watched');
    expect((await post({ action: 'add', repo: 'not a repo' })).body.error).toBe('"not a repo" is not owner/name');
    const stale = await post({ action: 'add', repo: 'a/b', expectedVersion: 0 });
    expect(stale).toMatchObject({ status: 409, body: { code: 'conflict' } });
    for (const repo of ['NomuPay/treasury-management', 'NomuPay/engineering']) expect((await post({ action: 'remove', repo })).status).toBe(200);
    expect((await post({ action: 'remove', repo: 'mattdone01/purplemux' })).body.error).toBe('the board watches at least one repository');
  });

  it('POST refuses a cross-site request, a bad action, a missing repo and a bad version', async () => {
    expect((await post({ action: 'add', repo: 'a/b' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post({ action: 'rename', repo: 'a/b' })).body.error).toBe('action: expected add or remove');
    expect((await post({ action: 'add' })).body.error).toBe('repo: expected owner/name');
    expect((await post({ action: 'add', repo: 'a/b', expectedVersion: -1 })).body.error).toBe('expectedVersion: expected a whole number');
    expect((await callRoute(missionRoute, { method: 'DELETE', headers: { cookie: `session-token=${cookie}` } })).status).toBe(405);
  });

  it('the CLI twin answers the same body to any CLI token, and nothing without one', async () => {
    const res = await callRoute(cliRoute, { method: 'GET', headers: { 'x-pmux-token': admin } });
    expect(res.status).toBe(200);
    expect((res.body as unknown as IGithubBoardResponse).board.watched).toHaveLength(4);
    expect((await callRoute(cliRoute, { method: 'GET', headers: {} })).status).toBe(403);
  });

  it('a fleet-config write of a malformed list or login is 400 config-invalid', async () => {
    const put = (key: string, value: string) => callRoute(configRoute, { method: 'PUT', headers: { 'x-pmux-token': admin }, query: { key }, body: { value } });
    expect(await put('github.watch.repos', 'a/b,bad name')).toMatchObject({ status: 400, body: { code: 'config-invalid' } });
    expect(await put('github.owner.login', 'bad login')).toMatchObject({ status: 400, body: { code: 'config-invalid' } });
    expect((await put('github.watch.repos', 'a/b,c/d')).status).toBe(200);
    expect(((await get()).body as unknown as IGithubBoardResponse).board.watched).toEqual(['a/b', 'c/d']);
  });
});
