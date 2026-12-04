import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lines = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[], error: [] as string[] }));
vi.mock('@/lib/logger', () => {
  const logger = {
    trace: () => {}, debug: () => {}, fatal: () => {},
    info: (msg: string) => lines.info.push(msg),
    warn: (msg: string) => lines.warn.push(msg),
    error: (msg: string) => lines.error.push(msg),
    child: () => logger,
  };
  return { createLogger: () => logger };
});

import { AuthSessionStore, RENEWAL_GRACE_MS, SESSION_LIFETIME_S, keyFingerprint, shortId } from '@/lib/auth-session-store';

const PHONE = { remoteAddr: '100.64.0.7', userAgent: 'Dart/3.5 (dart:io)', device: 'phone app' };
const LAPTOP = { remoteAddr: '100.64.0.9', userAgent: 'Mozilla/5.0 Chrome/131', device: 'web: Chrome on macOS' };
const T0 = 1_800_000_000_000;

let store: AuthSessionStore;

beforeEach(() => {
  store = new AuthSessionStore(':memory:');
  lines.info.length = 0;
  lines.warn.length = 0;
  lines.error.length = 0;
});
afterEach(() => store.close());

describe('auth sessions: one row per sign-in', () => {
  it('records the jti, device, address and lifetime of a sign-in, and a login-ok event', () => {
    const grant = store.create(PHONE, T0);
    expect(grant.jti).toMatch(/^[0-9a-f]{32}$/);
    expect(grant.expS - grant.iatS).toBe(SESSION_LIFETIME_S);
    const session = store.session(grant.jti)!;
    expect(session).toMatchObject({
      rootJti: grant.jti, parentJti: null, childJti: null, loginAt: T0, device: 'phone app',
      remoteAddr: '100.64.0.7', userAgent: 'Dart/3.5 (dart:io)', revokedAt: null,
    });
    expect(store.recentEvents()[0]).toMatchObject({ kind: 'login-ok', jti: grant.jti, remoteAddr: '100.64.0.7' });
  });

  it('passes a live jti and refuses an unknown, a revoked and an expired one', () => {
    const grant = store.create(PHONE, T0);
    expect(store.check(grant.jti, T0 + 1).ok).toBe(true);
    expect(store.check('0'.repeat(32), T0)).toEqual({ ok: false, reason: 'unknown' });
    expect(store.check(grant.jti, grant.expS * 1000)).toEqual({ ok: false, reason: 'expired' });
    store.revokeChain(grant.jti, 'logout', PHONE, T0 + 5);
    expect(store.check(grant.jti, T0 + 5)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('writes last_seen_at at most once a minute', () => {
    const grant = store.create(PHONE, T0);
    store.touch(grant.jti, T0 + 61_000);
    store.touch(grant.jti, T0 + 90_000);
    expect(store.session(grant.jti)!.lastSeenAt).toBe(T0 + 61_000);
    store.touch(grant.jti, T0 + 130_000);
    expect(store.session(grant.jti)!.lastSeenAt).toBe(T0 + 130_000);
  });
});

describe('the renewal chain', () => {
  it('mints a child, keeps the parent for the grace period, then ends it', () => {
    const parent = store.create(PHONE, T0);
    const now = T0 + 4 * 86400_000;
    const child = store.renew(parent.jti, PHONE, now)!;
    expect(child.jti).not.toBe(parent.jti);
    expect(store.session(child.jti)).toMatchObject({ parentJti: parent.jti, rootJti: parent.jti, loginAt: T0 });
    expect(store.session(parent.jti)).toMatchObject({ childJti: child.jti, revokeReason: 'renewed' });
    expect(store.check(parent.jti, now + RENEWAL_GRACE_MS - 1).ok).toBe(true);
    expect(store.check(parent.jti, now + RENEWAL_GRACE_MS)).toEqual({ ok: false, reason: 'revoked' });
    expect(store.check(child.jti, now + RENEWAL_GRACE_MS).ok).toBe(true);
    expect(store.recentEvents()[0]).toMatchObject({ kind: 'renew', jti: child.jti, detail: `parent=${shortId(store.session(parent.jti)!.sessionId)}` });
  });

  it('gives parallel renewals of one parent the same child', () => {
    const parent = store.create(PHONE, T0);
    const first = store.renew(parent.jti, PHONE, T0 + 4 * 86400_000);
    const second = store.renew(parent.jti, PHONE, T0 + 4 * 86400_000 + 500);
    expect(second).toEqual(first);
    expect(store.listActive(T0 + 4 * 86400_000 + 500).map((s) => s.jti)).toEqual([first!.jti]);
  });

  it('renews no ended session, and keeps the parent device when the client is unknown', () => {
    const parent = store.create(PHONE, T0);
    const child = store.renew(parent.jti, { remoteAddr: null, userAgent: null, device: 'unknown' }, T0 + 1000)!;
    expect(store.session(child.jti)).toMatchObject({ device: 'phone app', remoteAddr: '100.64.0.7' });
    store.revokeChain(child.jti, 'owner', LAPTOP, T0 + 2000);
    expect(store.renew(child.jti, PHONE, T0 + 3000)).toBeNull();
    expect(store.renew('f'.repeat(32), PHONE, T0 + 3000)).toBeNull();
  });

  it('a revoke ends the whole chain, a parent in its grace included', () => {
    const parent = store.create(PHONE, T0);
    const child = store.renew(parent.jti, PHONE, T0 + 1000)!;
    expect(store.revokeChain(child.jti, 'owner', LAPTOP, T0 + 2000)).toBe(2);
    expect(store.check(parent.jti, T0 + 2000).ok).toBe(false);
    expect(store.check(child.jti, T0 + 2000).ok).toBe(false);
    expect(store.recentEvents()[0]).toMatchObject({ kind: 'revoke', detail: 'reason=owner', remoteAddr: '100.64.0.9' });
    expect(store.revokeChain(child.jti, 'owner', LAPTOP, T0 + 3000)).toBe(0);
  });

  it('a logout writes a logout event; revokeAll ends every session', () => {
    const phone = store.create(PHONE, T0);
    const laptop = store.create(LAPTOP, T0);
    store.revokeChain(phone.jti, 'logout', PHONE, T0 + 1);
    expect(store.recentEvents()[0]).toMatchObject({ kind: 'logout', jti: phone.jti });
    expect(store.revokeAll('rotation', T0 + 2)).toBe(1);
    expect(store.session(laptop.jti)).toMatchObject({ revokeReason: 'rotation', revokedAt: T0 + 2 });
  });
});

describe('the device list and the sweep', () => {
  it('lists one live row per sign-in, newest use first', () => {
    const phone = store.create(PHONE, T0);
    const laptop = store.create(LAPTOP, T0 + 10);
    const gone = store.create(LAPTOP, T0 + 20);
    store.revokeChain(gone.jti, 'logout', LAPTOP, T0 + 30);
    store.touch(phone.jti, T0 + 120_000);
    expect(store.listActive(T0 + 120_000).map((s) => s.jti)).toEqual([phone.jti, laptop.jti]);
  });

  it('marks ended sessions expired and drops old rows and events', () => {
    const old = store.create(PHONE, T0);
    const expiresAt = store.session(old.jti)!.expiresAt;
    expect(store.sweep(expiresAt + 1)).toEqual({ expired: 1, sessionsDeleted: 0, eventsDeleted: 0 });
    expect(store.session(old.jti)).toMatchObject({ revokeReason: 'expired', revokedAt: expiresAt });
    const result = store.sweep(T0 + 400 * 86400_000);
    expect(result.sessionsDeleted).toBe(1);
    expect(result.eventsDeleted).toBeGreaterThan(0);
  });
});

describe('the event log', () => {
  it('throttles a repeated refusal per kind and address to one row a minute, and counts the repeats', () => {
    expect(store.record('bad-signature', { client: PHONE }, T0)).toBe(true);
    expect(store.record('bad-signature', { client: { ...PHONE, userAgent: 'curl/8' } }, T0 + 1000)).toBe(false);
    expect(store.record('bad-signature', { client: PHONE }, T0 + 2000)).toBe(false);
    expect(store.recentEvents()[0]).toMatchObject({ kind: 'bad-signature', count: 3, lastAt: T0 + 2000 });
    expect(store.record('bad-signature', { client: LAPTOP }, T0 + 1000)).toBe(true);
    expect(store.record('bad-signature', { client: PHONE }, T0 + 61_000)).toBe(true);
    expect(store.recentEvents()[0]).toMatchObject({ remoteAddr: '100.64.0.7', count: 1, at: T0 + 61_000 });
    expect(store.record('login-failed', { client: PHONE, detail: 'bad-password' }, T0)).toBe(true);
    expect(store.record('login-failed', { client: PHONE, detail: 'bad-password' }, T0 + 1)).toBe(false);
    expect(store.record('login-failed', { client: PHONE, detail: 'rate-limited' }, T0 + 2)).toBe(true);
    expect(store.record('login-refused', { client: PHONE, detail: 'local-source' }, T0)).toBe(true);
    expect(store.record('login-refused', { client: PHONE, detail: 'local-source' }, T0 + 3)).toBe(false);
    const rows = store.recentEvents().filter((e) => e.kind.startsWith('login-'));
    expect(rows.map((e) => [e.kind, e.detail, e.count])).toEqual([
      ['login-refused', 'local-source', 2],
      ['login-failed', 'rate-limited', 1],
      ['login-failed', 'bad-password', 2],
    ]);
    const loop = (remoteAddr: string) => ({ ...PHONE, remoteAddr });
    expect(store.record('token-rejected', { client: loop('127.0.0.1'), detail: '/api/a' }, T0)).toBe(true);
    expect(store.record('token-rejected', { client: loop('127.0.0.77'), detail: '/api/b' }, T0 + 1)).toBe(false);
    expect(store.record('client-header-dropped', { client: loop('2001:db8:1:2::1'), detail: '/x' }, T0)).toBe(true);
    expect(store.record('client-header-dropped', { client: loop('2001:db8:1:2::9'), detail: '/y' }, T0 + 1)).toBe(false);
    expect(store.recentEvents().filter((e) => e.kind === 'token-rejected' || e.kind === 'client-header-dropped')
      .map((e) => [e.kind, e.detail, e.count])).toEqual([['client-header-dropped', '/x', 2], ['token-rejected', '/api/a', 2]]);
    expect(store.record('login-ok', { client: PHONE }, T0 + 4)).toBe(true);
    expect(store.record('login-ok', { client: PHONE }, T0 + 5)).toBe(true);
  });

  it('puts only the kind and the first 8 characters of the session id in the journal line', () => {
    const grant = store.create(PHONE, T0);
    const sid = store.session(grant.jti)!.sessionId;
    expect(sid).toMatch(/^[0-9a-f]{32}$/);
    expect(sid).not.toBe(grant.jti);
    store.record('revoked-session', { jti: grant.jti, client: PHONE }, T0);
    store.record('unknown-jti', { jti: 'f'.repeat(32), client: PHONE }, T0);
    expect(lines.info).toContain(`auth login-ok sid=${sid.slice(0, 8)}`);
    expect(lines.warn).toContain(`auth revoked-session sid=${sid.slice(0, 8)}`);
    expect(lines.warn).toContain('auth unknown-jti sid=-');
    for (const line of [...lines.info, ...lines.warn]) {
      expect(line).not.toContain('100.64');
      expect(line).not.toContain('Dart');
      expect(line).not.toContain(grant.jti.slice(0, 8));
    }
  });

  it('finds a sign-in by its session id, never by a jti', () => {
    const grant = store.create(PHONE, T0);
    const sid = store.session(grant.jti)!.sessionId;
    expect(store.sessionById(sid)!.jti).toBe(grant.jti);
    expect(store.sessionById(grant.jti)).toBeNull();
  });

  it('clips long client text', () => {
    store.record('login-ok', { client: { remoteAddr: 'a', userAgent: 'x'.repeat(5000), device: 'other' } }, T0);
    expect(store.recentEvents()[0].userAgent).toHaveLength(512);
  });

  it('keeps answering when an audit write fails', () => {
    store.close();
    expect(() => store.record('login-failed', { client: PHONE }, T0)).not.toThrow();
    expect(lines.error.some((line) => line.startsWith('auth event write failed'))).toBe(true);
    store = new AuthSessionStore(':memory:');
  });
});

describe('the default file', () => {
  it('opens under the HOME of the moment it opens, not the HOME at import', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-home-'));
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      const opened = new AuthSessionStore();
      opened.close();
      expect(fs.existsSync(path.join(home, '.purplemux', 'auth.sqlite'))).toBe(true);
    } finally {
      process.env.HOME = saved;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('session key changes', () => {
  const OLD_KEY = 'old-session-key-0123456789abcdef';
  const NEW_KEY = 'new-session-key-0123456789abcdef';

  it('fingerprints a key with a fixed prefix: 12 hex characters, never the key', async () => {
    const { createHash } = await import('crypto');
    expect(keyFingerprint(OLD_KEY)).toBe(createHash('sha256').update(`purplemux-key-fp:${OLD_KEY}`).digest('hex').slice(0, 12));
    expect(keyFingerprint(OLD_KEY)).toMatch(/^[0-9a-f]{12}$/);
    expect(keyFingerprint(NEW_KEY)).not.toBe(keyFingerprint(OLD_KEY));
  });

  it('writes one row with the cause and the new fingerprint, keeps the old one in history, and logs no fingerprint', () => {
    store.recordKeyChange('setup', OLD_KEY, T0);
    store.recordKeyChange('password-change', NEW_KEY, T0 + 1000);
    expect(store.keyChanges()).toEqual([
      { at: T0 + 1000, cause: 'password-change', fingerprint: keyFingerprint(NEW_KEY) },
      { at: T0, cause: 'setup', fingerprint: keyFingerprint(OLD_KEY) },
    ]);
    expect(lines.info).toEqual(['session key changed cause=setup', 'session key changed cause=password-change']);
    for (const line of [...lines.info, ...lines.warn]) {
      expect(line).not.toContain(keyFingerprint(OLD_KEY));
      expect(line).not.toContain(keyFingerprint(NEW_KEY));
    }
    expect(store.recentEvents()[0]).toMatchObject({ kind: 'key-changed', detail: 'cause=password-change' });
    expect(JSON.stringify(store.recentEvents())).not.toContain(keyFingerprint(NEW_KEY));
    expect(JSON.stringify(store.keyChanges())).not.toContain(NEW_KEY);
  });

  it('serves at most the asked number of changes', () => {
    for (let i = 0; i < 12; i++) store.recordKeyChange('rotation', `${OLD_KEY}${i}`, T0 + i);
    expect(store.keyChanges(10)).toHaveLength(10);
    expect(store.keyChanges(10)[0].fingerprint).toBe(keyFingerprint(`${OLD_KEY}11`));
  });

  it('at start, records a key that differs from the last one recorded, and only then', () => {
    expect(store.noteKeyAtStart(OLD_KEY, T0)).toBe(true);
    expect(store.noteKeyAtStart(OLD_KEY, T0 + 1)).toBe(false);
    expect(store.noteKeyAtStart(NEW_KEY, T0 + 2)).toBe(true);
    expect(store.keyChanges().map((change) => change.cause)).toEqual(['start', 'start']);
  });
});
