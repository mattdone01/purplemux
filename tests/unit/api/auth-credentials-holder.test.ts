import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IConfigData } from '@/lib/config-store';

// S2 hardening: the login password hash and the session key live in the in-memory holder, never in process.env. The
// server still reads them at start, logs in, signs and verifies sessions, and setup and a password change update
// the holder. Every value is invented.

const stored = vi.hoisted(() => ({ config: null as Record<string, unknown> | null }));

vi.mock('@/lib/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/config-store')>();
  return {
    ...actual,
    readConfig: vi.fn(async () => (stored.config ? { ...stored.config } : null)),
    getConfig: vi.fn(async () => ({ updatedAt: 't', ...(stored.config ?? {}) })),
    updateConfig: vi.fn(async (updates: Partial<IConfigData>) => { stored.config = { ...(stored.config ?? {}), ...updates }; }),
    needsSetup: vi.fn(async () => !actual.isHashedPassword(stored.config?.authPassword as string | undefined)),
  };
});

const { initAuthCredentials } = await import('@/lib/auth-credentials');
const { authPasswordHash, authSessionSecret, clearAuthCredentials, isAuthInitMode } = await import('@/lib/auth-secret-holder');
const { hashPassword } = await import('@/lib/config-store');
const { SESSION_COOKIE, verifyRequestSession, verifySessionToken } = await import('@/lib/auth');
const { default: login } = await import('@/pages/api/auth/login');
const { default: setup } = await import('@/pages/api/auth/setup');
const { default: config } = await import('@/pages/api/config');
const { CLIENT_HEADER, signClientHeader } = await import('@/lib/client-header');
// Every request carries the address the outer server attests, from a LAN device (a sign-in from the server's own
// machine is refused by the login policy).
const CLIENT = { [CLIENT_HEADER]: signClientHeader('192.0.2.44') };

const CRED_NAMES = ['NEXTAUTH_SECRET', 'AUTH_PASSWORD', 'INIT_PASSWORD'];
const saved = { ...process.env };

const call = async (handler: (req: NextApiRequest, res: NextApiResponse) => unknown, req: Record<string, unknown>) => {
  const state = { status: 0, body: undefined as unknown, cookie: '' };
  const res = {
    status(c: number) { state.status = c; return this; },
    json(b: unknown) { state.body = b; return this; },
    setHeader(name: string, value: string) { if (name === 'Set-Cookie') state.cookie = value; return this; },
  } as unknown as NextApiResponse;
  const headers = { ...CLIENT, ...((req.headers as Record<string, string> | undefined) ?? {}) };
  await handler({ query: {}, socket: {}, ...req, headers } as unknown as NextApiRequest, res);
  return state;
};

const cookieOf = (setCookie: string) => setCookie.split(';')[0];
const expectNoCredentialInEnv = () => { for (const name of CRED_NAMES) expect(process.env).not.toHaveProperty(name); };

beforeEach(() => {
  stored.config = null;
  clearAuthCredentials();
  for (const name of CRED_NAMES) delete process.env[name];
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  clearAuthCredentials();
});

describe('the login credentials live in the holder', () => {
  it('a configured server: start reads them into the holder, login signs a session that verifies, process.env holds neither', async () => {
    stored.config = { authPassword: await hashPassword('invented-password-1'), authSecret: 'invented-session-key-aaaaaaaaaaaaaaaa' };
    process.env.INIT_PASSWORD = 'invented-ignored-init';
    expect(await initAuthCredentials()).toMatchObject({ init: false });
    expect(authSessionSecret()).toBe('invented-session-key-aaaaaaaaaaaaaaaa');
    expect(isAuthInitMode()).toBe(false);
    expectNoCredentialInEnv();

    expect((await call(login, { method: 'POST', body: { password: 'wrong-password' } })).status).toBe(401);
    const ok = await call(login, { method: 'POST', body: { password: 'invented-password-1' } });
    expect(ok.status).toBe(200);
    expect(ok.cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(await verifyRequestSession(cookieOf(ok.cookie))).toBe(true);
    expectNoCredentialInEnv();
  });

  it('first-run mode: INIT_PASSWORD is read once into the holder and leaves the environment; setup ends the mode', async () => {
    process.env.INIT_PASSWORD = 'invented-init-password';
    expect(await initAuthCredentials()).toMatchObject({ init: true });
    expect(isAuthInitMode()).toBe(true);
    expectNoCredentialInEnv();
    const session = await call(login, { method: 'POST', body: { password: 'invented-init-password' } });
    expect(session.status).toBe(200);

    expect((await call(setup, { method: 'POST', body: { authPassword: 'invented-password-2' } })).status).toBe(401);
    const done = await call(setup, { method: 'POST', body: { authPassword: 'invented-password-2' }, headers: { cookie: cookieOf(session.cookie) } });
    expect(done.status).toBe(200);
    expect(isAuthInitMode()).toBe(false);
    expect(authPasswordHash()).toBe(stored.config!.authPassword);
    expect(authSessionSecret()).toBe(stored.config!.authSecret);
    expectNoCredentialInEnv();
    // The key is new, so the init session no longer verifies; the new password logs in.
    expect(await verifyRequestSession(cookieOf(session.cookie))).toBe(false);
    expect((await call(login, { method: 'POST', body: { password: 'invented-password-2' } })).status).toBe(200);
  });

  it('a password change through PATCH /api/config updates the holder and nothing in process.env', async () => {
    stored.config = { authPassword: await hashPassword('invented-password-3'), authSecret: 'invented-session-key-bbbbbbbbbbbbbbbb' };
    await initAuthCredentials();
    const before = await call(login, { method: 'POST', body: { password: 'invented-password-3' } });
    const token = cookieOf(before.cookie).split('=')[1];
    expect(await verifySessionToken(token)).not.toBeNull();

    expect((await call(config, { method: 'PATCH', body: { authPassword: 'invented-password-4' } })).status).toBe(200);
    expect(authSessionSecret()).not.toBe('invented-session-key-bbbbbbbbbbbbbbbb');
    expect(authSessionSecret()).toBe(stored.config!.authSecret);
    expect(await verifySessionToken(token)).toBeNull();
    expect((await call(login, { method: 'POST', body: { password: 'invented-password-4' } })).status).toBe(200);
    expectNoCredentialInEnv();
  });

  it('with no credentials set, no session signs a token that verifies and login refuses', async () => {
    expect(await initAuthCredentials()).toBeNull();
    expect((await call(login, { method: 'POST', body: { password: 'anything-at-all' } })).status).toBe(401);
    expect(await verifyRequestSession(`${SESSION_COOKIE}=invented.not.a.token`)).toBe(false);
  });
});
