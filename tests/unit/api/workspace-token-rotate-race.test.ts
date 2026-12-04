import fs from 'fs';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

// Workspace token rotation against a hook-time mint in flight (S12 r2): a tab-identity call whose scope was resolved
// with the old workspace token before a rotation must not mint a hook-time tab token after it.

const gate = vi.hoisted(() => {
  let release = () => {};
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
});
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
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findTabBySessionName: async () => {
    await gate.promise;
    return { id: 'tab-h9', panelType: 'claude-code' };
  },
}));
vi.mock('@/lib/cli-token', () => ({
  verifyTokenValue: (token: string | null | undefined) => token === 'admin-token',
  verifyCliToken: () => false,
}));

import { signSessionToken } from '@/lib/auth';
import { setAuthCredentials } from '@/lib/auth-secret-holder';
import { resetAuthSessionStoreForTests } from '@/lib/auth-session-store';
import { CLIENT_HEADER, signClientHeader } from '@/lib/client-header';
import { getTabTokenRecord } from '@/lib/tab-token';
import { getWorkspaceToken, resolveCliScope } from '@/lib/workspace-token';

const HOST = 'mux.test:8022';
const ORIGIN = `http://${HOST}`;
const LAPTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const LAPTOP = { remoteAddr: '100.64.0.9', userAgent: LAPTOP_UA, device: 'web: Chrome on macOS' };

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
it('refuses a tab-identity mint whose scope was resolved before a rotation and that completes after it', async () => {
  const old = getWorkspaceToken('ws-a');
  const { default: identity } = await import('@/pages/api/cli/tab-identity');
  const state = { status: 0, body: {} as Record<string, unknown> };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(payload: Record<string, unknown>) { state.body = payload; return this; },
    setHeader() { return this; },
    once() { return this; },
  } as unknown as NextApiResponse;
  const pending = identity({
    method: 'POST', headers: { 'x-pmux-token': old }, body: { session: 'pt-ws-a-pane-1-tab-h9' }, query: {}, url: '/api/cli/tab-identity',
  } as unknown as NextApiRequest, res);
  const rotated = await call('ws-a', await owner());
  expect(rotated.status).toBe(200);
  expect(scopeOf(old)).toBeNull();
  gate.release();
  await pending;
  expect(state).toMatchObject({ status: 403, body: { code: 'forbidden' } });
  expect(state.body.token).toBeUndefined();
  expect(getTabTokenRecord('tab-h9')).toBeNull();
});
