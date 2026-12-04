import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runnerProcessLimits, startRunner } from '@/lib/agent-side/runner';
import { MAX_PROCESS_TAILS } from '@/lib/agent-side/protocol';
import {
  RUNNER_MOUNT_LANE_MAX,
  RUNNER_POOL_ENV,
  RUNNER_POOL_HEADROOM,
  RUNNER_THREAD_BUDGETS,
  RUNNER_THREADPOOL_SIZE,
  runnerPoolNeed,
  runnerThreadBudgets,
  runnerThreads,
  startedPoolSize,
} from '@/lib/agent-side/runner-budgets';

// The runner's thread budgets (later_runner_hung_fs, lead ruling D2): one table, a pool at least their sum and 2, and a
// small pool scales every row down.

describe('the runner thread budgets', () => {
  it('the table: files 32, tails 16 (the tail budget), 4 per mount per class, headroom 2, a pool of 128', () => {
    expect(RUNNER_THREAD_BUDGETS).toEqual({ files: 32, tails: MAX_PROCESS_TAILS });
    expect(MAX_PROCESS_TAILS).toBe(16);
    expect(RUNNER_MOUNT_LANE_MAX).toBe(4);
    expect(RUNNER_POOL_HEADROOM).toBe(2);
    expect(RUNNER_THREADPOOL_SIZE).toBe(128);
    expect(RUNNER_POOL_ENV).toEqual({ UV_THREADPOOL_SIZE: '128' });
    expect(runnerPoolNeed()).toBe(32 + 16 + 2);
    expect(RUNNER_THREADPOOL_SIZE).toBeGreaterThanOrEqual(runnerPoolNeed());
  });

  it.each([
    ['unset', undefined, 4],
    ['empty', '', 1],
    ['no digits', 'abc', 1],
    ['0', '0', 1],
    ['1', '1', 1],
    ['128', '128', 128],
    ['leading space and a plus', '  +16', 16],
    ['digits then text', '16threads', 16],
    ['a negative wraps', '-1', 1024],
    ['over the max', '5000', 1024],
    ['the max', '1024', 1024],
    ['a decimal reads its whole part', '7.9', 7],
  ])('startedPoolSize as libuv reads it: %s', (_name, value, size) => {
    expect(startedPoolSize(value === undefined ? {} : { UV_THREADPOOL_SIZE: value })).toBe(size);
  });

  it('the floor rule: the default pool of 4 holds every row at its floor and the headroom', () => {
    expect(Object.keys(RUNNER_THREAD_BUDGETS).length + RUNNER_POOL_HEADROOM).toBeLessThanOrEqual(startedPoolSize({}));
  });

  it('a pool that holds the rows keeps the table', () => {
    expect(runnerThreadBudgets(128)).toEqual(RUNNER_THREAD_BUDGETS);
    expect(runnerThreadBudgets(runnerPoolNeed())).toEqual(RUNNER_THREAD_BUDGETS);
    expect(runnerThreadBudgets(1024)).toEqual(RUNNER_THREAD_BUDGETS);
  });

  it('a small pool scales each row in proportion (rounded down, at least 1), so the rows never take the headroom', () => {
    expect(runnerThreadBudgets(49)).toEqual({ files: 31, tails: 15 });
    expect(runnerThreadBudgets(16)).toEqual({ files: 9, tails: 4 });
    expect(runnerThreadBudgets(4)).toEqual({ files: 1, tails: 1 });
    expect(runnerThreadBudgets(1)).toEqual({ files: 1, tails: 1 });
    for (let size = RUNNER_POOL_HEADROOM + 2; size < runnerPoolNeed(); size += 1) {
      const rows = runnerThreadBudgets(size);
      expect(rows.files + rows.tails, `size ${size}`).toBeLessThanOrEqual(Math.max(2, size - RUNNER_POOL_HEADROOM));
    }
  });

  it('runnerThreads: the size, the need, the rows and whether the pool is small', () => {
    expect(runnerThreads(RUNNER_POOL_ENV)).toEqual({ size: 128, need: 50, budgets: RUNNER_THREAD_BUDGETS, small: false });
    expect(runnerThreads({})).toEqual({ size: 4, need: 50, budgets: { files: 1, tails: 1 }, small: true });
  });

  it('startRunner logs runner-threadpool-small once, with the scaled rows, when its pool is under the need; never with the unit\'s pool', () => {
    const socketPath = path.join(os.tmpdir(), `pmux-budgets-${process.pid}-none.sock`);
    for (const [env, expected] of [
      [{}, [['runner-threadpool-small', { size: 4, need: 50, budgets: { files: 1, tails: 1 } }]]],
      [{ UV_THREADPOOL_SIZE: '16' }, [['runner-threadpool-small', { size: 16, need: 50, budgets: { files: 9, tails: 4 } }]]],
      [RUNNER_POOL_ENV, []],
    ] as const) {
      const logs: Array<[string, Record<string, unknown>]> = [];
      const runner = startRunner({ socketPath, env, retryMs: 60_000, log: (event, fields) => logs.push([event, fields]) });
      runner.stop();
      expect(logs.filter(([event]) => event === 'runner-threadpool-small')).toEqual(expected);
    }
  });

  it('the process limits come from the started pool: the lanes\' rows and the tail limit are the scaled rows', () => {
    const logs: Array<[string, Record<string, unknown>]> = [];
    const small = runnerProcessLimits({ UV_THREADPOOL_SIZE: '16' }, (event, fields) => logs.push([event, fields]));
    expect({ rows: small.lanes.rows, tailLimit: small.tailLimit }).toEqual({ rows: { files: 9, tails: 4 }, tailLimit: 4 });
    expect(logs).toHaveLength(1);
    const full = runnerProcessLimits(RUNNER_POOL_ENV, (event, fields) => logs.push([event, fields]));
    expect({ rows: full.lanes.rows, tailLimit: full.tailLimit }).toEqual({ rows: { files: 32, tails: 16 }, tailLimit: 16 });
    expect(logs).toHaveLength(1);
  });
});
