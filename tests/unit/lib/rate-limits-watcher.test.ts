import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';

// S5b2: the rate-limits watch goes through the agent side, with content-free events; a lost or refused watch retries.

const dir = path.join(os.tmpdir(), `rate-limits-watch-${process.pid}`);
const file = path.join(dir, 'rate-limits.json');
vi.mock('@/lib/statusline-script', () => ({ RATE_LIMITS_FILE: path.join(os.tmpdir(), `rate-limits-watch-${process.pid}`, 'rate-limits.json') }));

const { createRateLimitsWatcher } = await import('@/lib/rate-limits-watcher');

interface IArmed { request: IAgentWatchRequest; handlers: IAgentWatchHandlers; closed: boolean; fail?: (e: Error) => void }

const fakeSide = (refuse = false) => {
  const armed: IArmed[] = [];
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    watch: (request, handlers) => {
      const entry: IArmed = { request, handlers, closed: false };
      armed.push(entry);
      const ready = refuse ? Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })) : Promise.resolve();
      return { ready, close: () => { entry.closed = true; } };
    },
  });
  return armed;
};

beforeEach(async () => {
  await fs.mkdir(dir, { recursive: true });
  vi.useFakeTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  setAgentSide(null);
  await fs.rm(dir, { recursive: true, force: true });
});

describe('createRateLimitsWatcher on the agent side', () => {
  it('watches the file entry in its directory and re-reads it on a change', async () => {
    const armed = fakeSide();
    const onChange = vi.fn();
    const watcher = createRateLimitsWatcher(onChange);
    watcher.start();
    expect(armed[0].request).toEqual({ path: dir, kind: 'dir', name: 'rate-limits.json' });
    await fs.writeFile(file, JSON.stringify({ ts: 7 }));
    armed[0].handlers.onChange();
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith({ ts: 7 }));
    watcher.stop();
    expect(armed[0].closed).toBe(true);
  });

  it('reads the file once when armed, so a write between the start read and arming is seen (r2 B)', async () => {
    let arm = () => {};
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      watch: () => ({ ready: new Promise<void>((resolve) => { arm = resolve; }), close: () => {} }),
    });
    const onChange = vi.fn();
    const watcher = createRateLimitsWatcher(onChange);
    watcher.start();
    await vi.advanceTimersByTimeAsync(50);
    await fs.writeFile(file, JSON.stringify({ ts: 9 }));
    await vi.advanceTimersByTimeAsync(50);
    expect(onChange).not.toHaveBeenCalled();
    arm();
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith({ ts: 9 }));
    watcher.stop();
  });

  it('a refused watch does not read on its refusal', async () => {
    fakeSide(true);
    const onChange = vi.fn();
    const watcher = createRateLimitsWatcher(onChange);
    watcher.start();
    await vi.advanceTimersByTimeAsync(50);
    await fs.writeFile(file, JSON.stringify({ ts: 11 }));
    await vi.advanceTimersByTimeAsync(100);
    expect(onChange).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('a lost watch closes and re-arms after 5 s', async () => {
    const armed = fakeSide();
    const watcher = createRateLimitsWatcher(() => {});
    watcher.start();
    armed[0].handlers.onLost?.();
    expect(armed[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(armed).toHaveLength(2);
    watcher.stop();
  });

  it('a refused watch re-arms after 5 s, and stop cancels the pending retry', async () => {
    const armed = fakeSide(true);
    const watcher = createRateLimitsWatcher(() => {});
    watcher.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(armed).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(0);
    watcher.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(armed).toHaveLength(2);
  });

  it('a lost event from an old handle after a restart does nothing', async () => {
    const armed = fakeSide();
    const watcher = createRateLimitsWatcher(() => {});
    watcher.start();
    watcher.stop();
    watcher.start();
    armed[0].handlers.onLost?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(armed).toHaveLength(2);
    expect(armed[1].closed).toBe(false);
    watcher.stop();
  });
});
