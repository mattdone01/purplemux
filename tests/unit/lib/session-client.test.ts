import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { CLIENT_HEADER, readClientHeader, signClientHeader, stampClientHeader } from '@/lib/client-header';
import { deviceLabel, sessionClientFrom, sessionClientOfSocket } from '@/lib/session-client';
import {
  LOGIN_MAX_FAILURES,
  LOGIN_WINDOW_MS,
  checkLoginSource,
  clearLoginFailures,
  describeLocalRefusal,
  isLoginRateLimited,
  localRefusalState,
  limiterKey,
  localLoginSources,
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

  it('counts every loopback address as one client', () => {
    resetLoginFailuresForTests();
    const t0 = 1_000_000;
    for (let i = 0; i < LOGIN_MAX_FAILURES; i++) recordLoginFailure(`127.0.0.${(i % 250) + 1}`, t0);
    for (const address of ['127.0.0.77', '127.255.0.1', '::1', '::ffff:127.0.0.1']) {
      expect(limiterKey(address)).toBe('loopback');
      expect(isLoginRateLimited(address, t0)).toBe(true);
    }
    expect(isLoginRateLimited('192.0.2.10', t0)).toBe(false);
  });

  it('keys an IPv6 client by its /64', () => {
    expect(limiterKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(limiterKey('2001:0db8:0001:0002:ffff:0:0:9')).toBe('2001:db8:1:2::/64');
    expect(limiterKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(limiterKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(limiterKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64');
    expect(limiterKey('::')).toBe('0:0:0:0::/64');
    expect(limiterKey('192.0.2.10')).toBe('192.0.2.10');
    expect(limiterKey(null)).toBe('unknown');
    expect(limiterKey('not-an-ip')).toBe('unknown');
  });

  it('normalizes a mapped IPv4 address and drops a zone id', () => {
    expect(normalizeAddress('::FFFF:10.0.0.1')).toBe('10.0.0.1');
    expect(normalizeAddress('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeAddress('')).toBeNull();
  });
});

describe('the login source policy', () => {
  const entry = (address: string, cidr: string | null, family: 'IPv4' | 'IPv6' = 'IPv4') =>
    ({ address, cidr, family, netmask: '', mac: '00:00:00:00:00:00', internal: false, scopeid: 0 }) as never;
  const interfaces = {
    lo: [entry('127.0.0.1', '127.0.0.1/8'), entry('::1', '::1/128', 'IPv6')],
    eth0: [entry('192.0.2.6', '192.0.2.6/24'), entry('fe80::6', 'fe80::6/64', 'IPv6')],
    docker0: [entry('172.17.0.1', '172.17.0.1/16')],
    'br-5f1e': [entry('172.20.0.1', '172.20.0.1/16')],
    veth12ab: [entry('fe80::42', 'fe80::42/64', 'IPv6')],
    lxdbr0: [entry('10.10.10.1', '10.10.10.1/24'), entry('fd42:1::1', 'fd42:1::1/64', 'IPv6')],
    virbr0: [entry('192.168.122.1', '192.168.122.1/24')],
    tailscale0: [entry('100.64.0.10', '100.64.0.10/32')],
    odd: [entry('not-an-ip', null)],
  };
  const none = loginSourcePolicy(undefined);
  const check = (address: string | null) => checkLoginSource(none, address, { interfaces });

  it.each([
    ['127.0.0.1'], ['127.0.0.77'], ['::ffff:127.0.0.1'], ['::1'], ['192.0.2.6'], ['fe80::6'], ['100.64.0.10'],
    ['172.17.0.9'], ['172.20.3.4'], ['10.10.10.200'], ['fd42:1::99'], ['192.168.122.50'],
  ])('refuses %s, a source on this host, with no config', (address) => {
    expect(check(address)).toEqual({ allowed: false, reason: 'local-source' });
  });

  it.each([['192.0.2.7'], ['100.64.0.7'], ['fd7a:115c:a1e0::7'], ['172.19.0.2']])(
    'allows %s: another LAN or tailnet address (the subnet of a plain interface is not refused)',
    (address) => {
      expect(check(address)).toEqual({ allowed: true });
    },
  );

  it('refuses an address it cannot attest while any refusal applies', () => {
    expect(check(null)).toEqual({ allowed: false, reason: 'address-unknown' });
    expect(check('not-an-ip')).toEqual({ allowed: false, reason: 'address-unknown' });
  });

  it('reads the real interfaces when none are given, and always covers loopback', () => {
    expect(localLoginSources().check('127.0.0.5', 'ipv4')).toBe(true);
    expect(checkLoginSource(none, '127.0.0.5')).toEqual({ allowed: false, reason: 'local-source' });
  });

  it('with the local refusal off and no list, refuses nothing', () => {
    expect(checkLoginSource(none, null, { refuseLocal: false })).toEqual({ allowed: true });
    expect(checkLoginSource(none, '127.0.0.1', { refuseLocal: false, interfaces })).toEqual({ allowed: true });
  });

  const others = loginSourcePolicy(['192.0.2.155', '100.64.0.11', 'fd7a:115c:a1e0::11/128', '198.51.100.0/24']);

  it.each([
    ['192.0.2.155', false], ['100.64.0.11', false], ['fd7a:115c:a1e0::11', false], ['198.51.100.9', false],
    ['100.64.0.7', true], ['192.0.2.7', true], ['fd7a:115c:a1e0::7', true],
  ])('with the other host listed, a sign-in from %s is allowed=%s', (address, allowed) => {
    expect(checkLoginSource(others, address, { interfaces }).allowed).toBe(allowed);
    expect(checkLoginSource(others, address, { refuseLocal: false }).allowed).toBe(allowed);
  });

  it('names the listed refusal, and refuses an unattested address with the local refusal off', () => {
    expect(checkLoginSource(others, '192.0.2.155', { interfaces })).toEqual({ allowed: false, reason: 'refused-source' });
    expect(checkLoginSource(others, null, { refuseLocal: false })).toEqual({ allowed: false, reason: 'address-unknown' });
  });

  it('reports entries that are not an address or a range, and ignores them', () => {
    const bad = loginSourcePolicy(['10.0.0.0/33', 'host.local', '10.0.0.1/8/1', 42, '10.0.0.0/x', '::1/129']);
    expect(bad.invalid).toEqual(['10.0.0.0/33', 'host.local', '10.0.0.1/8/1', '42', '10.0.0.0/x', '::1/129']);
    expect(bad.configured).toBe(false);
  });
});

describe('the local refusal state and its start line', () => {
  it('is on by default, off while bound to loopback alone, and off by config', () => {
    expect(localRefusalState(undefined, false)).toEqual({ on: true });
    expect(localRefusalState(true, false)).toEqual({ on: true });
    expect(localRefusalState('false', false)).toEqual({ on: true });
    expect(localRefusalState(false, false)).toEqual({ on: false, why: 'config' });
    expect(localRefusalState(undefined, true)).toEqual({ on: false, why: 'loopback-bind' });
    expect(localRefusalState(false, true)).toEqual({ on: false, why: 'loopback-bind' });
  });

  it('writes one line with the state and no address', () => {
    expect(describeLocalRefusal({ on: true })).toBe('login local refusal: on');
    expect(describeLocalRefusal({ on: false, why: 'loopback-bind' })).toBe('login local refusal: off (loopback-bind)');
    expect(describeLocalRefusal({ on: false, why: 'config' })).toBe('login local refusal: off (config)');
  });

  it('server.ts writes the line once at start, after the bind host is set', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../server.ts'), 'utf8');
    const calls = source.match(/describeLocalRefusal\(/g) ?? [];
    expect(calls).toHaveLength(1);
    expect(source.indexOf('describeLocalRefusal(')).toBeGreaterThan(source.indexOf('setBoundHost(bindPlan.host)'));
  });
});
