import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import settings from '../../../messages/en/settings.json';
import SignedInDevices, { DevicesList, loadDevices, revokeDevice, type TDevicesLoad } from '@/components/features/settings/signed-in-devices';
import type { ISignedInDevice } from '@/lib/auth-sessions-http';

const device = (over: Partial<ISignedInDevice>): ISignedInDevice => ({
  id: 'a'.repeat(32), device: 'phone app', remoteAddr: '100.64.0.7', userAgent: 'Dart/3.5 (dart:io)',
  signedInAt: Date.UTC(2026, 11, 4, 1, 2), lastSeenAt: Date.UTC(2026, 11, 4, 3, 4), expiresAt: 0, current: false, ...over,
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
    const html = list({ state: 'ready', devices: [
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
    expect(list({ state: 'ready', devices: [] })).toContain('No device is signed in.');
    expect(list({ state: 'failed' })).toContain('Could not load the devices.');
  });

  it('reads the list, and treats a refusal, a bad body or a network error as a failed read', async () => {
    expect(await loadDevices(vi.fn(async () => response(200, { devices: [device({})] })) as unknown as typeof fetch))
      .toEqual({ state: 'ready', devices: [device({})] });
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
});
