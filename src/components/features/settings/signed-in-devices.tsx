import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';
import dayjs from 'dayjs';
import { LogOut, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import Spinner from '@/components/ui/spinner';
import type { IAuthEventView, ISignedInDevice } from '@/lib/auth-sessions-http';
import type { IKeyChange } from '@/lib/auth-session-store';

/** The session key as the owner page sees it: a fingerprint and its last changes, never the key. */
export interface ISessionKeyView {
  fingerprint: string | null;
  changes: IKeyChange[];
}

const NO_KEY: ISessionKeyView = { fingerprint: null, changes: [] };

export type TDevicesLoad =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ready'; devices: ISignedInDevice[]; events: IAuthEventView[]; key: ISessionKeyView };

/** The label key of each event kind; a kind this page does not know shows the neutral "other event". */
const EVENT_KIND_KEYS: Record<string, string> = {
  'login-ok': 'eventLoginOk',
  'login-failed': 'eventLoginFailed',
  'login-refused': 'eventLoginRefused',
  logout: 'eventLogout',
  renew: 'eventRenew',
  revoke: 'eventRevoke',
  'bad-signature': 'eventBadSignature',
  'unknown-jti': 'eventUnknownSession',
  'revoked-session': 'eventRevokedSession',
  'token-rejected': 'eventTokenRejected',
  'client-header-dropped': 'eventHeaderDropped',
  'key-changed': 'eventKeyChanged',
  'workspace-token-rotated': 'eventWorkspaceTokenRotated',
};

/** The label key of each cause of a key change; an unknown cause shows the neutral "other change". */
const KEY_CAUSE_KEYS: Record<string, string> = {
  'password-change': 'keyCausePasswordChange',
  setup: 'keyCauseSetup',
  rotation: 'keyCauseRotation',
  start: 'keyCauseStart',
};

/** The label key of the reasons the page explains; any other detail is not shown. */
const EVENT_DETAIL_KEYS: Record<string, string> = {
  'bad-password': 'eventDetailBadPassword',
  'rate-limited': 'eventDetailRateLimited',
  'local-source': 'eventDetailLocalSource',
  'refused-source': 'eventDetailRefusedSource',
  'address-unknown': 'eventDetailAddressUnknown',
};

const ownKey = (table: Record<string, string>, key: string | null): string | null =>
  key !== null && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : null;

export const eventKindKey = (kind: string): string => ownKey(EVENT_KIND_KEYS, kind) ?? 'eventOther';
export const eventDetailKey = (detail: string | null): string | null => ownKey(EVENT_DETAIL_KEYS, detail);
export const keyCauseKey = (cause: string): string => ownKey(KEY_CAUSE_KEYS, cause) ?? 'keyCauseOther';

const readKey = (value: unknown): ISessionKeyView => {
  if (!value || typeof value !== 'object') return NO_KEY;
  const { fingerprint, changes } = value as { fingerprint?: unknown; changes?: unknown };
  return {
    fingerprint: typeof fingerprint === 'string' ? fingerprint : null,
    changes: Array.isArray(changes) ? (changes as IKeyChange[]) : [],
  };
};

const formatTime = (at: number | null): string => (at === null ? '—' : dayjs(at).format('YYYY-MM-DD HH:mm'));

export const loadDevices = async (fetchImpl: typeof fetch = fetch): Promise<TDevicesLoad> => {
  try {
    const res = await fetchImpl('/api/auth/sessions');
    if (!res.ok) return { state: 'failed' };
    const body = (await res.json()) as { devices?: unknown; events?: unknown; key?: unknown };
    if (!Array.isArray(body.devices)) return { state: 'failed' };
    const events = Array.isArray(body.events) ? (body.events as IAuthEventView[]) : [];
    return { state: 'ready', devices: body.devices as ISignedInDevice[], events, key: readKey(body.key) };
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

/** The recent sign-in activity, newest first, as the server serves it (at most 50 rows). */
export const AuthEventsList = ({ events }: { events: IAuthEventView[] }) => {
  const t = useTranslations('settings.auth');
  if (events.length === 0) return <p className="text-sm text-muted-foreground">{t('eventsEmpty')}</p>;
  return (
    <ul className="max-h-72 divide-y overflow-y-auto rounded-md border" data-testid="auth-events">
      {events.map((event) => {
        const detailKey = eventDetailKey(event.detail);
        return (
          <li key={event.id} className="flex items-baseline justify-between gap-3 px-3 py-2 text-xs" data-session-id={event.sessionId ?? undefined}>
            <div className="min-w-0">
              <span className="font-medium">{t(eventKindKey(event.kind))}</span>
              {detailKey && <span className="text-muted-foreground"> · {t(detailKey)}</span>}
              {event.count > 1 && <span className="text-muted-foreground"> {t('eventRepeated', { count: event.count })}</span>}
              <p className="truncate text-muted-foreground">
                {event.device} · {t('deviceAddress', { address: event.remoteAddr ?? '—' })}
              </p>
            </div>
            <span className="shrink-0 text-muted-foreground">{formatTime(event.lastAt)}</span>
          </li>
        );
      })}
    </ul>
  );
};

/** The fingerprint of the key that signs sessions, and its last changes, newest first. */
export const SessionKeyPanel = ({ sessionKey }: { sessionKey: ISessionKeyView }) => {
  const t = useTranslations('settings.auth');
  return (
    <div className="space-y-2" data-testid="session-key">
      <div>
        <p className="text-sm font-medium">{t('keyTitle')}</p>
        <p className="text-sm text-muted-foreground">{t('keyDescription')}</p>
      </div>
      <p className="text-xs">
        {t('keyCurrent', { fingerprint: sessionKey.fingerprint ?? '—' })}
      </p>
      {sessionKey.changes.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('keyChangesEmpty')}</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {sessionKey.changes.map((change, index) => (
            <li key={`${change.at}-${index}`} className="flex items-baseline justify-between gap-3 px-3 py-1.5 text-xs">
              <span>
                <span className="font-medium">{t(keyCauseKey(change.cause))}</span>
                <span className="text-muted-foreground"> · {change.fingerprint || '—'}</span>
              </span>
              <span className="shrink-0 text-muted-foreground">{formatTime(change.at)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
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
      {load.state === 'ready' && (
        <div className="space-y-2 pt-2">
          <div>
            <p className="text-sm font-medium">{t('eventsTitle')}</p>
            <p className="text-sm text-muted-foreground">{t('eventsDescription')}</p>
          </div>
          <AuthEventsList events={load.events} />
        </div>
      )}
      {load.state === 'ready' && <SessionKeyPanel sessionKey={load.key} />}
    </div>
  );
};

export default SignedInDevices;
