import fs from 'fs';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// First run with the local refusal on: setup from this host's own browser works while no password exists; the sign-in
// that follows from the same host is refused with its reason; once a password exists, setup stays closed.

const mockHome = vi.hoisted(() => ({ value: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const nodeFs = await import('fs');
  const nodePath = await import('path');
  if (!mockHome.value) mockHome.value = nodeFs.mkdtempSync(nodePath.join(actual.tmpdir(), 'first-run-'));
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/access-filter', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/access-filter')>()),
  updateAccessFromConfig: () => undefined,
}));

import { clearAuthCredentials } from '@/lib/auth-secret-holder';
import { resetAuthSessionStoreForTests } from '@/lib/auth-session-store';
import { CLIENT_HEADER, signClientHeader } from '@/lib/client-header';
import { initConfigStore, readConfig } from '@/lib/config-store';

const call = async (route: 'setup' | 'login', method: string, body: unknown, address = '127.0.0.1') => {
  const { default: handler } = route === 'setup' ? await import('@/pages/api/auth/setup') : await import('@/pages/api/auth/login');
  const state = { status: 0, body: {} as Record<string, unknown> };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(payload: Record<string, unknown>) { state.body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  const headers = { 'user-agent': 'Mozilla/5.0 Chrome/131', [CLIENT_HEADER]: signClientHeader(address) };
  await handler({ method, headers, body, query: {}, url: `/api/auth/${route}` } as unknown as NextApiRequest, res);
  return state;
};

beforeAll(async () => {
  await initConfigStore();
  clearAuthCredentials();
  delete process.env.__PMUX_BOUND_HOST;
  resetAuthSessionStoreForTests(path.join(mockHome.value, 'auth-first-run.sqlite'));
});
afterAll(() => {
  resetAuthSessionStoreForTests();
  fs.rmSync(mockHome.value, { recursive: true, force: true });
});

describe('first run with the local refusal on', () => {
  it('accepts setup from this host while no password exists, then keeps setup closed', async () => {
    expect((await call('setup', 'GET', undefined)).body).toMatchObject({ needsSetup: true });
    const setup = await call('setup', 'POST', { authPassword: 'first-password-123' });
    expect(setup).toMatchObject({ status: 200, body: { ok: true } });
    expect((await readConfig())?.authPassword).toMatch(/\S/);

    const signIn = await call('login', 'POST', { password: 'first-password-123' });
    expect(signIn).toMatchObject({ status: 403, body: { code: 'local-source' } });
    expect((await call('login', 'POST', { password: 'first-password-123' }, '192.0.2.44')).status).toBe(200);

    const again = await call('setup', 'POST', { authPassword: 'another-password-456' }, '192.0.2.44');
    expect(again).toMatchObject({ status: 400, body: { error: 'Setup already completed.' } });
    expect((await call('setup', 'GET', undefined)).body).toMatchObject({ needsSetup: false });
    expect((await call('login', 'POST', { password: 'another-password-456' }, '192.0.2.44')).status).toBe(401);
  });
});
