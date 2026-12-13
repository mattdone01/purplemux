import { describe, expect, it, vi } from 'vitest';
import { createMissionPollScheduler, shouldRefreshForSignal } from '@/hooks/use-mission-control';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

describe('Mission Control polling scheduler', () => {
  it('allows only the current visibility epoch to schedule the next poll', async () => {
    const request = deferred();
    const refresh = vi.fn(() => request.promise);
    const scheduled: Array<() => void> = [];
    const scheduler = createMissionPollScheduler({
      refresh,
      isHidden: () => false,
      schedule: (callback) => {
        scheduled.push(callback);
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      cancel: vi.fn(),
    });

    scheduler.start();
    scheduler.restart();
    expect(refresh).toHaveBeenCalledTimes(2);

    request.resolve();
    await request.promise;
    await Promise.resolve();

    expect(scheduled).toHaveLength(1);
    scheduler.stop();
  });

  it('defers the initial poll when started in background mode until the interval elapses or restart runs', async () => {
    const refresh = vi.fn(async () => {});
    const scheduled: Array<() => void> = [];
    const scheduler = createMissionPollScheduler({
      refresh,
      isHidden: () => false,
      schedule: (callback) => {
        scheduled.push(callback);
        return scheduled.length as unknown as ReturnType<typeof setTimeout>;
      },
      cancel: vi.fn(),
    }, 30_000);

    scheduler.start(true);
    expect(refresh).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);

    scheduled[0]();
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('decides whether an incoming push signal requires a snapshot refresh', () => {
    expect(shouldRefreshForSignal(null, { source: 'ws', cursor: 5, at: 1 })).toBe(true);
    expect(shouldRefreshForSignal(5, { source: 'ws', cursor: 6, at: 1 })).toBe(true);
    expect(shouldRefreshForSignal(5, { source: 'ws', cursor: 5, at: 1 })).toBe(false);
    expect(shouldRefreshForSignal(5, { source: 'ws', cursor: 4, at: 1 })).toBe(false);
    expect(shouldRefreshForSignal(5, { source: 'alert', itemId: 'q-1', at: 1 })).toBe(true);
    expect(shouldRefreshForSignal(5, { source: 'reconnect', at: 1 })).toBe(true);
  });
});
