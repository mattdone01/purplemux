import fs from 'fs';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The status routes take a tab's own token for its own session (token scoping); the service-token route takes the
// admin token or a web session only.

const status = vi.hoisted(() => ({
  recordContextReading: vi.fn(),
  handleProviderEvent: vi.fn(),
  handleToolActivity: vi.fn(),
  poll: vi.fn(async () => {}),
  tmuxSessionForAgentSession: vi.fn((_id: string): string | null => null),
  tabForTmuxSession: () => null,
}));
const human = vi.hoisted(() => ({ subject: null as string | null }));

vi.mock('@/lib/cli-token', () => ({ verifyTokenValue: (v: string) => v === 'admin-token', verifyCliToken: () => false }));
vi.mock('@/lib/tab-token', () => ({
  resolveTabToken: (v: string) => (v === 'tab-token' ? { tabId: 'tab-a', record: { token: v, workspaceId: 'ws-a', sessionName: 'pt-a', createdAt: 'x' } } : null),
  notePresented: vi.fn(),
  tokenOrigin: () => 'launch',
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => status }));
vi.mock('@/lib/access-filter', () => ({ isRequestAllowed: () => true }));
vi.mock('@/lib/workspace-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/workspace-store')>(),
  getWorkspaceById: async (id: string) => (id === 'ws-a' ? { id, name: 'Alpha', directories: [] } : null),
}));
vi.mock('@/lib/rate-limits-cache', () => ({ writeProviderRateLimits: vi.fn(async () => {}) }));
vi.mock('@/lib/session-stats', () => ({ writeSessionStats: vi.fn(async () => {}), readSessionStats: vi.fn(async () => null) }));
vi.mock('@/lib/timeline-server', () => ({ broadcastSessionStats: vi.fn() }));
vi.mock('@/lib/mission-control-http', () => ({
  requireMissionHuman: async () => {
    if (!human.subject) throw Object.assign(new Error('Authentication required'), { status: 401 });
    return human.subject;
  },
  requireMissionSameOrigin: () => {},
}));
vi.mock('@/lib/mission-control-errors', () => ({ isMissionControlError: (e: { status?: number }) => typeof e?.status === 'number' }));

interface IAnswer { status: number; body: Record<string, unknown> | undefined; headers: Record<string, string> }

const call = async (route: string, init: { method?: string; token?: string; query?: Record<string, string>; body?: unknown }): Promise<IAnswer> => {
  const { default: handler } = await import(route);
  const answer: IAnswer = { status: 0, body: undefined, headers: {} };
  const res = {
    headersSent: false,
    status(code: number) { answer.status = code; return this; },
    json(b: Record<string, unknown>) { answer.body = b; return this; },
    send() { return this; },
    end() { return this; },
    setHeader(k: string, v: string) { answer.headers[k] = v; return this; },
  } as unknown as NextApiResponse;
  await handler({
    method: init.method ?? 'POST', url: route.replace('@/pages', '').replace(/\/index$/, ''), query: init.query ?? {}, body: init.body ?? {},
    headers: init.token ? { 'x-pmux-token': init.token } : {}, socket: { remoteAddress: '127.0.0.1' },
  } as unknown as NextApiRequest, res);
  return answer;
};

describe('POST /api/status/hook with a tab token', () => {
  beforeEach(() => {
    status.handleProviderEvent.mockClear();
    status.handleToolActivity.mockClear();
  });

  it('applies an event for the tab\'s own session', async () => {
    const r = await call('@/pages/api/status/hook', { token: 'tab-token', body: { event: 'prompt-submit', session: 'pt-a' } });
    expect(r.status).toBe(204);
    expect(status.handleProviderEvent).toHaveBeenCalledTimes(1);
  });

  it('refuses an event for another session (403) and applies nothing; the header names both sessions', async () => {
    const r = await call('@/pages/api/status/hook', { token: 'tab-token', query: { kind: 'tool', session: 'pt-b' }, body: {} });
    expect(r.status).toBe(403);
    expect(r.headers['X-Pmux-Refusal']).toBe('a tab token posts for its own session only: measured pt-b, expected pt-a');
    expect(status.handleToolActivity).not.toHaveBeenCalled();
  });

  it('still takes the host token for any session (the old path)', async () => {
    const r = await call('@/pages/api/status/hook', { token: 'admin-token', body: { event: 'prompt-submit', session: 'pt-b' } });
    expect(r.status).toBe(204);
  });
});

describe('POST /api/status/statusline with a tab token', () => {
  beforeEach(() => {
    status.recordContextReading.mockClear();
    status.tmuxSessionForAgentSession.mockImplementation(() => null);
  });

  const reading = { session_id: 'sess-a', workspace: { project_dir: '/nonexistent-project' }, context_window: { current_usage: { input_tokens: 1 } } };

  it('records the reading of the tab\'s own session', async () => {
    status.tmuxSessionForAgentSession.mockImplementation(() => 'pt-a');
    const r = await call('@/pages/api/status/statusline', { token: 'tab-token', query: { session: 'pt-a' }, body: reading });
    expect(r.status).toBe(204);
    expect(status.recordContextReading).toHaveBeenCalledWith('sess-a', 1);
  });

  it('records the reading of an agent session no tab is bound to yet', async () => {
    const r = await call('@/pages/api/status/statusline', { token: 'tab-token', query: { session: 'pt-a' }, body: reading });
    expect(r.status).toBe(204);
  });

  it('refuses an agent session another tab is bound to, and records nothing', async () => {
    status.tmuxSessionForAgentSession.mockImplementation(() => 'pt-b');
    const r = await call('@/pages/api/status/statusline', { token: 'tab-token', query: { session: 'pt-a' }, body: reading });
    expect(r.status).toBe(403);
    expect(r.headers['X-Pmux-Refusal']).toContain('session_id sess-a is bound to pt-b, not pt-a');
    expect(status.recordContextReading).not.toHaveBeenCalled();
  });

  it('refuses a tab token that names another session, or none', async () => {
    expect((await call('@/pages/api/status/statusline', { token: 'tab-token', query: { session: 'pt-b' }, body: reading })).status).toBe(403);
    expect((await call('@/pages/api/status/statusline', { token: 'tab-token', body: reading })).status).toBe(403);
    expect(status.recordContextReading).not.toHaveBeenCalled();
  });

  it('refuses no token', async () => {
    expect((await call('@/pages/api/status/statusline', { body: reading })).status).toBe(403);
  });
});

describe('/api/cli/service-tokens', () => {
  beforeEach(() => {
    human.subject = null;
    delete (globalThis as Record<string, unknown>).__ptServiceTokens;
    fs.rmSync(path.join(os.homedir(), '.purplemux', 'service-tokens.json'), { force: true });
  });

  it('the admin token issues (the token once), lists (no hash) and revokes', async () => {
    const issued = await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body: { name: 'board-collect', routes: ['tabs'] } });
    expect(issued.status).toBe(200);
    expect(issued.body!.token).toMatch(/^pmsv_board-collect_[0-9a-f]{64}$/);
    expect(issued.body!.record).toMatchObject({ name: 'board-collect', routes: ['tabs'], createdBy: 'admin' });
    expect(issued.body!.record).not.toHaveProperty('hash');
    const list = await call('@/pages/api/cli/service-tokens', { method: 'GET', token: 'admin-token' });
    expect(list.body!.tokens).toEqual([expect.objectContaining({ name: 'board-collect', revokedAt: null })]);
    expect(JSON.stringify(list.body)).not.toContain(String(issued.body!.token));
    expect((list.body!.routes as Array<{ id: string }>).map((r) => r.id)).toContain('note-send');
    const revoked = await call('@/pages/api/cli/service-tokens', { method: 'DELETE', token: 'admin-token', query: { name: 'board-collect' } });
    expect(revoked.body!.record).toMatchObject({ name: 'board-collect', revokedAt: expect.any(String) });
  });

  it('a web session issues, recorded as web:<subject>', async () => {
    human.subject = 'user';
    const issued = await call('@/pages/api/cli/service-tokens', { body: { name: 'timer-a', routes: ['roles'] } });
    expect(issued.body!.record).toMatchObject({ createdBy: 'web:user' });
  });

  it('refuses a tab token (403) and no credential (401)', async () => {
    const tab = await call('@/pages/api/cli/service-tokens', { token: 'tab-token', body: { name: 'timer-a', routes: ['roles'] } });
    expect(tab.status).toBe(403);
    expect(tab.body!.error).toContain('not by a tab, workspace or service token');
    expect((await call('@/pages/api/cli/service-tokens', { body: { name: 'timer-a', routes: ['roles'] } })).status).toBe(401);
    expect(fs.existsSync(path.join(os.homedir(), '.purplemux', 'service-tokens.json'))).toBe(false);
  });

  it('refuses a service token, which may not reach the route', async () => {
    const issued = await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body: { name: 'timer-a', routes: ['roles'] } });
    const r = await call('@/pages/api/cli/service-tokens', { method: 'GET', token: String(issued.body!.token) });
    expect(r.status).toBe(401);
    expect(r.headers['X-Pmux-Refusal']).toContain('service token timer-a may not call GET /api/cli/service-tokens');
  });

  it.each([
    [{ name: 'Bad Name' }, 400, 'service-token-invalid'],
    [{ name: 'timer-a', routes: ['grants'] }, 400, 'service-token-invalid'],
  ])('answers %j with %i %s', async (body, code, errorCode) => {
    const r = await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body });
    expect(r).toMatchObject({ status: code, body: { code: errorCode } });
  });

  it('issues a standup-report token only with workspaces that exist, and keeps the list', async () => {
    const file = path.join(os.homedir(), '.purplemux', 'service-tokens.json');
    const none = await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body: { name: 'status-push', routes: ['standup-report'] } });
    expect(none).toMatchObject({ status: 400, body: { code: 'service-token-invalid' } });
    const unknown = await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body: { name: 'status-push', routes: ['standup-report'], workspaces: ['ws-a', 'ws-zz'] } });
    expect(unknown).toMatchObject({ status: 400, body: { code: 'service-token-invalid', error: 'no workspace ws-zz' } });
    expect(fs.existsSync(file)).toBe(false);
    const issued = await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body: { name: 'status-push', routes: ['standup-report'], workspaces: ['ws-a'] } });
    expect(issued).toMatchObject({ status: 200, body: { record: { name: 'status-push', routes: ['standup-report'], workspaces: ['ws-a'] } } });
  });

  it('answers 409 for a live name and 404 for a revoke of none', async () => {
    await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body: { name: 'timer-a', routes: ['roles'] } });
    expect((await call('@/pages/api/cli/service-tokens', { token: 'admin-token', body: { name: 'timer-a', routes: ['roles'] } })).status).toBe(409);
    expect((await call('@/pages/api/cli/service-tokens', { method: 'DELETE', token: 'admin-token', query: { name: 'nobody' } })).status).toBe(404);
  });
});
