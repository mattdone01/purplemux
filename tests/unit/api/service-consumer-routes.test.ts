import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainRouteLocks, resetRouteGlobals, writeFixture } from './leases-harness';

// Token scoping: the reads a timer outside a tab makes (a board collector, a status page) and its one write, the
// standup report, with a real service token against the real routes and stores. Each read sees every workspace; each
// route outside the token's list is refused; the write goes only to a workspace named at issue, is schema-checked,
// and is recorded as reported by svc:<name>.

const mockHome = vi.hoisted(() => ({ value: '' }));
const logs = vi.hoisted(() => ({ info: [] as string[] }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/tmux')>(),
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const logger = {
    trace: () => {}, debug: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
    info: (...args: unknown[]) => { logs.info.push(args.map(String).join(' ')); },
    child: () => logger,
  };
  return { createLogger: () => logger };
});
const reported = vi.hoisted(() => ({ standups: [] as unknown[] }));
const eventScopes = vi.hoisted(() => ({ scopes: [] as Array<{ workspaceId: string; tabId: string }> }));
vi.mock('@/lib/event-scope-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/event-scope-store')>(),
  readEventScopes: async () => ({ scopes: eventScopes.scopes }),
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ reportStandup: async (s: unknown) => { reported.standups.push(s); } }) }));
vi.mock('@/lib/mission-control-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/mission-control-runtime')>(),
  getMissionSnapshot: async () => ({ items: [], answers: [] }),
}));
vi.mock('@/lib/mission-control-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/mission-control-store')>(),
  getMissionControlStore: () => ({
    thread: { attachmentsOfAnswers: () => new Map() },
    humanInboxPolicy: () => 'normal',
    // S6c: one answer of ws-b, and a count, for the auth matrix below.
    answerRecord: (answerId: string) => (answerId === 'ans-b' ? {
      answerId, workspaceId: 'ws-b', actor: 'user', request: { source: 'web', optionIds: ['yes'], appliedRevision: 2 }, itemId: 'item-b',
      itemAnswerId: answerId, question: { title: 'Go?', context: 'c' }, autoAnswers: 0, changeRevisions: [],
    } : null),
    humanReviewCount: () => 3,
  }),
}));

interface IAnswer { status: number; body: Record<string, unknown>; headers: Record<string, unknown> }

type THandler = (req: NextApiRequest, res: NextApiResponse) => unknown;

const call = async (handler: THandler, url: string, init: { method?: string; token?: string; query?: Record<string, string>; body?: unknown }): Promise<IAnswer> => {
  const answer: IAnswer = { status: 0, body: {}, headers: {} };
  let done!: () => void;
  const finished = new Promise<void>((resolve) => { done = resolve; });
  const res = {
    headersSent: false,
    status(code: number) { answer.status = code; return res; },
    json(payload: Record<string, unknown>) { answer.body = payload; done(); return res; },
    setHeader(name: string, value: unknown) { answer.headers[name] = value; return res; },
    end() { done(); return res; },
  } as unknown as NextApiResponse;
  await handler({ method: init.method ?? 'GET', url, query: init.query ?? {}, body: init.body, headers: init.token ? { 'x-pmux-token': init.token } : {} } as unknown as NextApiRequest, res);
  await finished;
  return answer;
};

const ALL = ['pool', 'scopes', 'board', 'mission-snapshot', 'standup-report'];
const WITH_READ = [...ALL, 'standup-read'];

describe('the service consumer routes', () => {
  let token: string;
  let tabToken: string;

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    delete (globalThis as Record<string, unknown>).__ptTokenFileUses;
    logs.info = [];
    reported.standups = [];
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-svc-routes-'));
    await writeFixture(mockHome.value, [
      { id: 'ws-a', name: 'Alpha', tabs: [{ id: 'tab-a', name: 'worker A' }] },
      { id: 'ws-b', name: 'Beta', tabs: [{ id: 'tab-b', name: 'worker B' }] },
    ]);
    const { issueServiceToken } = await import('@/lib/service-token');
    token = issueServiceToken({ name: 'board-collect', routes: ALL, workspaces: ['ws-b'], createdBy: 'admin' }).token;
    const { ensureTabToken } = await import('@/lib/tab-token');
    tabToken = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-a' }, 'pt-ws-a-pane-1-tab-a');
  });

  afterEach(async () => {
    await drainRouteLocks();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  it('reads the pool of every workspace, as the admin token does, where a tab reads its own', async () => {
    vi.doMock('@/lib/pool-service', () => ({
      readPoolView: async () => ({ view: 'every workspace' }),
      readPoolViewFor: async (canRead: (ws: string) => Promise<boolean>) => ({ view: 'redacted', a: await canRead('ws-a'), b: await canRead('ws-b') }),
    }));
    try {
      const { default: pool } = await import('@/pages/api/cli/pool/index');
      expect(await call(pool, '/api/cli/pool', { token })).toMatchObject({ status: 200, body: { view: 'every workspace' } });
      expect(await call(pool, '/api/cli/pool', { token: tabToken })).toMatchObject({ status: 200, body: { view: 'redacted', a: true, b: false } });
    } finally {
      vi.doUnmock('@/lib/pool-service');
    }
  });

  it('reads the worker-event scopes of every workspace; a tab reads its own', async () => {
    const scopes = [{ workspaceId: 'ws-a', tabId: 'tab-a' }, { workspaceId: 'ws-b', tabId: 'tab-b' }];
    eventScopes.scopes = scopes;
    delete (globalThis as Record<string, unknown>).__ptWorkerEventsService;
    const { default: route } = await import('@/pages/api/cli/worker-events/scope');
    expect((await call(route, '/api/cli/worker-events/scope', { token })).body).toEqual({ scopes });
    expect((await call(route, '/api/cli/worker-events/scope', { token: tabToken })).body).toEqual({ scopes: [scopes[0]] });
  });

  it('reads the board of a workspace no tab of its own names, and no ledger', async () => {
    const { default: board } = await import('@/pages/api/cli/workspaces/[workspaceId]/board');
    const shown = await call(board, '/api/cli/workspaces/ws-b/board', { token, query: { workspaceId: 'ws-b' } });
    expect(shown.status).toBe(200);
    // ADR-0033 §7: no one token reads every workspace's ledger; the catalogue holds no ledger route.
    const { default: items } = await import('@/pages/api/cli/workspaces/[workspaceId]/ledger/items');
    const listed = await call(items, '/api/cli/workspaces/ws-b/ledger/items', { token, query: { workspaceId: 'ws-b', open: '1' } });
    expect(listed.status).toBe(403);
    expect(String(listed.headers['X-Pmux-Refusal'])).toContain('GET /api/cli/workspaces/ws-b/ledger/items');
  });

  it('reports the standup of a workspace named at issue, stamped svc:<name>, schema-checked; it reads no standup', async () => {
    const { default: standup } = await import('@/pages/api/cli/workspaces/[workspaceId]/standup');
    const url = '/api/cli/workspaces/ws-b/standup';
    const ok = await call(standup, url, { method: 'POST', token, query: { workspaceId: 'ws-b' }, body: { state: 'on-track', headline: 'all green', reportedBy: 'svc:someone-else' } });
    expect(ok).toMatchObject({ status: 200, body: { standup: { workspaceId: 'ws-b', reportedBy: 'svc:board-collect' } } });
    expect(reported.standups).toEqual([expect.objectContaining({ workspaceId: 'ws-b', headline: 'all green', reportedBy: 'svc:board-collect' })]);
    expect(logs.info).toContain('standup for ws-b reported by svc:board-collect');
    const bad = await call(standup, url, { method: 'POST', token, query: { workspaceId: 'ws-b' }, body: { state: 'fine' } });
    expect(bad.status).toBe(400);
    const read = await call(standup, url, { method: 'GET', token, query: { workspaceId: 'ws-b' } });
    expect(read.status).toBe(403);
    expect(String(read.headers['X-Pmux-Refusal'])).toContain('GET /api/cli/workspaces/ws-b/standup');
    expect(reported.standups).toHaveLength(1);
  });

  it('refuses a standup report for a workspace the token was not issued for (403), and writes nothing', async () => {
    const { default: standup } = await import('@/pages/api/cli/workspaces/[workspaceId]/standup');
    const foreign = await call(standup, '/api/cli/workspaces/ws-a/standup', {
      method: 'POST', token, query: { workspaceId: 'ws-a' }, body: { state: 'blocked', headline: 'x', needsHuman: true, blockers: [{ what: 'w', needs: 'n' }] },
    });
    expect(foreign).toMatchObject({ status: 403, body: { code: 'forbidden', error: 'service token board-collect may not report the standup of ws-a' } });
    expect(foreign.headers['X-Pmux-Refusal']).toBe('service token board-collect may report the standup of ws-b, not ws-a');
    expect(reported.standups).toEqual([]);
  });

  it('a tab\'s own report carries no reportedBy, whatever its body says', async () => {
    const { default: standup } = await import('@/pages/api/cli/workspaces/[workspaceId]/standup');
    const own = await call(standup, '/api/cli/workspaces/ws-a/standup', {
      method: 'POST', token: tabToken, query: { workspaceId: 'ws-a' }, body: { state: 'on-track', headline: 'mine', reportedBy: 'svc:board-collect' },
    });
    expect(own.status).toBe(200);
    expect(reported.standups).toHaveLength(1);
    expect(reported.standups[0]).not.toHaveProperty('reportedBy');
  });

  it('reads the standups of a workspace with standup-read, the same answer a tab gets', async () => {
    const { issueServiceToken } = await import('@/lib/service-token');
    const reader = issueServiceToken({ name: 'status-push', routes: WITH_READ, workspaces: ['ws-b'], createdBy: 'admin' }).token;
    const { default: standup } = await import('@/pages/api/cli/workspaces/[workspaceId]/standup');
    const read = await call(standup, '/api/cli/workspaces/ws-b/standup', { method: 'GET', token: reader, query: { workspaceId: 'ws-b' } });
    expect(read).toMatchObject({ status: 200, body: { latest: null, history: [] } });
  });
});

// Every new route against every kind of caller, at the route: the admin token, a workspace token and a tab token (both
// of ws-a, so ws-b is foreign to them), a service token issued for the route, one issued for another route, and none.
// A refusal keeps each route's own status: Mission Control answers an unresolved caller 401 ('CLI token required'),
// the other routes 403. The admin token reads every workspace and writes no standup (ADR-0046).
describe('the auth matrix of the service consumer routes', () => {
  type TCaller = 'admin' | 'ws' | 'tab' | 'svc-in' | 'svc-out' | 'none';
  const CALLERS: TCaller[] = ['admin', 'ws', 'tab', 'svc-in', 'svc-out', 'none'];
  const tokens = {} as Record<TCaller, string | undefined>;

  interface IRow {
    route: string;
    load: () => Promise<{ default: THandler }>;
    url: string;
    method: 'GET' | 'POST';
    query: Record<string, string>;
    body?: unknown;
    /** The route the `svc-in` token is issued for, when the row's name is not the route (S6c: a second row of one route). */
    grant?: string;
    /** Files the route reads, written before the row runs. */
    setup?: (home: string) => Promise<void>;
    expected: Record<TCaller, number>;
  }

  // S6c's flow board reads need their files: an index with a completed pass, and the session bindings.
  const spendFiles = async (home: string): Promise<void> => {
    const entry = (workspaceId: string) => ({ kind: 'claude', workspaceId, sidechain: false, size: 1, mtimeMs: 1, ino: 1, offset: 1, recentIds: [],
      buckets: [{ day: '2026-12-04', model: 'm', sessionId: 's', input: 1, output: 1, cacheRead: 0, cacheCreation: 0, cacheCreation5m: 0, cacheCreation1h: 0 }] });
    await fs.mkdir(path.join(home, '.purplemux', 'stats'), { recursive: true });
    await fs.writeFile(path.join(home, '.purplemux', 'stats', 'spend-index.json'), JSON.stringify({ version: 1, indexedThrough: 1,
      files: { '/p/a.jsonl': entry('ws-a'), '/p/b.jsonl': entry('ws-b') } }));
  };
  const bindingFiles = async (home: string): Promise<void> => {
    const seen = { firstSeenAt: 1, lastSeenAt: Date.now() };
    await fs.writeFile(path.join(home, '.purplemux', 'session-tabs.json'), JSON.stringify({ version: 1, bindings: {
      'claude:s1': { workspaceId: 'ws-a', tabId: 'tab-a', ...seen }, 'claude:s2': { workspaceId: 'ws-b', tabId: 'tab-b', ...seen } } }));
  };

  const ROWS: IRow[] = [
    { route: 'pool', load: () => import('@/pages/api/cli/pool/index'), url: '/api/cli/pool', method: 'GET', query: {},
      expected: { admin: 200, ws: 200, tab: 200, 'svc-in': 200, 'svc-out': 403, none: 403 } },
    { route: 'scopes', load: () => import('@/pages/api/cli/worker-events/scope'), url: '/api/cli/worker-events/scope', method: 'GET', query: {},
      expected: { admin: 200, ws: 200, tab: 200, 'svc-in': 200, 'svc-out': 403, none: 403 } },
    { route: 'board', load: () => import('@/pages/api/cli/workspaces/[workspaceId]/board'), url: '/api/cli/workspaces/ws-b/board', method: 'GET',
      query: { workspaceId: 'ws-b' }, expected: { admin: 200, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 403, none: 403 } },
    { route: 'mission-snapshot', load: () => import('@/pages/api/cli/mission-control/index'), url: '/api/cli/mission-control', method: 'GET',
      query: { workspaceId: 'ws-b' }, expected: { admin: 200, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 401, none: 401 } },
    { route: 'standup-read', load: () => import('@/pages/api/cli/workspaces/[workspaceId]/standup'), url: '/api/cli/workspaces/ws-b/standup',
      method: 'GET', query: { workspaceId: 'ws-b' }, expected: { admin: 200, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 403, none: 403 } },
    { route: 'standup-report', load: () => import('@/pages/api/cli/workspaces/[workspaceId]/standup'), url: '/api/cli/workspaces/ws-b/standup',
      method: 'POST', query: { workspaceId: 'ws-b' }, body: { state: 'on-track', headline: 'h' },
      expected: { admin: 403, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 403, none: 403 } },
    // S6c. The bound routes' svc-in token reaches ws-b only, so the ws-a rows show it refused on another workspace.
    { route: 'answer-record', load: () => import('@/pages/api/cli/mission-control/answers/[answerId]/record'),
      url: '/api/cli/mission-control/answers/ans-b/record', method: 'GET', query: { answerId: 'ans-b' },
      expected: { admin: 200, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 401, none: 401 } },
    { route: 'human-review-count', load: () => import('@/pages/api/cli/mission-control/human-review-count'),
      url: '/api/cli/mission-control/human-review-count', method: 'GET', query: { since: '0' },
      expected: { admin: 200, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 401, none: 401 } },
    { route: 'human-review-count (ws-a)', grant: 'human-review-count', load: () => import('@/pages/api/cli/mission-control/human-review-count'),
      url: '/api/cli/mission-control/human-review-count', method: 'GET', query: { since: '0', workspaceId: 'ws-a' },
      expected: { admin: 200, ws: 200, tab: 200, 'svc-in': 200, 'svc-out': 401, none: 401 } },
    { route: 'spend-index', load: () => import('@/pages/api/cli/workspaces/[workspaceId]/spend-index'), url: '/api/cli/workspaces/ws-b/spend-index',
      method: 'GET', query: { workspaceId: 'ws-b' }, setup: spendFiles,
      expected: { admin: 200, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 403, none: 403 } },
    { route: 'spend-index (ws-a)', grant: 'spend-index', load: () => import('@/pages/api/cli/workspaces/[workspaceId]/spend-index'),
      url: '/api/cli/workspaces/ws-a/spend-index', method: 'GET', query: { workspaceId: 'ws-a' }, setup: spendFiles,
      expected: { admin: 200, ws: 200, tab: 200, 'svc-in': 403, 'svc-out': 403, none: 403 } },
    { route: 'session-bindings', load: () => import('@/pages/api/cli/workspaces/[workspaceId]/session-bindings'),
      url: '/api/cli/workspaces/ws-b/session-bindings', method: 'GET', query: { workspaceId: 'ws-b' }, setup: bindingFiles,
      expected: { admin: 200, ws: 403, tab: 403, 'svc-in': 200, 'svc-out': 403, none: 403 } },
    { route: 'session-bindings (ws-a)', grant: 'session-bindings', load: () => import('@/pages/api/cli/workspaces/[workspaceId]/session-bindings'),
      url: '/api/cli/workspaces/ws-a/session-bindings', method: 'GET', query: { workspaceId: 'ws-a' }, setup: bindingFiles,
      expected: { admin: 200, ws: 200, tab: 200, 'svc-in': 403, 'svc-out': 403, none: 403 } },
  ];

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    delete (globalThis as Record<string, unknown>).__ptSpendIndexer;
    reported.standups = [];
    eventScopes.scopes = [];
    delete (globalThis as Record<string, unknown>).__ptWorkerEventsService;
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-svc-matrix-'));
    await writeFixture(mockHome.value, [
      { id: 'ws-a', name: 'Alpha', tabs: [{ id: 'tab-a', name: 'worker A' }] },
      { id: 'ws-b', name: 'Beta', tabs: [{ id: 'tab-b', name: 'worker B' }] },
    ]);
    const { getCliToken } = await import('@/lib/cli-token');
    const { getWorkspaceToken } = await import('@/lib/workspace-token');
    const { ensureTabToken } = await import('@/lib/tab-token');
    tokens.admin = getCliToken();
    tokens.ws = getWorkspaceToken('ws-a');
    tokens.tab = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-a' }, 'pt-ws-a-pane-1-tab-a');
    tokens.none = undefined;
  });

  afterEach(async () => {
    await drainRouteLocks();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  it.each(ROWS.map((row) => [row.route, row] as const))('%s answers each caller as the table says', async (_name, row) => {
    const { issueServiceToken, WORKSPACE_BOUND_ROUTES } = await import('@/lib/service-token');
    const grant = row.grant ?? row.route;
    const workspaces = (WORKSPACE_BOUND_ROUTES as ReadonlySet<string>).has(grant) ? ['ws-b'] : undefined;
    tokens['svc-in'] = issueServiceToken({ name: 'svc-in', routes: [grant], workspaces, createdBy: 'admin' }).token;
    await row.setup?.(mockHome.value);
    const other = grant === 'tabs' ? 'workspaces' : 'tabs';
    tokens['svc-out'] = issueServiceToken({ name: 'svc-out', routes: [other], createdBy: 'admin' }).token;
    const { default: handler } = await row.load();
    const measured: Record<string, number> = {};
    for (const who of CALLERS) {
      const answer = await call(handler, row.url, { method: row.method, token: tokens[who], query: row.query, body: row.body });
      measured[who] = answer.status;
    }
    expect(measured).toEqual(row.expected);
    expect(reported.standups).toHaveLength(row.route === 'standup-report' ? 1 : 0);
  });
});
