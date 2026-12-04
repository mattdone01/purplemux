import { describe, expect, it, vi } from 'vitest';
import {
  RUNNER_POOL_ENV,
  RUNNER_POOL_HEADROOM,
  RUNNER_THREAD_BUDGETS,
  RUNNER_THREADPOOL_SIZE,
  runnerPoolNeed,
  runnerThreadBudgets,
  runnerThreads,
  startedPoolSize,
} from '@/lib/agent-side/runner-budgets';
import { MAX_FINDS, MAX_PROCS } from '@/lib/agent-side/protocol';
import { runnerProcessLimits } from '@/lib/agent-side/runner';

// later_runner_proc D2: one module owns the runner's thread budgets. The rows and the headroom fit in the pool the unit
// starts; a pool that started smaller scales every row down and says so once.

describe('the runner pool libuv started (startedPoolSize, libuv threadpool.c)', () => {
  it.each([
    ['not set', undefined, 4],
    ['the unit value', '128', 128],
    ['1', '1', 1],
    ['the largest', '1024', 1024],
    ['past the largest', '2000', 1024],
    ['a negative number (an unsigned int past the largest)', '-5', 1024],
    ['an empty value (atoi 0)', '', 1],
    ['no digits (atoi 0)', 'many', 1],
    ['0', '0', 1],
    ['-0', '-0', 1],
    ['a sign', '+7', 7],
    ['leading white space and trailing words', ' \t12 threads', 12],
    ['a sign and no digits (atoi 0)', '-', 1],
    ['a decimal point (atoi stops at it)', '3.9', 3],
  ])('%s: %s gives %d', (_name, value, size) => {
    expect(startedPoolSize(value === undefined ? {} : { UV_THREADPOOL_SIZE: value })).toBe(size);
  });
});

describe('the thread budgets (runnerThreadBudgets)', () => {
  it('the rows and the headroom fit in the unit\'s pool, and every row covers what one connection may hold', () => {
    expect(runnerPoolNeed()).toBe(RUNNER_THREAD_BUDGETS.procs + RUNNER_THREAD_BUDGETS.finds + RUNNER_POOL_HEADROOM);
    expect(runnerPoolNeed()).toBeLessThanOrEqual(RUNNER_THREADPOOL_SIZE);
    // A connection holds at most MAX_PROCS and MAX_FINDS; the process budget holds two connections' worth, so a new
    // connection runs a full set while the held reads of the one before it end.
    expect(RUNNER_THREAD_BUDGETS).toEqual({ procs: 2 * MAX_PROCS, finds: 2 * MAX_FINDS });
  });

  it('a pool that fits gives the rows unchanged, and a copy', () => {
    const rows = runnerThreadBudgets(RUNNER_THREADPOOL_SIZE);
    expect(rows).toEqual(RUNNER_THREAD_BUDGETS);
    rows.procs = 1;
    expect(RUNNER_THREAD_BUDGETS.procs).toBe(64);
    expect(RUNNER_POOL_ENV).toEqual({ UV_THREADPOOL_SIZE: '128' });
    expect(runnerThreadBudgets(runnerPoolNeed())).toEqual(RUNNER_THREAD_BUDGETS);
  });

  it.each([
    // room = size - 2, each row floor(row * room / 68), at least 1
    [runnerPoolNeed() - 1, { procs: 63, finds: 3 }],
    [36, { procs: 32, finds: 2 }],
    [4, { procs: 1, finds: 1 }],
    [2, { procs: 1, finds: 1 }],
    [1, { procs: 1, finds: 1 }],
  ])('a pool of %d scales the rows down in proportion, each at least 1: %j', (size, rows) => {
    expect(runnerThreadBudgets(size)).toEqual(rows);
  });

  it('a scaled pool never gives the classes more than the pool past its headroom, unless each row is at its floor of 1', () => {
    for (let size = 1; size < runnerPoolNeed(); size += 1) {
      const rows = runnerThreadBudgets(size);
      const sum = rows.procs + rows.finds;
      expect(sum <= Math.max(0, size - RUNNER_POOL_HEADROOM) || (rows.finds === 1 && rows.procs === 1), `size ${size}`).toBe(true);
    }
  });
});

describe('the runner start reads its budgets once (runnerThreads, runnerProcessLimits)', () => {
  it('a pool of the unit\'s size gives the rows and logs nothing', () => {
    const log = vi.fn();
    expect(runnerThreads(RUNNER_POOL_ENV)).toEqual({ size: 128, need: runnerPoolNeed(), budgets: RUNNER_THREAD_BUDGETS, small: false });
    expect(runnerProcessLimits(RUNNER_POOL_ENV, log)).toEqual({ procLimit: 64, findLimit: 4 });
    expect(log).not.toHaveBeenCalled();
  });

  it('a smaller pool logs runner-threadpool-small once, with its size, the need and the rows, and scales the limits', () => {
    const log = vi.fn();
    expect(runnerProcessLimits({}, log)).toEqual({ procLimit: 1, findLimit: 1 });
    expect(log.mock.calls).toEqual([['runner-threadpool-small', { size: 4, need: runnerPoolNeed(), budgets: { procs: 1, finds: 1 } }]]);
  });
});
