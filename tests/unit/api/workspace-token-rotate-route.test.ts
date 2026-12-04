import fs from 'fs';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Workspace token rotation: an owner web session ends one workspace's token; every token kind is refused; a tab that
// holds its own launch token keeps working; the workspace's hook-time tab tokens end; a pane with only the old
// workspace token is refused afterwards.

const mockHome = vi.hoisted(() => ({ value: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const nodeFs = await import('fs');
  const nodePath = await import('path');
  if (!mockHome.value) mockHome.value = nodeFs.mkdtempSync(nodePath.join(actual.tmpdir(), 'ws-token-rotate-'));
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceById: async (id: string) => (['ws-a', 'ws-b'].includes(id) ? { id, name: id.toUpperCase() } : undefined),
}));
vi.mock('@/lib/cli-token', () => ({
  verifyTokenValue: (token: string | null | undefined) => token === 'admin-token',
  verifyCliToken: () => false,
}));

import { signSessionToken } from '@/lib/auth';
import { setAuthCredentials } from '@/lib/auth-secret-holder';
import { getAuthSessionStore, resetAuthSessionStoreForTests } from '@/lib/auth-session-store';
import { CLIENT_HEADER, signClientHeader } from '@/lib/client-header';
import { ensureTabToken, getTabTokenRecord, mintHookTabToken } from '@/lib/tab-token';
import { getWorkspaceToken, resolveCliScope } from '@/lib/workspace-token';

const HOST = 'mux.test:8022';
const ORIGIN = `http://${HOST}`;
const LAPTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const LAPTOP = { remoteAddr: '100.64.0.9', userAgent: LAPTOP_UA, device: 'web: Chrome on macOS' };
const TOKENS_FILE = () => path.join(mockHome.value, '.purplemux', 'workspace-tokens.json');

const call = async (workspaceId: string, headers: Record<string, string>, method = 'POST') => {
  const { default: handler } = await import('@/pages/api/workspace/[workspaceId]/token/rotate');
  const state = { status: 0, body: {} as Record<string, unknown> };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(payload: Record<string, unknown>) { state.body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  await handler({ method, headers, query: { workspaceId }, body: {}, url: `/api/workspace/${workspaceId}/token/rotate` } as unknown as NextApiRequest, res);
  return state;
};

/** A CLI request carrying `token`, as resolveCliScope reads it. */
const scopeOf = (token: string) =>
  resolveCliScope({ headers: { 'x-pmux-token': token }, url: '/api/cli/tabs' } as unknown as NextApiRequest);

const owner = async (extra: Record<string, string> = {}) => ({
  cookie: `session-token=${await signSessionToken(LAPTOP)}`,
  host: HOST,
  origin: ORIGIN,
  'user-agent': LAPTOP_UA,
  [CLIENT_HEADER]: signClientHeader(LAPTOP.remoteAddr),
  ...extra,
});

beforeAll(() => {
  setAuthCredentials({ passwordHash: 'unused', secret: 'ws-token-rotate-test-secret-0123456789abcdef' });
});
let storeCount = 0;
beforeEach(() => {
  storeCount += 1;
  resetAuthSessionStoreForTests(path.join(mockHome.value, `auth-test-${storeCount}.sqlite`));
});
afterAll(() => {
  resetAuthSessionStoreForTests();
  fs.rmSync(mockHome.value, { recursive: true, force: true });
});

describe('POST /api/workspace/{id}/token/rotate', () => {
  it('refuses every token kind, no session and another origin, and changes nothing', async () => {
    const workspaceToken = getWorkspaceToken('ws-a');
    const tabToken = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-r1' }, 'pt-ws-a-pane-1-tab-r1');
    const refusals: Array<[string, Record<string, string>, number]> = [
      ['no session', { host: HOST, origin: ORIGIN }, 401],
      ['the admin token', { host: HOST, origin: ORIGIN, 'x-pmux-token': 'admin-token' }, 401],
      ['the workspace token', { host: HOST, origin: ORIGIN, 'x-pmux-token': workspaceToken }, 401],
      ['a tab token', { host: HOST, origin: ORIGIN, 'x-pmux-token': tabToken }, 401],
      ['a bearer token', { host: HOST, origin: ORIGIN, authorization: `Bearer ${workspaceToken}` }, 401],
      ['a session token as a header', { host: HOST, origin: ORIGIN, 'x-pmux-token': await signSessionToken(LAPTOP) }, 401],
      ['another origin', await owner({ origin: 'http://evil.test' }), 403],
      ['a cross-site fetch', await owner({ 'sec-fetch-site': 'cross-site' }), 403],
      ['no origin', { ...(await owner()), origin: '' }, 403],
    ];
    for (const [name, headers, status] of refusals) {
      const cleaned = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== ''));
      expect((await call('ws-a', cleaned)).status, name).toBe(status);
    }
    expect((await call('ws-a', await owner(), 'GET')).status).toBe(405);
    expect(getWorkspaceToken('ws-a')).toBe(workspaceToken);
    expect(scopeOf(workspaceToken)).toEqual({ type: 'workspace', workspaceId: 'ws-a' });
    expect(getAuthSessionStore().recentEvents().some((e) => e.kind === 'workspace-token-rotated')).toBe(false);
  });

  it('rotates for an owner session: the old token is refused, the next launch gets a new one, a live tab token works', async () => {
    const old = getWorkspaceToken('ws-a');
    const other = getWorkspaceToken('ws-b');
    const tabToken = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-r2' }, 'pt-ws-a-pane-1-tab-r2');

    const result = await call('ws-a', await owner());
    expect(result).toMatchObject({ status: 200, body: { ok: true, workspaceId: 'ws-a', revoked: true } });

    // An old pane that falls back to PMUX_TOKEN is refused, and the refusal is recorded.
    expect(scopeOf(old)).toBeNull();
    expect(getAuthSessionStore().recentEvents()[0]).toMatchObject({ kind: 'token-rejected' });
    expect(fs.readFileSync(TOKENS_FILE(), 'utf8')).not.toContain(old);
    // A live tab keeps its own tab token.
    expect(scopeOf(tabToken)).toMatchObject({ type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-r2', tabVerified: true });
    // The next tab launch mints a new workspace token; another workspace is untouched.
    const fresh = getWorkspaceToken('ws-a');
    expect(fresh).not.toBe(old);
    expect(scopeOf(fresh)).toEqual({ type: 'workspace', workspaceId: 'ws-a' });
    expect(getWorkspaceToken('ws-b')).toBe(other);
    // The file stays owner-only after the rewrite.
    expect(fs.statSync(TOKENS_FILE()).mode & 0o777).toBe(0o600);
  });

  it('ends the workspace hook-time tab tokens, and keeps launch tokens and other workspaces', async () => {
    getWorkspaceToken('ws-a');
    const launch = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-l3' }, 'pt-ws-a-pane-1-tab-l3');
    const hook = await mintHookTabToken({ workspaceId: 'ws-a', tabId: 'tab-h3' }, 'pt-ws-a-pane-1-tab-h3');
    const otherHook = await mintHookTabToken({ workspaceId: 'ws-b', tabId: 'tab-h4' }, 'pt-ws-b-pane-1-tab-h4');
    if (!hook.ok || !otherHook.ok) throw new Error('hook tokens were not minted');
    expect(scopeOf(hook.token)).toMatchObject({ workspaceId: 'ws-a', tabId: 'tab-h3', tabIdentity: 'hook' });

    const result = await call('ws-a', await owner());
    expect(result).toMatchObject({ status: 200, body: { ok: true, revoked: true, hookTabTokensRevoked: 1 } });

    expect(scopeOf(hook.token)).toBeNull();
    expect(getTabTokenRecord('tab-h3')).toBeNull();
    expect(scopeOf(launch)).toMatchObject({ workspaceId: 'ws-a', tabId: 'tab-l3', tabIdentity: 'launch' });
    expect(scopeOf(otherHook.token)).toMatchObject({ workspaceId: 'ws-b', tabId: 'tab-h4', tabIdentity: 'hook' });
    expect(getAuthSessionStore().recentEvents().find((e) => e.kind === 'workspace-token-rotated')!.detail)
      .toBe('workspace=ws-a had-token=yes hook-tab-tokens=1');
  });

  it('records who rotated which workspace and when, with no token in the row or the log', async () => {
    const old = getWorkspaceToken('ws-a');
    const before = Date.now();
    await call('ws-a', await owner());
    const store = getAuthSessionStore();
    const row = store.recentEvents().find((e) => e.kind === 'workspace-token-rotated')!;
    const [session] = store.listActive();
    expect(row).toMatchObject({
      sessionId: session.sessionId, remoteAddr: LAPTOP.remoteAddr, userAgent: LAPTOP_UA, detail: 'workspace=ws-a had-token=yes hook-tab-tokens=0',
    });
    expect(row.at).toBeGreaterThanOrEqual(before);
    expect(JSON.stringify(row)).not.toContain(old);
  });

  it('answers 404 for an unknown workspace, and rotates a workspace that had no token yet', async () => {
    expect((await call('ws-zz', await owner())).status).toBe(404);
    expect((await call('ws-b', await owner())).body).toMatchObject({ ok: true, revoked: true });
    expect((await call('ws-b', await owner())).body).toMatchObject({ ok: true, revoked: false });
    expect(getAuthSessionStore().recentEvents()[0].detail).toBe('workspace=ws-b had-token=no hook-tab-tokens=0');
  });

  it('keeps the token and the hook-time tab tokens when a file cannot be written, and says so', async () => {
    const old = getWorkspaceToken('ws-a');
    const hook = await mintHookTabToken({ workspaceId: 'ws-a', tabId: 'tab-h5' }, 'pt-ws-a-pane-1-tab-h5');
    if (!hook.ok) throw new Error('hook token was not minted');
    const dir = path.dirname(TOKENS_FILE());
    fs.chmodSync(dir, 0o500);
    try {
      const result = await call('ws-a', await owner());
      expect(result).toMatchObject({ status: 500, body: { code: 'storage-unavailable' } });
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    expect(scopeOf(old)).toEqual({ type: 'workspace', workspaceId: 'ws-a' });
    expect(scopeOf(hook.token)).toMatchObject({ workspaceId: 'ws-a', tabId: 'tab-h5', tabIdentity: 'hook' });
    expect(getAuthSessionStore().recentEvents().some((e) => e.kind === 'workspace-token-rotated')).toBe(false);
  });

  it('keeps the token when only the workspace token file cannot be written, and says the hook-time tokens ended', async () => {
    const old = getWorkspaceToken('ws-a');
    const hook = await mintHookTabToken({ workspaceId: 'ws-a', tabId: 'tab-h6' }, 'pt-ws-a-pane-1-tab-h6');
    if (!hook.ok) throw new Error('hook token was not minted');
    // The hook-time token of the test before (its rotation failed) is still live, and ends here too.
    const ended = getTabTokenRecord('tab-h5') ? 2 : 1;
    const tmp = `${TOKENS_FILE()}.tmp`;
    fs.mkdirSync(tmp);
    try {
      const result = await call('ws-a', await owner());
      expect(result).toMatchObject({ status: 500, body: { code: 'storage-unavailable', hookTabTokensRevoked: ended } });
      expect(String(result.body.error)).toContain(`${ended} hook-time tab token(s) ended`);
    } finally {
      fs.rmdirSync(tmp);
    }
    expect(scopeOf(hook.token)).toBeNull();
    expect(scopeOf(old)).toEqual({ type: 'workspace', workspaceId: 'ws-a' });
    expect(JSON.parse(fs.readFileSync(TOKENS_FILE(), 'utf8'))['ws-a']).toBe(old);
  });

  it('writes the token file durably: the data, then the rename, then the directory reach the disk', async () => {
    getWorkspaceToken('ws-a');
    const dir = path.dirname(TOKENS_FILE());
    const steps: string[] = [];
    const fds = new Map<number, string>();
    const original = { open: fs.openSync, write: fs.writeSync, fsync: fs.fsyncSync, rename: fs.renameSync };
    const spies = [
      vi.spyOn(fs, 'openSync').mockImplementation(((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
        const fd = original.open(file, flags, mode);
        if (String(file) === dir) fds.set(fd, 'dir');
        else if (String(file) === `${TOKENS_FILE()}.tmp`) fds.set(fd, 'file');
        if (fds.has(fd)) steps.push(`open-${fds.get(fd)}`);
        return fd;
      }) as typeof fs.openSync),
      vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, ...rest: unknown[]) => {
        if (fds.has(fd)) steps.push(`write-${fds.get(fd)}`);
        return (original.write as (...a: unknown[]) => number)(fd, ...rest);
      }) as typeof fs.writeSync),
      vi.spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
        if (fds.has(fd)) steps.push(`fsync-${fds.get(fd)}`);
        original.fsync(fd);
      }),
      vi.spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === TOKENS_FILE()) steps.push('rename');
        original.rename(from, to);
      }),
    ];
    try {
      expect((await call('ws-a', await owner())).status).toBe(200);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(steps).toEqual(['open-file', 'write-file', 'fsync-file', 'rename', 'open-dir', 'fsync-dir']);
  });
});
