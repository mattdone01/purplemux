import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeMissionRefreshSnapshot } from '@/components/features/mission-control/mission-control-utils';
import {
  readMissionCache,
  subscribeMissionUpdates,
  writeMissionCache,
  type IMissionUpdateSignal,
} from '@/lib/mission-control-cache';
import type {
  IMissionAnswerResponse,
  IMissionAttentionItem,
  IMissionBootstrap,
  IMissionSnapshot,
} from '@/types/mission-control';

export const MISSION_POLL_INTERVAL_MS = 5_000;
export const MISSION_BACKGROUND_POLL_INTERVAL_MS = 30_000;
export const MISSION_FETCH_TIMEOUT_MS = 15_000;
const OWNER_SNAPSHOT_CACHE_KEY = 'owner-snapshot';
const OWNER_SNAPSHOT_CACHE_MAX_AGE_MS = 15 * 60_000;
const FOCUS_DEBOUNCE_MS = 1_000;

/** A server older than ADR-0031 omits `class`, `defaultOptionId` and `autoAnswer`; every consumer reads one absence value, null. */
export const normalizeMissionItem = (item: IMissionAttentionItem): IMissionAttentionItem => ({
  ...item,
  class: item.class ?? null,
  defaultOptionId: item.defaultOptionId ?? null,
  autoAnswer: item.autoAnswer ?? null,
  evidenceLinks: item.evidenceLinks ?? [],
  lint: item.lint ?? [],
  changes: item.changes ?? null,
  // A server older than the ADR-0037 D2 amendment omits both links.
  followsUp: item.followsUp ?? null,
  followedBy: item.followedBy ?? null,
});

/** The snapshot with this item replaced when it is newer than the one held; unchanged otherwise. */
export const mergeMissionItem = (snapshot: IMissionSnapshot, item: IMissionAttentionItem): IMissionSnapshot => {
  const held = snapshot.items.find((candidate) => candidate.id === item.id);
  if (!held || held.revision >= item.revision) return snapshot;
  return { ...snapshot, items: snapshot.items.map((candidate) => candidate.id === item.id ? item : candidate) };
};

export const normalizeMissionSnapshot = (snapshot: IMissionSnapshot): IMissionSnapshot => ({
  ...snapshot,
  items: snapshot.items.map(normalizeMissionItem),
});

export interface IMissionPollScheduler {
  start: (delayFirst?: boolean) => void;
  restart: () => void;
  stop: () => void;
}

interface IMissionPollSchedulerDeps {
  refresh: () => Promise<void>;
  isHidden: () => boolean;
  schedule: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancel: (timer: ReturnType<typeof setTimeout>) => void;
}

export const createMissionPollScheduler = (
  deps: IMissionPollSchedulerDeps,
  intervalMs = MISSION_POLL_INTERVAL_MS,
): IMissionPollScheduler => {
  let active = true;
  let epoch = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) deps.cancel(timer);
    timer = null;
  };

  const poll = async (pollEpoch: number): Promise<void> => {
    if (!active || pollEpoch !== epoch || deps.isHidden()) return;
    await deps.refresh();
    if (!active || pollEpoch !== epoch || deps.isHidden()) return;
    timer = deps.schedule(() => void poll(pollEpoch), intervalMs);
  };

  const start = (delayFirst = false) => {
    epoch += 1;
    clearTimer();
    if (!active || deps.isHidden()) return;
    const pollEpoch = epoch;
    if (delayFirst) {
      timer = deps.schedule(() => void poll(pollEpoch), intervalMs);
      return;
    }
    void poll(pollEpoch);
  };

  const restart = () => start(false);

  return {
    start,
    restart,
    stop: () => {
      active = false;
      epoch += 1;
      clearTimer();
    },
  };
};

export interface IUseMissionControlOptions {
  enabled?: boolean;
  pollIntervalMs?: number;
}

interface IRefreshOptions {
  queueIfInFlight?: boolean;
  ignoreEtag?: boolean;
}

interface IMissionControlState {
  snapshot: IMissionSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  unsupported: boolean;
  error: string | null;
  lastSyncedAt: number | null;
  refresh: (options?: IRefreshOptions) => Promise<void>;
  applyAnswer: (response: IMissionAnswerResponse) => void;
  applyItem: (item: IMissionAttentionItem) => void;
  applyBootstrap: (bootstrap: IMissionBootstrap) => void;
}

const responseError = async (response: Response): Promise<string> => {
  try {
    const body = await response.json() as { error?: string };
    if (body.error) return body.error;
  } catch {
    // The status text remains the truthful fallback for non-JSON failures.
  }
  return response.statusText || `Request failed (${response.status})`;
};

export const shouldRefreshForSignal = (
  currentCursor: number | null,
  signal: IMissionUpdateSignal,
): boolean => {
  if (signal.cursor === undefined || currentCursor === null) return true;
  return signal.cursor > currentCursor;
};

const useMissionControl = (
  enabledOrOptions: boolean | IUseMissionControlOptions = true,
): IMissionControlState => {
  const enabled = typeof enabledOrOptions === 'boolean' ? enabledOrOptions : (enabledOrOptions.enabled ?? true);
  const pollIntervalMs = typeof enabledOrOptions === 'boolean'
    ? MISSION_POLL_INTERVAL_MS
    : (enabledOrOptions.pollIntervalMs ?? MISSION_POLL_INTERVAL_MS);

  const [snapshot, setSnapshot] = useState<IMissionSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);

  const mountedRef = useRef(true);
  const inFlight = useRef<Promise<void> | null>(null);
  const queuedRefresh = useRef(false);
  const etagRef = useRef<string | null>(null);
  const cursorRef = useRef<number | null>(null);
  const lastWakeRef = useRef(0);
  const bootstrapMutationEpoch = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    const cached = readMissionCache<IMissionSnapshot>(OWNER_SNAPSHOT_CACHE_KEY, OWNER_SNAPSHOT_CACHE_MAX_AGE_MS);
    if (cached) {
      const normalized = normalizeMissionSnapshot(cached);
      cursorRef.current = normalized.cursor;
      setSnapshot((current) => current ?? normalized);
      setLoading(false);
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (options: IRefreshOptions = {}) => {
    if (inFlight.current) {
      if (options.queueIfInFlight) queuedRefresh.current = true;
      return inFlight.current;
    }
    const bootstrapEpochAtRequest = bootstrapMutationEpoch.current;

    const request = (async () => {
      setRefreshing(true);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), MISSION_FETCH_TIMEOUT_MS);
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (!options.ignoreEtag && etagRef.current) {
          headers['If-None-Match'] = etagRef.current;
        }
        const response = await fetch('/api/mission-control', {
          cache: 'no-store',
          headers,
          signal: controller.signal,
        });
        if (!mountedRef.current) return;
        if (response.status === 304) {
          const responseEtag = response.headers.get('etag');
          if (responseEtag) etagRef.current = responseEtag;
          setUnsupported(false);
          setError(null);
          setLastSyncedAt(Date.now());
          return;
        }
        if (response.status === 404 || response.status === 405) {
          etagRef.current = null;
          setUnsupported(true);
          setError(null);
          return;
        }
        if (!response.ok) throw new Error(await responseError(response));

        const responseEtag = response.headers.get('etag');
        const incoming = normalizeMissionSnapshot(await response.json() as IMissionSnapshot);
        if (!mountedRef.current) return;
        if (responseEtag) etagRef.current = responseEtag;
        setSnapshot((current) => {
          const next = mergeMissionRefreshSnapshot(
            current,
            incoming,
            bootstrapEpochAtRequest,
            bootstrapMutationEpoch.current,
          );
          cursorRef.current = next.cursor;
          writeMissionCache(OWNER_SNAPSHOT_CACHE_KEY, next);
          return next;
        });
        setUnsupported(false);
        setError(null);
        setLastSyncedAt(Date.now());
      } catch (requestError) {
        if (!mountedRef.current) return;
        const message = requestError instanceof DOMException && requestError.name === 'AbortError'
          ? 'Mission Control refresh timed out'
          : requestError instanceof Error
            ? requestError.message
            : 'Unable to load Mission Control';
        setError(message);
      } finally {
        clearTimeout(timeout);
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    })();

    inFlight.current = request;
    try {
      await request;
    } finally {
      if (inFlight.current === request) inFlight.current = null;
    }

    if (mountedRef.current && queuedRefresh.current) {
      queuedRefresh.current = false;
      await refresh({ ignoreEtag: true });
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const scheduler = createMissionPollScheduler({
      refresh: () => refresh(),
      isHidden: () => document.hidden,
      schedule: (callback, delayMs) => setTimeout(callback, delayMs),
      cancel: (timer) => clearTimeout(timer),
    }, pollIntervalMs);

    const wake = () => {
      const now = Date.now();
      if (now - lastWakeRef.current < FOCUS_DEBOUNCE_MS) return;
      lastWakeRef.current = now;
      scheduler.restart();
    };
    const handleVisibility = () => {
      if (document.hidden) {
        scheduler.restart();
        return;
      }
      lastWakeRef.current = Date.now();
      scheduler.restart();
    };
    const handleFocus = () => {
      if (!document.hidden) wake();
    };
    const handleOnline = () => {
      if (!document.hidden) {
        lastWakeRef.current = 0;
        scheduler.restart();
      }
    };
    const unsubscribeUpdates = subscribeMissionUpdates((signal) => {
      if (document.hidden) return;
      if (!shouldRefreshForSignal(cursorRef.current, signal)) return;
      void refresh({ queueIfInFlight: true, ignoreEtag: true });
    });

    const delayFirst = pollIntervalMs > MISSION_POLL_INTERVAL_MS && cursorRef.current !== null;
    scheduler.start(delayFirst);
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);
    return () => {
      scheduler.stop();
      unsubscribeUpdates();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
    };
  }, [enabled, pollIntervalMs, refresh]);

  const applyAnswer = useCallback((response: IMissionAnswerResponse) => {
    etagRef.current = null;
    setSnapshot((current) => {
      if (!current) return current;
      if (response.cursor < current.cursor) return current;

      const replaceById = <T extends { id: string }>(rows: T[], row: T): T[] =>
        rows.some((candidate) => candidate.id === row.id)
          ? rows.map((candidate) => candidate.id === row.id ? row : candidate)
          : [...rows, row];
      const items = current.items.some((item) =>
        item.id === response.item.id && item.revision > response.item.revision)
        ? current.items
        : replaceById(current.items, normalizeMissionItem(response.item));
      const deliveries = current.deliveries.some((delivery) =>
        delivery.id === response.delivery.id && delivery.updatedAt > response.delivery.updatedAt)
        ? current.deliveries
        : replaceById(current.deliveries, response.delivery);

      const next: IMissionSnapshot = {
        ...current,
        cursor: Math.max(current.cursor, response.cursor),
        items,
        answers: replaceById(current.answers, response.answer),
        deliveries,
      };
      cursorRef.current = next.cursor;
      writeMissionCache(OWNER_SNAPSHOT_CACHE_KEY, next);
      return next;
    });
  }, []);

  /** A newer item the server answered with (a 409's `current`), so the card and its draft agree at once. */
  const applyItem = useCallback((item: IMissionAttentionItem) => {
    etagRef.current = null;
    setSnapshot((current) => {
      if (!current) return current;
      const next = mergeMissionItem(current, normalizeMissionItem(item));
      writeMissionCache(OWNER_SNAPSHOT_CACHE_KEY, next);
      return next;
    });
  }, []);

  const applyBootstrap = useCallback((bootstrap: IMissionBootstrap) => {
    etagRef.current = null;
    bootstrapMutationEpoch.current += 1;
    setSnapshot((current) => {
      if (!current) return current;
      const next = { ...current, bootstrap };
      writeMissionCache(OWNER_SNAPSHOT_CACHE_KEY, next);
      return next;
    });
  }, []);

  return {
    snapshot,
    loading,
    refreshing,
    unsupported,
    error,
    lastSyncedAt,
    refresh,
    applyAnswer,
    applyItem,
    applyBootstrap,
  };
};

export default useMissionControl;
