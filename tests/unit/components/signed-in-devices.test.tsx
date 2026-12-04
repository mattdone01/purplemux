import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import settings from '../../../messages/en/settings.json';
import SignedInDevices, {
  AuthEventsList, DevicesList, SessionKeyPanel, eventDetailKey, eventKindKey, keyCauseKey, loadDevices, revokeDevice,
  type TDevicesLoad,
} from '@/components/features/settings/signed-in-devices';
import type { IAuthEventView, ISignedInDevice } from '@/lib/auth-sessions-http';

const device = (over: Partial<ISignedInDevice>): ISignedInDevice => ({
  id: 'a'.repeat(32), device: 'phone app', remoteAddr: '100.64.0.7', userAgent: 'Dart/3.5 (dart:io)',
  signedInAt: Date.UTC(2026, 11, 4, 1, 2), lastSeenAt: Date.UTC(2026, 11, 4, 3, 4), expiresAt: 0, current: false, ...over,
});

const NO_KEY = { fingerprint: null, changes: [] };

const event = (over: Partial<IAuthEventView>): IAuthEventView => ({
  id: 1, at: Date.UTC(2026, 11, 4, 5, 6), lastAt: Date.UTC(2026, 11, 4, 5, 6), count: 1, kind: 'login-ok',
  sessionId: 'c'.repeat(32), remoteAddr: '100.64.0.7', device: 'phone app', detail: null, ...over,
});

const render = (node: React.ReactNode) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ settings }}>{node}</NextIntlClientProvider>,
);

const list = (load: TDevicesLoad) => render(<DevicesList load={load} busyId={null} onRevoke={() => {}} />);

const response = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body }) as Response;

describe('the signed-in devices panel', () => {
  it('renders its title and starts loading', () => {
    const html = render(<SignedInDevices />);
    expect(html).toContain('Signed-in devices');
    expect(html).toContain('animate-spin');
  });

  it('lists each device with its address, marks this device, and shows a dash for an unknown address', () => {
    const html = list({ state: 'ready', events: [], key: NO_KEY, devices: [
      device({}),
      device({ id: 'b'.repeat(32), device: 'web: Chrome on macOS', remoteAddr: null, lastSeenAt: null, current: true }),
    ] });
    expect(html).toContain('phone app');
    expect(html).toContain('Address: 100.64.0.7');
    expect(html).toContain('Address: —');
    expect(html).toContain('this device');
    expect(html.match(/this device/g)).toHaveLength(1);
    expect(html).toContain('last seen —');
    expect(html.match(/Sign out/g)).toHaveLength(2);
  });

  it('says so when there is no device and when the read failed', () => {
    expect(list({ state: 'ready', devices: [], events: [], key: NO_KEY })).toContain('No device is signed in.');
    expect(list({ state: 'failed' })).toContain('Could not load the devices.');
  });

  it('reads the list, and treats a refusal, a bad body or a network error as a failed read', async () => {
    expect(await loadDevices(vi.fn(async () => response(200, { devices: [device({})], events: [event({})] })) as unknown as typeof fetch))
      .toEqual({ state: 'ready', devices: [device({})], events: [event({})], key: NO_KEY });
    expect(await loadDevices(vi.fn(async () => response(200, { devices: [device({})] })) as unknown as typeof fetch))
      .toEqual({ state: 'ready', devices: [device({})], events: [], key: NO_KEY });
    const key = { fingerprint: '0123456789ab', changes: [{ at: 1, cause: 'setup', fingerprint: '0123456789ab' }] };
    expect(await loadDevices(vi.fn(async () => response(200, { devices: [], key })) as unknown as typeof fetch))
      .toEqual({ state: 'ready', devices: [], events: [], key });
    expect(await loadDevices(vi.fn(async () => response(200, { devices: [], key: { fingerprint: 7, changes: 'x' } })) as unknown as typeof fetch))
      .toEqual({ state: 'ready', devices: [], events: [], key: NO_KEY });
    expect(await loadDevices(vi.fn(async () => response(401, {})) as unknown as typeof fetch)).toEqual({ state: 'failed' });
    expect(await loadDevices(vi.fn(async () => response(200, {})) as unknown as typeof fetch)).toEqual({ state: 'failed' });
    expect(await loadDevices(vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toEqual({ state: 'failed' });
  });

  it('posts the id to revoke, and tells this device from another', async () => {
    const fetchImpl = vi.fn(async () => response(200, { revoked: 1, self: false }));
    expect(await revokeDevice('a'.repeat(32), fetchImpl as unknown as typeof fetch)).toBe('other');
    expect(fetchImpl).toHaveBeenCalledWith('/api/auth/sessions/revoke', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ id: 'a'.repeat(32) }),
    }));
    expect(await revokeDevice('a'.repeat(32), vi.fn(async () => response(200, { self: true })) as unknown as typeof fetch)).toBe('self');
    expect(await revokeDevice('a'.repeat(32), vi.fn(async () => response(403, {})) as unknown as typeof fetch)).toBe('failed');
    expect(await revokeDevice('a'.repeat(32), vi.fn(async () => { throw new Error('x'); }) as unknown as typeof fetch)).toBe('failed');
  });

  it('shows the recent events with a label per kind, the explained reason, the repeat count and the address', () => {
    const html = render(<AuthEventsList events={[
      event({ id: 3, kind: 'login-refused', detail: 'local-source', remoteAddr: '127.0.0.1', device: 'other: curl', sessionId: null }),
      event({ id: 2, kind: 'bad-signature', count: 7, detail: null }),
      event({ id: 1, kind: 'revoke', detail: 'reason=owner' }),
    ]} />);
    expect(html).toContain('Sign-in refused');
    expect(html).toContain('from this host');
    expect(html).toContain('Address: 127.0.0.1');
    expect(html).toContain('Token with a bad signature');
    expect(html).toContain('×7');
    expect(html).toContain('Session ended');
    expect(html).not.toContain('reason=owner');
    expect(html).not.toContain('login-refused');
    expect(html.indexOf('Sign-in refused')).toBeLessThan(html.indexOf('Session ended'));
    expect(html).toContain(`data-session-id="${'c'.repeat(32)}"`);
    expect(render(<AuthEventsList events={[]} />)).toContain('No activity yet.');
  });

  it('maps an unknown kind to a neutral label and never reads an inherited key', () => {
    expect(eventKindKey('something-new')).toBe('eventOther');
    expect(eventKindKey('constructor')).toBe('eventOther');
    expect(eventKindKey('__proto__')).toBe('eventOther');
    expect(eventDetailKey('toString')).toBeNull();
    expect(eventDetailKey(null)).toBeNull();
    expect(render(<AuthEventsList events={[event({ kind: 'something-new' })]} />)).toContain('Other event');
  });

  it('has every event label in every locale', async () => {
    const fs = await import('fs');
    const path = await import('path');
    const keys = Object.keys(settings.auth).filter((key) => key.startsWith('event'));
    expect(keys.length).toBeGreaterThanOrEqual(21);
    const root = path.resolve(__dirname, '../../../messages');
    for (const locale of fs.readdirSync(root)) {
      const auth = JSON.parse(fs.readFileSync(path.join(root, locale, 'settings.json'), 'utf8')).auth as Record<string, string>;
      for (const key of keys) expect(auth[key], `${locale}.${key}`).toBeTruthy();
    }
  });

  it('shows the key fingerprint and its changes, newest first, with a neutral label for an unknown cause', () => {
    const html = render(<SessionKeyPanel sessionKey={{
      fingerprint: 'a1b2c3d4e5f6',
      changes: [
        { at: Date.UTC(2026, 11, 4, 6), cause: 'password-change', fingerprint: 'a1b2c3d4e5f6' },
        { at: Date.UTC(2026, 11, 1, 6), cause: 'start', fingerprint: '665544332211' },
        { at: Date.UTC(2026, 10, 1, 6), cause: 'mystery', fingerprint: '' },
      ],
    }} />);
    expect(html).toContain('Current fingerprint: a1b2c3d4e5f6');
    expect(html).toContain('password changed');
    expect(html).toContain('new key found at start');
    expect(html).toContain('other change');
    expect(html).toContain('665544332211');
    expect(html.indexOf('password changed')).toBeLessThan(html.indexOf('new key found at start'));
    expect(render(<SessionKeyPanel sessionKey={NO_KEY} />)).toContain('Current fingerprint: —');
    expect(render(<SessionKeyPanel sessionKey={NO_KEY} />)).toContain('No key change recorded.');
    expect(keyCauseKey('__proto__')).toBe('keyCauseOther');
    expect(eventKindKey('key-changed')).toBe('eventKeyChanged');
  });
});
