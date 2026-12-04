import { describe, expect, it } from 'vitest';
import { CLIENT_HEADER, readClientHeader, signClientHeader, stampClientHeader } from '@/lib/client-header';
import { deviceLabel, sessionClientFrom, sessionClientOfSocket } from '@/lib/session-client';
import {
  LOGIN_MAX_FAILURES,
  LOGIN_WINDOW_MS,
  checkLoginSource,
  clearLoginFailures,
  isLoginRateLimited,
  loginSourcePolicy,
  normalizeAddress,
  recordLoginFailure,
  resetLoginFailuresForTests,
} from '@/lib/login-guard';

describe('the signed client header', () => {
  it('verifies a header this process signed, IPv6 included', () => {
    for (const address of ['100.64.0.7', '::ffff:127.0.0.1', 'fd7a:115c:a1e0::1']) {
      expect(readClientHeader(signClientHeader(address))).toEqual({ state: 'valid', address });
    }
  });

  it('drops a header with a wrong, missing or altered mac', () => {
    const signed = signClientHeader('100.64.0.7');
    expect(readClientHeader(signed.replace('100.64.0.7', '100.64.0.8'))).toEqual({ state: 'invalid' });
    expect(readClientHeader('100.64.0.7')).toEqual({ state: 'invalid' });
    expect(readClientHeader('100.64.0.7|AAAA')).toEqual({ state: 'invalid' });
    expect(readClientHeader('|abc')).toEqual({ state: 'invalid' });
    expect(readClientHeader(['a', 'b'])).toEqual({ state: 'invalid' });
    expect(readClientHeader(undefined)).toEqual({ state: 'absent' });
  });

  it('replaces a header the client sent with the socket address', () => {
    const headers: Record<string, string | string[] | undefined> = { [CLIENT_HEADER]: 'forged|x' };
    stampClientHeader(headers, '192.0.2.10');
    expect(readClientHeader(headers[CLIENT_HEADER])).toEqual({ state: 'valid', address: '192.0.2.10' });
    stampClientHeader(headers, undefined);
    expect(headers[CLIENT_HEADER]).toBeUndefined();
  });

  it('gives the Next side the address only from a valid header, and flags a forged one', () => {
    const valid = sessionClientFrom((name) => ({ [CLIENT_HEADER]: signClientHeader('100.64.0.7'), 'user-agent': 'Dart/3.5 (dart:io)' })[name]);
    expect(valid).toEqual({ remoteAddr: '100.64.0.7', userAgent: 'Dart/3.5 (dart:io)', device: 'phone app', forged: false });
    const forged = sessionClientFrom((name) => ({ [CLIENT_HEADER]: '100.64.0.7|bad' })[name]);
    expect(forged).toEqual({ remoteAddr: null, userAgent: null, device: 'unknown', forged: true });
    expect(sessionClientOfSocket('10.0.0.1', undefined)).toEqual({ remoteAddr: '10.0.0.1', userAgent: null, device: 'unknown' });
  });
});

describe('deviceLabel', () => {
  it.each([
    ['Dart/3.5 (dart:io)', 'phone app'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 'web: Chrome on macOS'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', 'web: Safari on iOS'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0', 'web: Edge on Windows'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', 'web: Firefox on Linux'],
    ['Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36', 'web: Chrome on Android'],
    ['Mozilla/5.0 (Macintosh) AppleWebKit/537.36 purplemux/0.4.5 Chrome/130 Electron/33.0 Safari/537.36', 'desktop app on macOS'],
    ['curl/8.5.0', 'other: curl'],
    ['???', 'other'],
    ['', 'unknown'],
    [null, 'unknown'],
  ])('%s → %s', (ua, label) => {
    expect(deviceLabel(ua)).toBe(label);
  });
});

describe('the login guard', () => {
  it('counts failures per address: one address at the limit leaves another free', () => {
    resetLoginFailuresForTests();
    const t0 = 1_000_000;
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) recordLoginFailure('100.64.0.66', t0);
    expect(isLoginRateLimited('100.64.0.66', t0)).toBe(true);
    expect(isLoginRateLimited('::ffff:100.64.0.66', t0)).toBe(true);
    expect(isLoginRateLimited('100.64.0.7', t0)).toBe(false);
    expect(isLoginRateLimited('100.64.0.66', t0 + LOGIN_WINDOW_MS + 1)).toBe(false);
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) recordLoginFailure(null, t0);
    expect(isLoginRateLimited(null, t0)).toBe(true);
    clearLoginFailures(null);
    expect(isLoginRateLimited(null, t0)).toBe(false);
  });

  it('normalizes a mapped IPv4 address and drops a zone id', () => {
    expect(normalizeAddress('::FFFF:10.0.0.1')).toBe('10.0.0.1');
    expect(normalizeAddress('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeAddress('')).toBeNull();
  });

  const policy = loginSourcePolicy(['127.0.0.0/8', '::1', '192.0.2.6', '172.16.0.0/12', '100.64.0.10', 'fd7a:115c:a1e0::10/128']);

  it.each([
    ['127.0.0.1', false], ['::ffff:127.0.0.1', false], ['::1', false], ['192.0.2.6', false], ['172.18.0.5', false],
    ['100.64.0.10', false], ['fd7a:115c:a1e0::10', false],
    ['100.64.0.7', true], ['192.0.2.7', true], ['fd7a:115c:a1e0::7', true],
  ])('a sign-in from %s is allowed=%s', (address, allowed) => {
    expect(checkLoginSource(policy, address).allowed).toBe(allowed);
  });

  it('refuses an address it cannot attest once a list is set, and refuses nothing with no list', () => {
    expect(checkLoginSource(policy, null)).toEqual({ allowed: false, reason: 'address-unknown' });
    expect(checkLoginSource(policy, 'not-an-ip')).toEqual({ allowed: false, reason: 'address-unknown' });
    expect(checkLoginSource(policy, '127.0.0.1')).toEqual({ allowed: false, reason: 'refused-source' });
    const none = loginSourcePolicy(undefined);
    expect(none.configured).toBe(false);
    expect(checkLoginSource(none, null)).toEqual({ allowed: true });
    expect(checkLoginSource(none, '127.0.0.1')).toEqual({ allowed: true });
  });

  it('reports entries that are not an address or a range, and ignores them', () => {
    const bad = loginSourcePolicy(['10.0.0.0/33', 'host.local', '10.0.0.1/8/1', 42, '10.0.0.0/x', '::1/129']);
    expect(bad.invalid).toEqual(['10.0.0.0/33', 'host.local', '10.0.0.1/8/1', '42', '10.0.0.0/x', '::1/129']);
    expect(bad.configured).toBe(false);
  });
});
