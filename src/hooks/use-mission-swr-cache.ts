import { useEffect, useRef } from 'react';
import type { KeyedMutator } from 'swr';
import { readMissionCacheEntry, writeMissionCache } from '@/lib/mission-control-cache';

/**
 * Hydrates an SWR entry from per-tab sessionStorage after mount (keeping SSR markup and SWRConfig
 * fallbacks deterministic) and persists every fresh server response across reloads.
 * Entries older than `freshMs` still paint immediately and trigger one background revalidation so
 * SWR never drops a fresh response behind an older cache hydration.
 */
const useMissionSwrCache = <T>(
  cacheKey: string | null,
  data: T | undefined,
  mutate: KeyedMutator<T>,
  maxAgeMs: number,
  freshMs = 0,
): void => {
  const hydratedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!cacheKey || data !== undefined || hydratedKeyRef.current === cacheKey) return;
    hydratedKeyRef.current = cacheKey;
    const entry = readMissionCacheEntry<T>(cacheKey, maxAgeMs);
    if (entry !== null) {
      const stale = freshMs <= 0 || Date.now() - entry.savedAt > freshMs;
      void mutate(entry.data, { revalidate: stale });
    }
  }, [cacheKey, data, freshMs, maxAgeMs, mutate]);

  useEffect(() => {
    if (!cacheKey || data === undefined) return;
    writeMissionCache(cacheKey, data);
  }, [cacheKey, data]);
};

export default useMissionSwrCache;
