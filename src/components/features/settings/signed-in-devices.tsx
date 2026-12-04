import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import dayjs from 'dayjs';
import { LogOut, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import Spinner from '@/components/ui/spinner';
import type { ISignedInDevice } from '@/lib/auth-sessions-http';

export type TDevicesLoad = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; devices: ISignedInDevice[] };

const formatTime = (at: number | null): string => (at === null ? '—' : dayjs(at).format('YYYY-MM-DD HH:mm'));

export const loadDevices = async (fetchImpl: typeof fetch = fetch): Promise<TDevicesLoad> => {
  try {
    const res = await fetchImpl('/api/auth/sessions');
    if (!res.ok) return { state: 'failed' };
    const body = (await res.json()) as { devices?: unknown };
    return Array.isArray(body.devices) ? { state: 'ready', devices: body.devices as ISignedInDevice[] } : { state: 'failed' };
  } catch {
    return { state: 'failed' };
  }
};

/** Signs one device out. `self`: the caller's own session ended, so the page must go to the sign-in screen. */
export const revokeDevice = async (id: string, fetchImpl: typeof fetch = fetch): Promise<'self' | 'other' | 'failed'> => {
  try {
    const res = await fetchImpl('/api/auth/sessions/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    if (!res.ok) return 'failed';
    const body = (await res.json()) as { self?: unknown };
    return body.self === true ? 'self' : 'other';
  } catch {
    return 'failed';
  }
};

interface IDevicesListProps {
  load: TDevicesLoad;
  busyId: string | null;
  onRevoke: (device: ISignedInDevice) => void;
}

export const DevicesList = ({ load, busyId, onRevoke }: IDevicesListProps) => {
  const t = useTranslations('settings.auth');
  if (load.state === 'loading') return <Spinner className="h-4 w-4" />;
  if (load.state === 'failed') return <p className="text-sm text-muted-foreground">{t('devicesLoadFailed')}</p>;
  if (load.devices.length === 0) return <p className="text-sm text-muted-foreground">{t('devicesEmpty')}</p>;
  return (
    <ul className="divide-y rounded-md border">
      {load.devices.map((device) => (
        <li key={device.id} className="flex items-center justify-between gap-3 p-3" data-device-id={device.id}>
          <div className="min-w-0 space-y-0.5">
            <p className="truncate text-sm font-medium">
              {device.device}
              {device.current && <span className="ml-2 text-xs text-muted-foreground">{t('deviceCurrent')}</span>}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {t('deviceAddress', { address: device.remoteAddr ?? '—' })}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('deviceTimes', { signedIn: formatTime(device.signedInAt), lastSeen: formatTime(device.lastSeenAt) })}
            </p>
          </div>
          <Button variant="outline" size="sm" className="shrink-0" disabled={busyId !== null} onClick={() => onRevoke(device)}>
            <LogOut className="h-3.5 w-3.5" />
            {t('deviceSignOut')}
          </Button>
        </li>
      ))}
    </ul>
  );
};

const SignedInDevices = () => {
  const t = useTranslations('settings.auth');
  const [load, setLoad] = useState<TDevicesLoad>({ state: 'loading' });
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoad({ state: 'loading' });
    setLoad(await loadDevices());
  }, []);

  useEffect(() => {
    let cancelled = false;
    void loadDevices().then((result) => {
      if (!cancelled) setLoad(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const revoke = async (device: ISignedInDevice) => {
    setBusyId(device.id);
    const outcome = await revokeDevice(device.id);
    setBusyId(null);
    if (outcome === 'self') {
      window.location.href = '/login';
      return;
    }
    if (outcome === 'failed') {
      toast.error(t('deviceSignOutFailed'));
      return;
    }
    toast.success(t('deviceSignedOut'));
    await refresh();
  };

  return (
    <div className="space-y-3" data-testid="signed-in-devices">
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-sm font-medium">{t('devicesTitle')}</p>
          <p className="text-sm text-muted-foreground">{t('devicesDescription')}</p>
        </div>
        <Button variant="ghost" size="icon" className="shrink-0" onClick={() => void refresh()} aria-label={t('devicesRefresh')}>
          <RefreshCw className="h-4 w-4" />
        </Button>
      </div>
      <DevicesList load={load} busyId={busyId} onRevoke={(device) => void revoke(device)} />
    </div>
  );
};

export default SignedInDevices;
