export interface IMissionUpdateSignal {
  source: 'ws' | 'alert' | 'reconnect' | 'mutation';
  cursor?: number;
  workspaceId?: string;
  itemId?: string;
  at: number;
}

type TMissionUpdateListener = (signal: IMissionUpdateSignal) => void;

interface ICacheEnvelope<T> {
  savedAt: number;
  data: T;
}

const SESSION_PREFIX = 'pmux:mc:v1:';
const MAX_ENTRY_CHARS = 1_500_000;
const MAX_FUTURE_SKEW_MS = 60_000;

const memoryCache = new Map<string, ICacheEnvelope<unknown>>();
const listeners = new Set<TMissionUpdateListener>();

const isEnvelope = (value: unknown): value is ICacheEnvelope<unknown> =>
  typeof value === 'object'
  && value !== null
  && typeof (value as { savedAt?: unknown }).savedAt === 'number'
  && Number.isFinite((value as { savedAt: number }).savedAt)
  && 'data' in value;

const isFresh = (savedAt: number, maxAgeMs: number, now: number): boolean =>
  savedAt <= now + MAX_FUTURE_SKEW_MS && now - savedAt <= maxAgeMs;

export interface IMissionCacheEntry<T> {
  savedAt: number;
  data: T;
}

export const readMissionCacheEntry = <T>(
  key: string,
  maxAgeMs: number,
  now = Date.now(),
): IMissionCacheEntry<T> | null => {
  const inMemory = memoryCache.get(key);
  if (inMemory) {
    if (isFresh(inMemory.savedAt, maxAgeMs, now)) return inMemory as IMissionCacheEntry<T>;
    memoryCache.delete(key);
  }

  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(`${SESSION_PREFIX}${key}`);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isEnvelope(parsed) || !isFresh(parsed.savedAt, maxAgeMs, now)) {
      window.sessionStorage.removeItem(`${SESSION_PREFIX}${key}`);
      return null;
    }
    memoryCache.set(key, parsed);
    return parsed as IMissionCacheEntry<T>;
  } catch {
    return null;
  }
};

export const readMissionCache = <T>(
  key: string,
  maxAgeMs: number,
  now = Date.now(),
): T | null => readMissionCacheEntry<T>(key, maxAgeMs, now)?.data ?? null;

export const writeMissionCache = <T>(
  key: string,
  data: T,
  now = Date.now(),
): void => {
  const envelope: ICacheEnvelope<T> = { savedAt: now, data };
  memoryCache.set(key, envelope);

  if (typeof window === 'undefined') return;
  try {
    const serialized = JSON.stringify(envelope);
    if (serialized.length > MAX_ENTRY_CHARS) return;
    window.sessionStorage.setItem(`${SESSION_PREFIX}${key}`, serialized);
  } catch {
    // QuotaExceededError or restricted storage; keep the in-memory copy only.
  }
};

export const clearMissionCacheKey = (key: string): void => {
  memoryCache.delete(key);
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(`${SESSION_PREFIX}${key}`);
  } catch {
    // Ignore storage access failures.
  }
};

export const subscribeMissionUpdates = (listener: TMissionUpdateListener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const emitMissionUpdate = (signal: Omit<IMissionUpdateSignal, 'at'> & { at?: number }): void => {
  const full: IMissionUpdateSignal = { ...signal, at: signal.at ?? Date.now() };
  for (const listener of [...listeners]) {
    try {
      listener(full);
    } catch {
      // One subscriber failing never prevents others from refreshing.
    }
  }
};

export const resetMissionCacheForTests = (): void => {
  memoryCache.clear();
  listeners.clear();
  if (typeof window === 'undefined') return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k?.startsWith(SESSION_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) window.sessionStorage.removeItem(k);
  } catch {
    // Ignore storage access failures.
  }
};
