import { beforeEach, describe, expect, it, vi } from 'vitest';

const gate = vi.hoisted(() => ({ mode: 'warn' as 'off' | 'warn' | 'block' }));
vi.mock('@/lib/cli-token', () => ({ verifyTokenValue: (v: string) => v === 'admin-token' }));
vi.mock('@/lib/tab-token', () => ({
  resolveTabToken: (v: string) => (v === 'tab-token' ? { tabId: 'tab-a', record: { token: v, workspaceId: 'ws-a', sessionName: 'pt-ws-a-p-tab-a', createdAt: 'x' } } : null),
}));
vi.mock('@/lib/token-scope-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/token-scope-config')>()),
  noteTokenFileUse: () => gate.mode,
}));

const { authorizeStatusPost } = await import('@/lib/status-auth');
const { localHookHandler, localHookSession } = await import('@/lib/hook-dispatch');

describe('the session a local hook names, read beside the dispatch routing', () => {
  it.each([
    [{ provider: 'codex', tmuxSession: 'pt-c' }, {}, 'codex', 'pt-c'],
    [{ provider: 'grok', tmuxSession: 'pt-g' }, { session: 'pt-other' }, 'grok', 'pt-g'],
    [{ kind: 'tool', session: 'pt-t' }, { session: 'pt-other' }, 'claude-tool', 'pt-t'],
    [{ kind: 'stop', session: 'pt-s' }, {}, 'claude-stop', 'pt-s'],
    [{}, { event: 'stop', session: 'pt-b' }, 'claude', 'pt-b'],
    [{ provider: 'claude', kind: 'other' }, { session: 'pt-b' }, 'claude', 'pt-b'],
    [{ provider: '' }, { session: 'pt-e' }, 'claude', 'pt-e'],
    [{}, { event: 'poll', session: '' }, 'claude', null],
    [{ provider: 'codex' }, {}, 'codex', null],
    [{ provider: 'codex', tmuxSession: '' }, {}, 'codex', null],
  ])('query %j body %j goes to %s for %s', (query, body, handler, session) => {
    expect(localHookHandler(query)).toBe(handler);
    expect(localHookSession(query, body)).toBe(session);
  });
});

describe('who may post to a status route', () => {
  beforeEach(() => {
    gate.mode = 'warn';
  });

  it('a tab token for its own session', () => {
    expect(authorizeStatusPost('tab-token', 'pt-ws-a-p-tab-a', 'POST /api/status/hook')).toEqual({ ok: true, via: 'tab', tabId: 'tab-a', workspaceId: 'ws-a' });
  });

  it('refuses a tab token for another session, or for none, naming both', () => {
    expect(authorizeStatusPost('tab-token', 'pt-ws-b-p-tab-b', 'POST /api/status/hook')).toEqual({
      ok: false, reason: 'a tab token posts for its own session only: measured pt-ws-b-p-tab-b, expected pt-ws-a-p-tab-a',
    });
    expect(authorizeStatusPost('tab-token', null, 'POST /api/status/hook')).toMatchObject({ ok: false, reason: expect.stringContaining('the request names no session') });
  });

  it('refuses no token and an unknown token', () => {
    expect(authorizeStatusPost(undefined, 'pt-x', 'POST /api/status/hook')).toEqual({ ok: false, reason: 'no token' });
    expect(authorizeStatusPost('guess', 'pt-x', 'POST /api/status/hook')).toEqual({ ok: false, reason: 'unknown token' });
  });

  it('admits the host token file in warn and off, for any session; refuses it in block', () => {
    expect(authorizeStatusPost('admin-token', null, 'POST /api/status/hook')).toEqual({ ok: true, via: 'admin' });
    gate.mode = 'off';
    expect(authorizeStatusPost('admin-token', 'pt-any', 'POST /api/status/hook')).toEqual({ ok: true, via: 'admin' });
    gate.mode = 'block';
    expect(authorizeStatusPost('admin-token', 'pt-any', 'POST /api/status/statusline')).toMatchObject({
      ok: false, reason: expect.stringContaining('auth.token-file.mode is block'),
    });
  });
});
