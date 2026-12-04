import { onRateLimitsWritten, readRateLimitsFile } from '@/lib/rate-limits-cache';
import type { IRateLimitsCache } from '@/types/status';

const DEBOUNCE_MS = 500;

export type TRateLimitsCallback = (data: IRateLimitsCache) => void;

/**
 * The rate-limit cache's changes, for the status manager's broadcast (S5b2-2d). The cache is the server's own store and
 * only the server writes it, so the watcher hears each write in the process (`onRateLimitsWritten`), never through a
 * watch of a file. It reads the cache once at start, and calls `onChange` once per new `ts`, at most every 500 ms.
 */
export const createRateLimitsWatcher = (onChange: TRateLimitsCallback) => {
  let unsubscribe: (() => void) | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pending: IRateLimitsCache | null = null;
  let lastTs = 0;

  const notify = (data: IRateLimitsCache | null) => {
    if (!data?.ts || data.ts === lastTs) return;
    lastTs = data.ts;
    onChange(data);
  };

  const start = () => {
    if (unsubscribe) return;
    let heardWrite = false;
    const subscribed = onRateLimitsWritten((cache) => {
      heardWrite = true;
      pending = cache;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        const latest = pending;
        pending = null;
        notify(latest);
      }, DEBOUNCE_MS);
    });
    unsubscribe = subscribed;
    // The cache a previous run wrote. Once a write is heard, the listener has the newer cache: the read then counts
    // for nothing (its `ts` may differ and still be older, since a provider's own `ts` can go back).
    void readRateLimitsFile().then((cache) => {
      if (unsubscribe === subscribed && !heardWrite) notify(cache);
    });
  };

  const stop = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pending = null;
    unsubscribe?.();
    unsubscribe = null;
  };

  return { start, stop };
};
