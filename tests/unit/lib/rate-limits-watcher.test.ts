import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IRateLimitsCache, IRateLimitsData } from '@/types/status';

// S5b2-2d: the rate-limit cache is the server's own store, in the server home. The watcher hears each write in the
// process (onRateLimitsWritten), never through a watch of the file, and reads the cache a previous run wrote once.

const mockHome = vi.hoisted(() => ({ value: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const claude = (ts: number): IRateLimitsData => ({ ts, five_hour: { used_percentage: 5, resets_at: 1 }, seven_day: null });
const cacheFile = () => path.join(mockHome.value, '.purplemux', 'rate-limits.json');

const load = async () => {
  vi.resetModules();
  Reflect.deleteProperty(globalThis, '__ptRateLimitsListeners');
  Reflect.deleteProperty(globalThis, '__ptRateLimitsWriteQueue');
  return { cache: await import('@/lib/rate-limits-cache'), watcher: await import('@/lib/rate-limits-watcher') };
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-rate-limits-'));
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('the rate-limit cache is a server store (S5b2-2d)', () => {
  it('lives under the server home', async () => {
    const { cache } = await load();
    expect(cache.RATE_LIMITS_FILE).toBe(cacheFile());
  });

  it('tells each listener the cache it wrote, after the write; a listener that throws fails no write', async () => {
    const { cache } = await load();
    const heard: IRateLimitsCache[] = [];
    cache.onRateLimitsWritten(() => { throw new Error('listener broke'); });
    const off = cache.onRateLimitsWritten((written) => heard.push(written));
    await cache.writeProviderRateLimits('claude', claude(7));
    expect(heard).toEqual([{ ts: 7, claude: claude(7) }]);
    expect(JSON.parse(await fs.readFile(cacheFile(), 'utf-8'))).toEqual(heard[0]);
    off();
    await cache.writeProviderRateLimits('claude', claude(8));
    expect(heard).toHaveLength(1);
  });

  it('tells no listener of a write that failed', async () => {
    // A file where the cache's folder goes: the write cannot make the folder, so it rejects.
    await fs.writeFile(path.dirname(cacheFile()), 'not a folder');
    const { cache } = await load();
    const heard = vi.fn();
    cache.onRateLimitsWritten(heard);
    await expect(cache.writeProviderRateLimits('claude', claude(7))).rejects.toThrow();
    expect(heard).not.toHaveBeenCalled();
  });

  it('tells no listener of a write it did not make (an older codex entry)', async () => {
    const { cache } = await load();
    await cache.writeProviderRateLimits('codex', { ts: 9, five_hour: null, seven_day: null });
    const heard = vi.fn();
    cache.onRateLimitsWritten(heard);
    expect(await cache.writeProviderRateLimitsIfNewer('codex', { ts: 8, five_hour: null, seven_day: null })).toBe(false);
    expect(heard).not.toHaveBeenCalled();
  });
});

describe('createRateLimitsWatcher hears the writes in the process', () => {
  it('reads the cache a previous run wrote once at start', async () => {
    await fs.mkdir(path.dirname(cacheFile()), { recursive: true });
    await fs.writeFile(cacheFile(), JSON.stringify({ ts: 3, claude: claude(3) }));
    const { watcher } = await load();
    const onChange = vi.fn();
    const w = watcher.createRateLimitsWatcher(onChange);
    w.start();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith({ ts: 3, claude: claude(3) }));
    w.stop();
  });

  it('calls onChange once per new ts, with the latest cache of a burst, 500 ms after it', async () => {
    const { cache, watcher } = await load();
    vi.useFakeTimers();
    const onChange = vi.fn();
    const w = watcher.createRateLimitsWatcher(onChange);
    w.start();
    await cache.writeProviderRateLimits('claude', claude(10));
    await cache.writeProviderRateLimits('claude', claude(11));
    await vi.advanceTimersByTimeAsync(499);
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onChange.mock.calls).toEqual([[{ ts: 11, claude: claude(11) }]]);
    await cache.writeProviderRateLimits('claude', claude(11));
    await vi.advanceTimersByTimeAsync(500);
    expect(onChange).toHaveBeenCalledTimes(1);
    w.stop();
  });

  it('a start read that answers after a write is heard never broadcasts the older cache', async () => {
    await fs.mkdir(path.dirname(cacheFile()), { recursive: true });
    await fs.writeFile(cacheFile(), JSON.stringify({ ts: 50, claude: claude(50) }));
    const { cache, watcher } = await load();
    let answer = () => {};
    const gate = new Promise<void>((resolve) => { answer = resolve; });
    const real = cache.readRateLimitsFile;
    const onChange = vi.fn();
    vi.spyOn(cache, 'readRateLimitsFile').mockImplementation(async () => { const read = await real(); await gate; return read; });
    // A write whose ts is lower than the file's: a provider's own ts can go back. It is still the newer cache.
    const w = watcher.createRateLimitsWatcher(onChange);
    w.start();
    await cache.writeProviderRateLimits('codex', { ts: 40, five_hour: null, seven_day: null });
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    answer();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(onChange.mock.calls.map(([data]) => data.ts)).toEqual([40]);
    w.stop();
  });

  it('a start read that answers after stop broadcasts nothing', async () => {
    await fs.mkdir(path.dirname(cacheFile()), { recursive: true });
    await fs.writeFile(cacheFile(), JSON.stringify({ ts: 30, claude: claude(30) }));
    const { watcher } = await load();
    const onChange = vi.fn();
    const w = watcher.createRateLimitsWatcher(onChange);
    w.start();
    w.stop();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('stop ends the subscription and drops a pending change', async () => {
    const { cache, watcher } = await load();
    vi.useFakeTimers();
    const onChange = vi.fn();
    const w = watcher.createRateLimitsWatcher(onChange);
    w.start();
    await cache.writeProviderRateLimits('claude', claude(20));
    w.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await cache.writeProviderRateLimits('claude', claude(21));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onChange).not.toHaveBeenCalled();
  });
});
