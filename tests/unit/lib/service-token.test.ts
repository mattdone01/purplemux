import fs from 'fs';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: (m: string) => logs.info.push(m), warn: (m: string) => logs.warn.push(m), error: vi.fn(), debug: vi.fn() }),
}));

const load = async () => {
  vi.resetModules();
  delete (globalThis as Record<string, unknown>).__ptServiceTokens;
  return import('@/lib/service-token');
};

const file = () => path.join(os.homedir(), '.purplemux', 'service-tokens.json');

describe('service tokens', () => {
  beforeEach(() => {
    fs.rmSync(file(), { force: true });
    logs.info = [];
    logs.warn = [];
  });

  it('issues pmsv_<name>_<64 hex>, keeps only its hash in a 0600 file, and resolves it', async () => {
    const st = await load();
    const { token, record } = st.issueServiceToken({ name: 'board-collect', routes: ['tabs', 'workspaces'], createdBy: 'admin' });
    expect(token).toMatch(/^pmsv_board-collect_[0-9a-f]{64}$/);
    const raw = fs.readFileSync(file(), 'utf-8');
    expect(raw).not.toContain(token);
    expect(raw).not.toContain(token.slice(-64));
    expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
    expect(record).toMatchObject({ name: 'board-collect', routes: ['tabs', 'workspaces'], createdBy: 'admin', revokedAt: null });
    const fresh = await load();
    expect(fresh.resolveServiceToken(token)?.name).toBe('board-collect');
  });

  it('resolves no token that is malformed, unknown, altered or revoked', async () => {
    const st = await load();
    const { token } = st.issueServiceToken({ name: 'timer-a', routes: ['tabs'], createdBy: 'admin' });
    expect(st.resolveServiceToken('pmsv_timer-a_short')).toBeNull();
    expect(st.resolveServiceToken(`pmsv_timer-b_${'0'.repeat(64)}`)).toBeNull();
    expect(st.resolveServiceToken(`${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`)).toBeNull();
    st.revokeServiceToken('timer-a', 'admin');
    expect(st.resolveServiceToken(token)).toBeNull();
  });

  it('refuses a live name unless replace is set, and replace retires the old token', async () => {
    const st = await load();
    const first = st.issueServiceToken({ name: 'timer-a', routes: ['tabs'], createdBy: 'admin' });
    expect(() => st.issueServiceToken({ name: 'timer-a', routes: ['tabs'], createdBy: 'admin' })).toThrow(expect.objectContaining({ code: 'service-token-exists' }));
    const second = st.issueServiceToken({ name: 'timer-a', routes: ['tabs'], createdBy: 'admin', replace: true });
    expect(st.resolveServiceToken(first.token)).toBeNull();
    expect(st.resolveServiceToken(second.token)?.name).toBe('timer-a');
  });

  it.each([
    [{ name: 'A', routes: ['tabs'] }, 'is not 2..32'],
    [{ name: '1abc', routes: ['tabs'] }, 'is not 2..32'],
    [{ name: 'timer-a' }, 'name the routes this token calls (--routes a,b) from tabs, '],
    [{ name: 'timer-a', routes: null }, 'name the routes this token calls'],
    [{ name: 'timer-a', routes: ['tabs', 'grants'] }, 'unknown route grants; the routes are tabs, '],
    [{ name: 'timer-a', routes: [] }, 'name at least one route'],
    [{ name: 'timer-a', routes: 7 }, 'routes must be a list'],
  ])('refuses %j: service-token-invalid', async (input, words) => {
    const st = await load();
    expect(() => st.issueServiceToken({ ...input, createdBy: 'admin' } as Parameters<typeof st.issueServiceToken>[0]))
      .toThrow(expect.objectContaining({ code: 'service-token-invalid', message: expect.stringContaining(words) }));
    expect(fs.existsSync(file())).toBe(false);
  });

  it('revoking a name with no live token is service-token-not-found', async () => {
    const st = await load();
    expect(() => st.revokeServiceToken('nobody', 'admin')).toThrow(expect.objectContaining({ code: 'service-token-not-found' }));
  });

  it('admits only the issued routes, by method and exact path', async () => {
    const st = await load();
    const { record } = st.issueServiceToken({ name: 'timer-a', routes: ['tabs', 'leases', 'note-send'], createdBy: 'admin' });
    expect(st.serviceRouteDecision(record, 'GET', '/api/cli/tabs?workspaceId=ws-a')).toMatchObject({ allowed: true, routeId: 'tabs' });
    expect(st.serviceRouteDecision(record, 'GET', '/api/cli/leases/check?name=x')).toMatchObject({ allowed: true, routeId: 'leases' });
    expect(st.serviceRouteDecision(record, 'POST', '/api/cli/notes')).toMatchObject({ allowed: true, routeId: 'note-send' });
    expect(st.serviceRouteDecision(record, 'POST', '/api/cli/tabs')).toMatchObject({ allowed: false, measured: 'POST /api/cli/tabs' });
    expect(st.serviceRouteDecision(record, 'GET', '/api/cli/tabs/tab-a/result')).toMatchObject({ allowed: false });
    expect(st.serviceRouteDecision(record, 'GET', '/api/cli/notes')).toMatchObject({ allowed: false });
    expect(st.serviceRouteDecision(record, 'GET', '/api/cli/workspaces')).toMatchObject({ allowed: false });
    expect(st.serviceRefusalText(record, 'GET /api/cli/workspaces'))
      .toBe('service token timer-a may not call GET /api/cli/workspaces; its routes: tabs, leases, note-send');
  });

  // S6a: the consumer routes. Each admits its one method and path; a near path, another method or a write beside it
  // (ledger item writes, a Mission Control answer) stays refused; the standup read and its report are two routes.
  it.each([
    ['pool', 'GET', '/api/cli/pool', ['POST /api/cli/pool', 'GET /api/cli/pool/tickets']],
    ['scopes', 'GET', '/api/cli/worker-events/scope', ['PUT /api/cli/worker-events/scope', 'POST /api/cli/worker-events']],
    ['board', 'GET', '/api/cli/workspaces/ws-a/board?mine=0', ['GET /api/cli/workspaces/ws-a/board-goal', 'POST /api/cli/workspaces/ws-a/board']],
    ['ledger-items', 'GET', '/api/cli/workspaces/ws-a/ledger/items?open=1', ['POST /api/cli/workspaces/ws-a/ledger/items', 'GET /api/cli/workspaces/ws-a/ledger/tokens']],
    ['mission-snapshot', 'GET', '/api/cli/mission-control?workspaceId=ws-a', ['GET /api/cli/mission-control/answers', 'POST /api/cli/mission-control/events']],
    ['standup-read', 'GET', '/api/cli/workspaces/ws-a/standup', ['POST /api/cli/workspaces/ws-a/standup', 'GET /api/cli/workspaces/ws-a/standups']],
    ['standup-report', 'POST', '/api/cli/workspaces/ws-a/standup', ['GET /api/cli/workspaces/ws-a/standup', 'POST /api/cli/workspaces/ws-a/standup/x']],
  ] as const)('route %s admits %s %s and nothing beside it', async (id, method, url, refused) => {
    const st = await load();
    const { record } = st.issueServiceToken({ name: 'timer-a', routes: [id], createdBy: 'admin' });
    expect(st.serviceRouteDecision(record, method, url)).toMatchObject({ allowed: true, routeId: id });
    for (const call of refused) {
      const [m, u] = call.split(' ');
      expect({ call, allowed: st.serviceRouteDecision(record, m, u).allowed }).toEqual({ call, allowed: false });
    }
  });

  it('logs every call with the name, and a refusal with the routes', async () => {
    const st = await load();
    const { record } = st.issueServiceToken({ name: 'timer-a', routes: ['tabs'], createdBy: 'admin' });
    st.logServiceCall(record, st.serviceRouteDecision(record, 'GET', '/api/cli/tabs'));
    st.logServiceCall(record, st.serviceRouteDecision(record, 'GET', '/api/cli/grants'));
    expect(logs.info).toContain('service timer-a: GET /api/cli/tabs (tabs)');
    expect(logs.warn).toContain('service timer-a: refused GET /api/cli/grants; its routes: tabs');
  });

  it('honours no malformed entry and no unreadable file', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ 'timer-a': { name: 'timer-a', hash: 'nothex', routes: ['tabs'], createdAt: 'x', createdBy: 'admin', revokedAt: null } }));
    const st = await load();
    expect(st.listServiceTokens()).toEqual([]);
    expect(logs.warn.join('\n')).toContain('malformed');
    fs.writeFileSync(file(), '{not json');
    const again = await load();
    expect(again.resolveServiceToken(`pmsv_timer-a_${'0'.repeat(64)}`)).toBeNull();
    expect(logs.warn.join('\n')).toContain('could not be read, no service token is honoured');
  });

  it('lists every record without its hash', async () => {
    const st = await load();
    st.issueServiceToken({ name: 'timer-b', routes: ['tabs'], createdBy: 'web:user' });
    st.issueServiceToken({ name: 'timer-a', routes: ['tabs'], createdBy: 'admin' });
    const list = st.listServiceTokens();
    expect(list.map((t) => t.name)).toEqual(['timer-a', 'timer-b']);
    expect(list.every((t) => !('hash' in t))).toBe(true);
  });

  it('records an unknown or revoked service token at a CLI route as token-rejected (S4 audit), and a live one not', async () => {
    const st = await load();
    const { resetAuthSessionStoreForTests, getAuthSessionStore } = await import('@/lib/auth-session-store');
    const db = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-svc-audit-')), 'auth.sqlite');
    resetAuthSessionStoreForTests(db);
    try {
      const { resolveCliScope } = await import('@/lib/workspace-token');
      const { token } = st.issueServiceToken({ name: 'timer-a', routes: ['tabs'], createdBy: 'admin' });
      const ask = (value: string) => resolveCliScope({
        method: 'GET', url: '/api/cli/tabs?workspaceId=ws-a', headers: { 'x-pmux-token': value }, socket: { remoteAddress: '127.0.0.1' },
      } as unknown as Parameters<typeof resolveCliScope>[0]);
      const rejected = () => getAuthSessionStore().recentEvents(50).filter((e) => e.kind === 'token-rejected');
      expect(ask(token)).toEqual({ type: 'service', name: 'timer-a' });
      expect(rejected()).toEqual([]);
      expect(ask(`pmsv_timer-b_${'0'.repeat(64)}`)).toBeNull();
      st.revokeServiceToken('timer-a', 'admin');
      expect(ask(token)).toBeNull();
      // One row per kind and client each minute; its count holds the repeats.
      expect(rejected().map((e) => ({ detail: e.detail, count: e.count }))).toEqual([{ detail: '/api/cli/tabs', count: 2 }]);
    } finally {
      resetAuthSessionStoreForTests();
      fs.rmSync(path.dirname(db), { recursive: true, force: true });
    }
  });
});
