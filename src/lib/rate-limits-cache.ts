import fs from 'fs/promises';
import path from 'path';
import { serverHome } from '@/lib/homes';
import { createLogger } from '@/lib/logger';
import type { IRateLimitsCache, IRateLimitsData, TRateLimitsProvider } from '@/types/status';

/**
 * The rate-limit cache: the server's own store (S5b2-2d). Only the server writes it, from the statusline route and the
 * usage poller; no agent reads it. With no agent user it is the same path as before, in the one home.
 */
export const RATE_LIMITS_FILE = path.join(serverHome(), '.purplemux', 'rate-limits.json');

const log = createLogger('rate-limits');

export type TRateLimitsListener = (cache: IRateLimitsCache) => void;

const g = globalThis as unknown as { __ptRateLimitsWriteQueue?: Promise<void>; __ptRateLimitsListeners?: Set<TRateLimitsListener> };
if (!g.__ptRateLimitsWriteQueue) g.__ptRateLimitsWriteQueue = Promise.resolve();
// On globalThis: the statusline route (the app's bundle) writes, and the status manager (the server's) listens.
if (!g.__ptRateLimitsListeners) g.__ptRateLimitsListeners = new Set();
const listeners = g.__ptRateLimitsListeners;

/** Calls `listener` with each cache this process writes, after the write; returns the unsubscribe. */
export const onRateLimitsWritten = (listener: TRateLimitsListener): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** The whole cache as written, with its `ts`; null when there is none yet or it does not parse. */
export const readRateLimitsFile = async (): Promise<IRateLimitsCache | null> => {
  try {
    return JSON.parse(await fs.readFile(RATE_LIMITS_FILE, 'utf-8')) as IRateLimitsCache;
  } catch {
    return null;
  }
};

interface IWriteResult {
  cache: IRateLimitsCache;
  written: boolean;
}

export const readRateLimitsCache = async (): Promise<Partial<IRateLimitsCache>> => {
  const parsed: Partial<IRateLimitsCache> = (await readRateLimitsFile()) ?? {};
  return {
    ...(parsed.claude ? { claude: parsed.claude } : {}),
    ...(parsed.codex ? { codex: parsed.codex } : {}),
  };
};

export const writeProviderRateLimits = async (
  provider: TRateLimitsProvider,
  data: IRateLimitsData,
): Promise<IRateLimitsCache> => {
  const result = await enqueueProviderRateLimits(provider, data, false);
  return result.cache;
};

const enqueueProviderRateLimits = async (
  provider: TRateLimitsProvider,
  data: IRateLimitsData,
  onlyIfNewer: boolean,
): Promise<IWriteResult> => {
  const write = async (): Promise<IWriteResult> => {
    const cache = await readRateLimitsCache();
    const current = cache[provider];
    if (onlyIfNewer && current && current.ts >= data.ts) {
      return {
        cache: { ...cache, ts: cache.ts ?? current.ts },
        written: false,
      };
    }
    // Two writers share the claude entry: the statusline hook owns the
    // account-wide windows, the usage poller owns `scoped`. Whichever writes
    // last carries the other's field forward instead of clobbering it.
    const prevScoped = cache[provider]?.scoped;
    const merged: IRateLimitsData = data.scoped === undefined && prevScoped
      ? { ...data, scoped: prevScoped }
      : data;
    const next: IRateLimitsCache = {
      ...cache,
      ts: data.ts,
      [provider]: merged,
    };
    await fs.mkdir(path.dirname(RATE_LIMITS_FILE), { recursive: true });
    await fs.writeFile(RATE_LIMITS_FILE, JSON.stringify(next));
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch (err) {
        log.warn({ err }, 'rate-limits listener threw');
      }
    }
    return { cache: next, written: true };
  };

  const result = g.__ptRateLimitsWriteQueue!.then(write, write);
  g.__ptRateLimitsWriteQueue = result.then(() => undefined, () => undefined);
  return result;
};

export const writeProviderRateLimitsIfNewer = async (
  provider: TRateLimitsProvider,
  data: IRateLimitsData,
): Promise<boolean> => {
  const result = await enqueueProviderRateLimits(provider, data, true);
  return result.written;
};
