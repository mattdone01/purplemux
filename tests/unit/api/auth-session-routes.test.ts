import fs from 'fs';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { NextRequest } from 'next/server';
import { SignJWT } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({
  loginRefusedSources: undefined as string[] | undefined,
  loginRefuseLocal: undefined as boolean | undefined,
}));
vi.mock('@/lib/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/config-store')>(),
  getConfig: async () => ({
    updatedAt: 't', loginRefusedSources: config.loginRefusedSources, loginRefuseLocal: config.loginRefuseLocal,
  }),
}));
// This host, as the login guard reads it: a LAN interface, two container bridges and a tailnet interface.
const HOST_INTERFACES = vi.hoisted(() => {
  const entry = (address: string, cidr: string, family: 'IPv4' | 'IPv6' = 'IPv4') =>
    ({ address, cidr, family, netmask: '', mac: '00:00:00:00:00:00', internal: false, ...(family === 'IPv6' ? { scopeid: 0 } : {}) });
  return {
    lo: [entry('127.0.0.1', '127.0.0.1/8'), entry('::1', '::1/128', 'IPv6')],
    eth0: [entry('192.0.2.6', '192.0.2.6/24')],
    docker0: [entry('172.17.0.1', '172.17.0.1/16')],
    'br-0a1b2c': [entry('172.18.0.1', '172.18.0.1/16')],
    tailscale0: [entry('100.64.0.10', '100.64.0.10/32'), entry('fd7a:115c:a1e0::10', 'fd7a:115c:a1e0::10/128', 'IPv6')],
  };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  const networkInterfaces = () => HOST_INTERFACES;
  return { ...actual, default: { ...actual, networkInterfaces }, networkInterfaces };
});
vi.mock('@/lib/cli-token', () => ({
  verifyTokenValue: (token: string | null | undefined) => token === 'admin-token',
  verifyCliToken: () => false,
}));

import { CLIENT_HEADER, signClientHeader } from '@/lib/client-header';
import { getAuthSessionStore, resetAuthSessionStoreForTests, RENEWAL_GRACE_MS } from '@/lib/auth-session-store';
import { resetLoginFailuresForTests, LOGIN_MAX_FAILURES } from '@/lib/login-guard';
import { hashPassword } from '@/lib/config-store';

const PHONE_UA = 'Dart/3.5 (dart:io)';
const LAPTOP_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const HOST = 'mux.test:8022';
const ORIGIN = `http://${HOST}`;
const PHONE_ADDR = '100.64.0.7';
const LAPTOP_ADDR = '100.64.0.9';

interface IResult {
  status: number;
  body: Record<string, unknown>;
  headers: Record<string, unknown>;
}

const callRoute = async (
  handler: (req: NextApiRequest, res: NextApiResponse) => unknown,
  init: { method?: string; headers?: Record<string, string | undefined>; body?: unknown },
): Promise<IResult> => {
  const result: IResult = { status: 0, body: {}, headers: {} };
  const res = {
    status(code: number) { result.status = code; return this; },
    json(payload: Record<string, unknown>) { result.body = payload; return this; },
    setHeader(name: string, value: unknown) { result.headers[name.toLowerCase()] = value; return this; },
  } as unknown as NextApiResponse;
  const headers = Object.fromEntries(Object.entries(init.headers ?? {}).filter(([, v]) => v !== undefined));
  await handler({ method: init.method ?? 'GET', headers, body: init.body, query: {}, url: '/test' } as unknown as NextApiRequest, res);
  return result;
};

const clientHeaders = (address: string | null, userAgent: string): Record<string, string> => ({
  'user-agent': userAgent,
  ...(address ? { [CLIENT_HEADER]: signClientHeader(address) } : {}),
});

const login = async (address: string | null, userAgent = PHONE_UA, password = 'correct-horse') => {
  const { default: handler } = await import('@/pages/api/auth/login');
  return callRoute(handler, { method: 'POST', headers: clientHeaders(address, userAgent), body: { password } });
};

const cookieOf = (result: IResult): string => {
  const header = String(result.headers['set-cookie'] ?? '');
  const match = /session-token=([^;]+)/.exec(header);
  if (!match) throw new Error(`no session cookie in ${header}`);
  return match[1];
};

const proxyGet = async (token: string | null, address = PHONE_ADDR, extra: Record<string, string> = {}) => {
  const { proxy } = await import('@/proxy');
  const headers: Record<string, string> = { ...clientHeaders(address, PHONE_UA), ...extra };
  if (token) headers.cookie = `session-token=${token}`;
  return proxy(new NextRequest('http://mux.test/api/mission-control/board', { headers }));
};

const events = () => getAuthSessionStore().recentEvents(200);

beforeAll(async () => {
  process.env.NEXTAUTH_SECRET = 'auth-session-routes-test-secret-0123456789';
  process.env.AUTH_PASSWORD = await hashPassword('correct-horse');
});

let storeDir = '';
beforeEach(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-routes-'));
  resetAuthSessionStoreForTests(path.join(storeDir, 'auth.sqlite'));
  resetLoginFailuresForTests();
  config.loginRefusedSources = undefined;
  config.loginRefuseLocal = undefined;
  delete process.env.__PMUX_BOUND_HOST;
});

afterEach(() => {
  vi.useRealTimers();
  resetAuthSessionStoreForTests();
  fs.rmSync(storeDir, { recursive: true, force: true });
});

describe('POST /api/auth/login', () => {
  it('records the sign-in with its jti, device and attested address', async () => {
    const result = await login(PHONE_ADDR);
    expect(result.status).toBe(200);
    const token = cookieOf(result);
    const [session] = getAuthSessionStore().listActive();
    expect(session).toMatchObject({ device: 'phone app', remoteAddr: PHONE_ADDR, userAgent: PHONE_UA });
    expect(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())).toMatchObject({ sub: 'user', jti: session.jti });
    expect(events()[0]).toMatchObject({ kind: 'login-ok', jti: session.jti, remoteAddr: PHONE_ADDR });
  });

  it('records a failed sign-in with its address and agent', async () => {
    expect((await login(PHONE_ADDR, PHONE_UA, 'wrong')).status).toBe(401);
    expect(events()[0]).toMatchObject({ kind: 'login-failed', remoteAddr: PHONE_ADDR, userAgent: PHONE_UA, detail: 'bad-password' });
  });

  it('drops a forged client header: the sign-in has no attested address, so it is refused, and the drop is logged', async () => {
    const { default: handler } = await import('@/pages/api/auth/login');
    const result = await callRoute(handler, {
      method: 'POST',
      headers: { 'user-agent': PHONE_UA, [CLIENT_HEADER]: `${PHONE_ADDR}|forged` },
      body: { password: 'correct-horse' },
    });
    expect(result.status).toBe(403);
    expect(result.body.code).toBe('address-unknown');
    expect(getAuthSessionStore().listActive()).toEqual([]);
    expect(events().map((e) => e.kind)).toEqual(expect.arrayContaining(['client-header-dropped', 'login-refused']));
  });

  it('limits failures per address: a locked-out address does not lock out the phone', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await login('100.64.0.66', LAPTOP_UA, 'wrong');
    expect((await login('100.64.0.66', LAPTOP_UA)).status).toBe(429);
    expect(events()[0]).toMatchObject({ kind: 'login-failed', detail: 'rate-limited', remoteAddr: '100.64.0.66' });
    expect((await login(PHONE_ADDR)).status).toBe(200);
  });

  it('limits an IPv6 client by its /64: a new address in the same block gets no fresh attempts', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) await login(`2001:db8:1:2::${(i + 1).toString(16)}`, LAPTOP_UA, 'wrong');
    expect((await login('2001:db8:1:2:ffff::1', LAPTOP_UA)).status).toBe(429);
    expect((await login('2001:db8:1:3::1', LAPTOP_UA)).status).toBe(200);
  });

  it('a success clears the failures of its own address', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await login(PHONE_ADDR, PHONE_UA, 'wrong');
    expect((await login(PHONE_ADDR)).status).toBe(200);
    for (let i = 0; i < LOGIN_MAX_FAILURES - 1; i++) await login(PHONE_ADDR, PHONE_UA, 'wrong');
    expect((await login(PHONE_ADDR)).status).toBe(200);
  });

  describe('this host\'s own sources are refused by default, with no config', () => {
    it.each([
      ['loopback', '127.0.0.1'],
      ['another loopback address', '127.0.0.77'],
      ['mapped loopback', '::ffff:127.0.0.1'],
      ['IPv6 loopback', '::1'],
      ['the host LAN address', '192.0.2.6'],
      ['the host tailnet address', '100.64.0.10'],
      ['the host tailnet IPv6 address', 'fd7a:115c:a1e0::10'],
      ['a container on the docker bridge', '172.17.0.3'],
      ['a container on a compose bridge', '172.18.5.9'],
    ])('refuses %s with 403 before it checks the password, and logs the refusal', async (_name, address) => {
      const result = await login(address, 'curl/8.5.0');
      expect(result.status).toBe(403);
      expect(result.body.code).toBe('local-source');
      expect(result.headers['set-cookie']).toBeUndefined();
      expect(events()[0]).toMatchObject({ kind: 'login-refused', remoteAddr: address, detail: 'local-source' });
      expect(getAuthSessionStore().listActive()).toEqual([]);
    });

    it('refuses a sign-in that reached the internal port with no attested address', async () => {
      const result = await login(null);
      expect(result.status).toBe(403);
      expect(result.body.code).toBe('address-unknown');
    });

    it('allows another LAN address and the phone and laptop on the tailnet', async () => {
      expect((await login('192.0.2.44', LAPTOP_UA)).status).toBe(200);
      expect((await login(PHONE_ADDR)).status).toBe(200);
      expect((await login(LAPTOP_ADDR, LAPTOP_UA)).status).toBe(200);
      expect(getAuthSessionStore().listActive()).toHaveLength(3);
    });

    it('keeps every refusal: repeats from one address within a minute add to the count of one row', async () => {
      await login('127.0.0.1');
      await login('127.0.0.1');
      await login('127.0.0.77');
      await login('192.0.2.6');
      const refusals = events().filter((e) => e.kind === 'login-refused');
      // All loopback is one client: 127.0.0.77 adds to the 127.0.0.1 row.
      expect(refusals.map((e) => [e.remoteAddr, e.count])).toEqual([['192.0.2.6', 1], ['127.0.0.1', 3]]);
    });

    it('allows loopback while the server listens on loopback alone, or when the config turns the refusal off', async () => {
      process.env.__PMUX_BOUND_HOST = '127.0.0.1';
      expect((await login('127.0.0.1', LAPTOP_UA)).status).toBe(200);
      delete process.env.__PMUX_BOUND_HOST;
      expect((await login('127.0.0.1', LAPTOP_UA)).status).toBe(403);
      config.loginRefuseLocal = false;
      expect((await login('127.0.0.1', LAPTOP_UA)).status).toBe(200);
      expect((await login('172.17.0.3', LAPTOP_UA)).status).toBe(200);
    });
  });

  describe('the other host\'s addresses (loginRefusedSources)', () => {
    beforeEach(() => {
      config.loginRefusedSources = ['192.0.2.155', '100.64.0.11', 'fd7a:115c:a1e0::11'];
    });

    it.each([
      ['the other host LAN address', '192.0.2.155'],
      ['the other host tailnet address', '100.64.0.11'],
      ['the other host tailnet IPv6 address', 'fd7a:115c:a1e0::11'],
    ])('refuses %s with 403 and logs it', async (_name, address) => {
      const result = await login(address, 'curl/8.5.0');
      expect(result.status).toBe(403);
      expect(result.body.code).toBe('refused-source');
      expect(events()[0]).toMatchObject({ kind: 'login-refused', remoteAddr: address, detail: 'refused-source' });
    });

    it('still refuses them with the local refusal off, and keeps the phone and the laptop working', async () => {
      config.loginRefuseLocal = false;
      expect((await login('192.0.2.155', LAPTOP_UA)).body.code).toBe('refused-source');
      expect((await login(null)).body.code).toBe('address-unknown');
      expect((await login(PHONE_ADDR)).status).toBe(200);
      expect((await login(LAPTOP_ADDR, LAPTOP_UA)).status).toBe(200);
    });
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the session, so the same cookie is refused afterwards', async () => {
    const token = cookieOf(await login(PHONE_ADDR));
    expect((await proxyGet(token)).status).toBe(200);
    const { default: handler } = await import('@/pages/api/auth/logout');
    const result = await callRoute(handler, { method: 'POST', headers: { cookie: `session-token=${token}`, ...clientHeaders(PHONE_ADDR, PHONE_UA) } });
    expect(result.status).toBe(200);
    expect(String(result.headers['set-cookie'])).toContain('Max-Age=0');
    expect(events()[0]).toMatchObject({ kind: 'logout', remoteAddr: PHONE_ADDR });
    expect((await proxyGet(token)).status).toBe(401);
    expect(events()[0]).toMatchObject({ kind: 'revoked-session' });
  });

  it('a GET clears the cookie but ends no session', async () => {
    const token = cookieOf(await login(PHONE_ADDR));
    const { default: handler } = await import('@/pages/api/auth/logout');
    await callRoute(handler, { method: 'GET', headers: { cookie: `session-token=${token}` } });
    expect((await proxyGet(token)).status).toBe(200);
  });
});

describe('the session check at the proxy', () => {
  it('refuses a token signed with another key and logs bad-signature with the address', async () => {
    const forged = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setJti('a'.repeat(32))
      .setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('a-guessed-key-a-guessed-key-a-guessed'));
    expect((await proxyGet(forged)).status).toBe(401);
    expect(events()[0]).toMatchObject({ kind: 'bad-signature', remoteAddr: PHONE_ADDR });
  });

  it('refuses a token signed with the right key but no jti (a token from before session records)', async () => {
    const legacy = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(process.env.NEXTAUTH_SECRET));
    expect((await proxyGet(legacy)).status).toBe(401);
    expect(events()[0]).toMatchObject({ kind: 'unknown-jti', detail: 'no jti' });
  });

  it('refuses a well-signed token whose jti the server never issued', async () => {
    const minted = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setJti('b'.repeat(32))
      .setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(process.env.NEXTAUTH_SECRET));
    expect((await proxyGet(minted)).status).toBe(401);
    expect(events()[0]).toMatchObject({ kind: 'unknown-jti', jti: 'b'.repeat(32) });
  });

  it('logs a CLI token that the proxy does not accept, and still accepts the admin token', async () => {
    expect((await proxyGet(null, PHONE_ADDR, { 'x-pmux-token': 'f'.repeat(64) })).status).toBe(401);
    expect(events()[0]).toMatchObject({ kind: 'token-rejected', detail: '/api/mission-control/board' });
    expect((await proxyGet(null, PHONE_ADDR, { 'x-pmux-token': 'admin-token' })).status).toBe(200);
  });

  it('logs a forged client header on the internal port', async () => {
    const { proxy } = await import('@/proxy');
    await proxy(new NextRequest('http://mux.test/api/mission-control/board', { headers: { [CLIENT_HEADER]: '192.0.2.1|nope' } }));
    expect(events()[0]).toMatchObject({ kind: 'client-header-dropped', remoteAddr: null });
  });
});

describe('the phone flow (purplemux-mobile AuthInterceptor)', () => {
  it('signs in, renews past half life with one child, keeps the old cookie for the grace, and signs in again after a revoke', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = new Date('2026-12-04T00:00:00Z').getTime();
    vi.setSystemTime(t0);
    const first = cookieOf(await login(PHONE_ADDR));
    const young = await proxyGet(first);
    expect(young.status).toBe(200);
    expect(young.headers.get('set-cookie')).toBeNull();

    vi.setSystemTime(t0 + 4 * 86400_000);
    const [a, b] = await Promise.all([proxyGet(first), proxyGet(first)]);
    const renewedA = /session-token=([^;]+)/.exec(a.headers.get('set-cookie') ?? '')?.[1];
    const renewedB = /session-token=([^;]+)/.exec(b.headers.get('set-cookie') ?? '')?.[1];
    expect(renewedA).toBeDefined();
    expect(renewedB).toBe(renewedA);
    expect(getAuthSessionStore().listActive()).toHaveLength(1);

    vi.setSystemTime(t0 + 4 * 86400_000 + RENEWAL_GRACE_MS - 1000);
    expect((await proxyGet(first)).status).toBe(200);
    vi.setSystemTime(t0 + 4 * 86400_000 + RENEWAL_GRACE_MS);
    const late = await proxyGet(first);
    expect(late.status).toBe(401);
    // The interceptor retires the session only when a 401 clears the cookie; without that it signs in again.
    expect(late.headers.get('set-cookie')).toBeNull();
    expect((await proxyGet(renewedA!)).status).toBe(200);

    const [session] = getAuthSessionStore().listActive();
    getAuthSessionStore().revokeChain(session.jti, 'owner', null);
    const revoked = await proxyGet(renewedA!);
    expect(revoked.status).toBe(401);
    expect(revoked.headers.get('set-cookie')).toBeNull();
    const again = cookieOf(await login(PHONE_ADDR));
    expect((await proxyGet(again)).status).toBe(200);
  });
});

describe('the signed-in devices routes', () => {
  const sessionsHandler = async () => (await import('@/pages/api/auth/sessions/index')).default;
  const revokeHandler = async () => (await import('@/pages/api/auth/sessions/revoke')).default;
  const asHuman = (token: string, extra: Record<string, string> = {}) =>
    ({ cookie: `session-token=${token}`, host: HOST, ...clientHeaders(LAPTOP_ADDR, LAPTOP_UA), ...extra });

  it('lists each signed-in device and marks the caller', async () => {
    const laptop = cookieOf(await login(LAPTOP_ADDR, LAPTOP_UA));
    cookieOf(await login(PHONE_ADDR));
    const result = await callRoute(await sessionsHandler(), { headers: asHuman(laptop) });
    expect(result.status).toBe(200);
    const devices = result.body.devices as Array<Record<string, unknown>>;
    expect(devices.map((d) => [d.device, d.remoteAddr, d.current]).sort()).toEqual([
      ['phone app', PHONE_ADDR, false],
      ['web: Chrome on macOS', LAPTOP_ADDR, true],
    ]);
    const store = getAuthSessionStore();
    expect(devices.map((d) => d.id).sort()).toEqual(store.listActive().map((s) => s.sessionId).sort());
    for (const session of store.listActive()) expect(JSON.stringify(result.body)).not.toContain(session.jti);
  });

  it('serves the key fingerprint and its last 10 changes to an owner web session, never the key', async () => {
    const { keyFingerprint } = await import('@/lib/auth-session-store');
    const store = getAuthSessionStore();
    for (let i = 0; i < 11; i++) store.recordKeyChange('rotation', `earlier-key-${i}`, 1_000 + i);
    store.recordKeyChange('password-change', process.env.NEXTAUTH_SECRET!, 5_000);
    const laptop = cookieOf(await login(LAPTOP_ADDR, LAPTOP_UA));
    const result = await callRoute(await sessionsHandler(), { headers: asHuman(laptop) });
    const key = result.body.key as { fingerprint: string; changes: Array<{ cause: string; fingerprint: string }> };
    expect(key.fingerprint).toBe(keyFingerprint(process.env.NEXTAUTH_SECRET!));
    expect(key.changes).toHaveLength(10);
    expect(key.changes[0]).toMatchObject({ cause: 'password-change', fingerprint: key.fingerprint });
    expect(key.changes[1].fingerprint).toBe(keyFingerprint('earlier-key-10'));
    const text = JSON.stringify(result.body);
    expect(text).not.toContain(process.env.NEXTAUTH_SECRET!);
    for (const event of result.body.events as Array<Record<string, unknown>>) expect(event).not.toHaveProperty('fingerprint');
    // No token route reaches it: the route takes a cookie session only.
    for (const headers of [{ 'x-pmux-token': 'admin-token' }, { authorization: 'Bearer admin-token' }, {}]) {
      const refused = await callRoute(await sessionsHandler(), { headers });
      expect(refused.status).toBe(401);
      expect(JSON.stringify(refused.body)).not.toContain(key.fingerprint);
    }
  });

  it('serves the last auth events, newest first, with no jti', async () => {
    const laptop = cookieOf(await login(LAPTOP_ADDR, LAPTOP_UA));
    await login(PHONE_ADDR, PHONE_UA, 'wrong');
    await login('127.0.0.1', 'curl/8.5.0');
    const result = await callRoute(await sessionsHandler(), { headers: asHuman(laptop) });
    const served = result.body.events as Array<Record<string, unknown>>;
    expect(served.map((e) => e.kind)).toEqual(['login-refused', 'login-failed', 'login-ok']);
    expect(served[0]).toMatchObject({ remoteAddr: '127.0.0.1', device: 'other: curl', detail: 'local-source', count: 1 });
    expect(served[2].sessionId).toBe(getAuthSessionStore().listActive()[0].sessionId);
    for (const event of served) expect(event).not.toHaveProperty('jti');
    for (let i = 0; i < 60; i++) getAuthSessionStore().record('logout', { client: null, detail: `n${i}` });
    const capped = await callRoute(await sessionsHandler(), { headers: asHuman(laptop) });
    expect(capped.body.events).toHaveLength(50);
    expect((capped.body.events as Array<{ detail: string }>)[0].detail).toBe('n59');
  });

  it('refuses a caller with no session, and a CLI token in place of one', async () => {
    expect((await callRoute(await sessionsHandler(), { headers: {} })).status).toBe(401);
    expect((await callRoute(await sessionsHandler(), { headers: { 'x-pmux-token': 'admin-token' } })).status).toBe(401);
    expect((await callRoute(await sessionsHandler(), { method: 'POST', headers: {} })).status).toBe(405);
  });

  it('signs another device out, and the device is refused at once', async () => {
    const laptop = cookieOf(await login(LAPTOP_ADDR, LAPTOP_UA));
    const phone = cookieOf(await login(PHONE_ADDR));
    const phoneSession = getAuthSessionStore().listActive().find((s) => s.device === 'phone app')!;
    const phoneId = phoneSession.sessionId;
    const byJti = await callRoute(await revokeHandler(), {
      method: 'POST', headers: asHuman(laptop, { origin: ORIGIN }), body: { id: phoneSession.jti },
    });
    expect(byJti.status).toBe(404);
    const result = await callRoute(await revokeHandler(), { method: 'POST', headers: asHuman(laptop, { origin: ORIGIN }), body: { id: phoneId } });
    expect(result).toMatchObject({ status: 200, body: { revoked: 1, self: false } });
    expect(result.headers['set-cookie']).toBeUndefined();
    expect((await proxyGet(phone)).status).toBe(401);
    expect(events().find((e) => e.kind === 'revoke')).toMatchObject({ sessionId: phoneId, remoteAddr: LAPTOP_ADDR, detail: 'reason=owner' });
  });

  it('signing out this device clears its cookie', async () => {
    const laptop = cookieOf(await login(LAPTOP_ADDR, LAPTOP_UA));
    const id = getAuthSessionStore().listActive()[0].sessionId;
    const result = await callRoute(await revokeHandler(), { method: 'POST', headers: asHuman(laptop, { origin: ORIGIN }), body: { id } });
    expect(result.body).toMatchObject({ self: true });
    expect(String(result.headers['set-cookie'])).toContain('Max-Age=0');
  });

  it('refuses a cross-origin revoke, a bad id, an unknown id and a GET', async () => {
    const laptop = cookieOf(await login(LAPTOP_ADDR, LAPTOP_UA));
    const id = getAuthSessionStore().listActive()[0].sessionId;
    const handler = await revokeHandler();
    expect((await callRoute(handler, { method: 'POST', headers: asHuman(laptop, { origin: 'http://evil.test' }), body: { id } })).status).toBe(403);
    expect((await callRoute(handler, { method: 'POST', headers: asHuman(laptop), body: { id } })).status).toBe(403);
    expect((await callRoute(handler, { method: 'POST', headers: asHuman(laptop, { origin: ORIGIN }), body: { id: 'x' } })).status).toBe(400);
    expect((await callRoute(handler, { method: 'POST', headers: asHuman(laptop, { origin: ORIGIN }), body: { id: 'c'.repeat(32) } })).status).toBe(404);
    expect((await callRoute(handler, { method: 'GET', headers: asHuman(laptop) })).status).toBe(405);
    expect((await callRoute(handler, { method: 'POST', headers: { origin: ORIGIN, host: HOST }, body: { id } })).status).toBe(401);
    expect(getAuthSessionStore().listActive()).toHaveLength(1);
  });
});
