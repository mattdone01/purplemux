import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainRouteLocks, resetRouteGlobals, writeFixture } from './leases-harness';

// Token scoping, S6a: the reads a timer outside a tab makes (the board collector, the owner page, the status push)
// and its one write, the standup report, with a real service token against the real routes and stores. Each read
// sees every workspace; each route outside the token's list is refused; the write is schema-checked and logged.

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

interface IAnswer { status: number; body: Record<string, unknown>; headers: Record<string, unknown> }

type THandler = (req: NextApiRequest, res: NextApiResponse) => unknown;

const call = async (handler: THandler, url: string, init: { method?: string; token: string; query?: Record<string, string>; body?: unknown }): Promise<IAnswer> => {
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
  await handler({ method: init.method ?? 'GET', url, query: init.query ?? {}, body: init.body, headers: { 'x-pmux-token': init.token } } as unknown as NextApiRequest, res);
  await finished;
  return answer;
};

const ALL = ['pool', 'scopes', 'board', 'ledger-items', 'mission-snapshot', 'standup-report'];
const WITH_READ = [...ALL, 'standup-read'];

describe('the S6a service routes', () => {
  let token: string;
  let tabToken: string;

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    logs.info = [];
    reported.standups = [];
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-svc-routes-'));
    await writeFixture(mockHome.value, [
      { id: 'ws-a', name: 'Alpha', tabs: [{ id: 'tab-a', name: 'worker A' }] },
      { id: 'ws-b', name: 'Beta', tabs: [{ id: 'tab-b', name: 'worker B' }] },
    ]);
    const { issueServiceToken } = await import('@/lib/service-token');
    token = issueServiceToken({ name: 'board-collect', routes: ALL, createdBy: 'admin' }).token;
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

  it('reads the board and the open ledger items of a workspace no tab of its own names', async () => {
    const { default: board } = await import('@/pages/api/cli/workspaces/[workspaceId]/board');
    const shown = await call(board, '/api/cli/workspaces/ws-b/board', { token, query: { workspaceId: 'ws-b' } });
    expect(shown.status).toBe(200);
    const { default: items } = await import('@/pages/api/cli/workspaces/[workspaceId]/ledger/items');
    const listed = await call(items, '/api/cli/workspaces/ws-b/ledger/items', { token, query: { workspaceId: 'ws-b', open: '1', limit: '500' } });
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject({ items: [] });
  });

  it('reports a standup for a workspace, schema-checked and logged with its name; it reads no standup', async () => {
    const { default: standup } = await import('@/pages/api/cli/workspaces/[workspaceId]/standup');
    const url = '/api/cli/workspaces/ws-b/standup';
    const ok = await call(standup, url, { method: 'POST', token, query: { workspaceId: 'ws-b' }, body: { state: 'on-track', headline: 'all green' } });
    expect(ok.status).toBe(200);
    expect(reported.standups).toHaveLength(1);
    expect(logs.info).toContain('standup for ws-b reported by svc:board-collect');
    const bad = await call(standup, url, { method: 'POST', token, query: { workspaceId: 'ws-b' }, body: { state: 'fine' } });
    expect(bad.status).toBe(400);
    const read = await call(standup, url, { method: 'GET', token, query: { workspaceId: 'ws-b' } });
    expect(read.status).toBe(403);
    expect(String(read.headers['X-Pmux-Refusal'])).toContain('GET /api/cli/workspaces/ws-b/standup');
    // A tab still writes only its own workspace's standup (ADR-0046).
    const foreign = await call(standup, url, { method: 'POST', token: tabToken, query: { workspaceId: 'ws-b' }, body: { state: 'on-track', headline: 'x' } });
    expect(foreign).toMatchObject({ status: 403, body: { rule: 'own-workspace-only' } });
    expect(reported.standups).toHaveLength(1);
  });

  it('reads the standups of a workspace with standup-read, the same answer a tab gets', async () => {
    const { issueServiceToken } = await import('@/lib/service-token');
    const reader = issueServiceToken({ name: 'status-push', routes: WITH_READ, createdBy: 'admin' }).token;
    const { default: standup } = await import('@/pages/api/cli/workspaces/[workspaceId]/standup');
    const read = await call(standup, '/api/cli/workspaces/ws-b/standup', { method: 'GET', token: reader, query: { workspaceId: 'ws-b' } });
    expect(read).toMatchObject({ status: 200, body: { latest: null, history: [] } });
  });

  it('refuses a route the token was not issued for, naming it', async () => {
    const { issueServiceToken } = await import('@/lib/service-token');
    const narrow = issueServiceToken({ name: 'owner-page', routes: ['workspaces'], createdBy: 'admin' }).token;
    const { default: pool } = await import('@/pages/api/cli/pool/index');
    const refused = await call(pool, '/api/cli/pool', { token: narrow });
    expect(refused.status).toBe(403);
    expect(String(refused.headers['X-Pmux-Refusal'])).toContain('GET /api/cli/pool');
    const { default: standup } = await import('@/pages/api/cli/workspaces/[workspaceId]/standup');
    const write = await call(standup, '/api/cli/workspaces/ws-b/standup', { method: 'POST', token: narrow, query: { workspaceId: 'ws-b' }, body: { state: 'on-track', headline: 'x' } });
    expect(write.status).toBe(403);
    expect(reported.standups).toHaveLength(0);
  });
});
