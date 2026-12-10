import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearMissionCacheKey,
  emitMissionUpdate,
  readMissionCache,
  readMissionCacheEntry,
  resetMissionCacheForTests,
  subscribeMissionUpdates,
  writeMissionCache,
} from '@/lib/mission-control-cache';

const createMemoryStorage = () => {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  };
};

describe('Mission Control client cache and update bus', () => {
  let storage: ReturnType<typeof createMemoryStorage>;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('window', { sessionStorage: storage });
    resetMissionCacheForTests();
  });

  afterEach(() => {
    resetMissionCacheForTests();
    vi.unstubAllGlobals();
  });

  it('persists entries across in-memory resets via sessionStorage and respects TTL', () => {
    writeMissionCache('github-board', { repos: 3 }, 10_000);
    expect(readMissionCache<{ repos: number }>('github-board', 60_000, 20_000)).toEqual({ repos: 3 });

    // Simulate reload: clear only the in-memory cache by writing directly to a fresh key in sessionStorage.
    storage.setItem('pmux:mc:v1:reloaded', JSON.stringify({ savedAt: 10_000, data: { ok: true } }));
    expect(readMissionCacheEntry<{ ok: boolean }>('reloaded', 60_000, 25_000)).toEqual({
      savedAt: 10_000,
      data: { ok: true },
    });

    // Expired entries are evicted and return null.
    expect(readMissionCache('reloaded', 10_000, 25_000)).toBeNull();
    expect(storage.getItem('pmux:mc:v1:reloaded')).toBeNull();
  });

  it('handles corrupt sessionStorage data and QuotaExceededError gracefully', () => {
    storage.setItem('pmux:mc:v1:corrupt', '{not-json');
    expect(readMissionCache('corrupt', 60_000, 10_000)).toBeNull();

    vi.stubGlobal('window', {
      sessionStorage: {
        ...storage,
        setItem: () => { throw new Error('QuotaExceededError'); },
      },
    });
    expect(() => writeMissionCache('quota', { count: 7 }, 10_000)).not.toThrow();
    expect(readMissionCache('quota', 60_000, 10_000)).toEqual({ count: 7 });

    clearMissionCacheKey('quota');
    expect(readMissionCache('quota', 60_000, 10_000)).toBeNull();
  });

  it('delivers Mission Control update signals and isolates throwing subscribers', () => {
    const received: unknown[] = [];
    const bad = vi.fn(() => { throw new Error('boom'); });
    const good = vi.fn((signal) => { received.push(signal); });

    const unsubBad = subscribeMissionUpdates(bad);
    const unsubGood = subscribeMissionUpdates(good);

    emitMissionUpdate({ source: 'ws', cursor: 99, itemId: 'q-1', at: 5_000 });
    expect(bad).toHaveBeenCalledTimes(1);
    expect(received).toEqual([{ source: 'ws', cursor: 99, itemId: 'q-1', at: 5_000 }]);

    unsubBad();
    unsubGood();
    emitMissionUpdate({ source: 'ws', cursor: 100, at: 6_000 });
    expect(good).toHaveBeenCalledTimes(1);
  });
});
