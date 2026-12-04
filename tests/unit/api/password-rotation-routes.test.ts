import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authSessionSecret } from '@/lib/auth-secret-holder';

// A new password starts a new session key; every sign-in made before it ends, with its open sockets.

const mocks = vi.hoisted(() => ({
  sessionKeyChanged: vi.fn(),
  updateConfig: vi.fn(async () => undefined),
  needsSetup: vi.fn(async () => true),
}));
vi.mock('@/lib/config-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config-store')>()),
  updateConfig: mocks.updateConfig,
  needsSetup: mocks.needsSetup,
  hashPassword: async (password: string) => `scrypt:${password}`,
}));
vi.mock('@/lib/auth', () => ({ verifyRequestSession: async () => true, sessionKeyChanged: mocks.sessionKeyChanged }));

const call = async (path: string, method: string, body: unknown) => {
  const { default: handler } = await import(path);
  const state = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  await handler({ method, headers: {}, query: {}, body, socket: {} } as unknown as NextApiRequest, res);
  return state;
};

beforeEach(() => {
  mocks.sessionKeyChanged.mockClear();
  mocks.updateConfig.mockClear();
});

describe('PATCH /api/config', () => {
  it('ends every session when the password changes', async () => {
    const result = await call('@/pages/api/config', 'PATCH', { authPassword: 'new-password' });
    expect(result.status).toBe(200);
    expect(mocks.updateConfig).toHaveBeenCalledWith(expect.objectContaining({ authPassword: 'scrypt:new-password' }));
    expect(mocks.sessionKeyChanged).toHaveBeenCalledExactlyOnceWith('password-change', authSessionSecret());
    expect(mocks.updateConfig).toHaveBeenCalledWith(expect.objectContaining({ authSecret: authSessionSecret() }));
  });

  it('ends no session for another change, or for an empty password', async () => {
    expect((await call('@/pages/api/config', 'PATCH', { locale: 'en' })).status).toBe(200);
    expect((await call('@/pages/api/config', 'PATCH', { authPassword: '' })).status).toBe(200);
    expect(mocks.sessionKeyChanged).not.toHaveBeenCalled();
  });

  it('never writes the sign-in source keys', async () => {
    await call('@/pages/api/config', 'PATCH', { loginRefusedSources: [], loginRefuseLocal: false, locale: 'en' });
    expect(mocks.updateConfig).toHaveBeenCalledWith({ locale: 'en' });
  });
});

describe('POST /api/auth/setup', () => {
  it('ends every session made before the first password', async () => {
    mocks.needsSetup.mockResolvedValueOnce(true);
    const result = await call('@/pages/api/auth/setup', 'POST', { authPassword: 'first-password' });
    expect(result.status).toBe(200);
    expect(mocks.sessionKeyChanged).toHaveBeenCalledExactlyOnceWith('setup', authSessionSecret());
  });

  it('ends no session when setup is refused', async () => {
    mocks.needsSetup.mockResolvedValueOnce(false);
    expect((await call('@/pages/api/auth/setup', 'POST', { authPassword: 'x' })).status).toBe(400);
    expect((await call('@/pages/api/auth/setup', 'POST', {})).status).toBe(400);
    expect(mocks.sessionKeyChanged).not.toHaveBeenCalled();
  });
});

describe('sessionKeyChanged', () => {
  it('records the change and ends every session', async () => {
    const { sessionKeyChanged } = await vi.importActual<typeof import('@/lib/auth')>('@/lib/auth');
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const { getAuthSessionStore, keyFingerprint, resetAuthSessionStoreForTests } = await import('@/lib/auth-session-store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-change-'));
    resetAuthSessionStoreForTests(path.join(dir, 'auth.sqlite'));
    try {
      const store = getAuthSessionStore();
      const grant = store.create({ remoteAddr: null, userAgent: null, device: 'unknown' });
      sessionKeyChanged('password-change', 'a-new-key-0123456789');
      expect(store.keyChanges()[0]).toMatchObject({ cause: 'password-change', fingerprint: keyFingerprint('a-new-key-0123456789') });
      expect(store.check(grant.jti)).toEqual({ ok: false, reason: 'revoked' });
    } finally {
      resetAuthSessionStoreForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
