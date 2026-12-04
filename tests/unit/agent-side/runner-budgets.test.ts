import { describe, expect, it, vi } from 'vitest';
import {
  RUNNER_CLASS_FLOOR,
  RUNNER_POOL_ENV,
  RUNNER_POOL_HEADROOM,
  RUNNER_THREAD_BUDGETS,
  RUNNER_THREADPOOL_SIZE,
  runnerPoolFloor,
  runnerPoolNeed,
  runnerThreadBudgets,
  runnerThreads,
  scaleThreadRows,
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
    // each class its floor of 1, then the rest past the reserve and the floors, size - 4, split by row - 1 over 66
    [runnerPoolNeed() - 1, { procs: 63, finds: 3 }],
    [36, { procs: 31, finds: 2 }],
    [6, { procs: 2, finds: 1 }],
    [4, { procs: 1, finds: 1 }],
    [2, { procs: 1, finds: 1 }],
    [1, { procs: 1, finds: 1 }],
  ])('a pool of %d: each class its floor, then the rest in proportion: %j', (size, rows) => {
    expect(runnerThreadBudgets(size)).toEqual(rows);
  });
});

// The rule of the floor and the reserve (the #219 review, lead i-4Mt8fRlvQv), at every pool under the need: on this
// table, and on the joined table of #219 (files, tails) and this PR (procs, finds), whichever merges second.
const JOINED = { files: 32, tails: 16, procs: RUNNER_THREAD_BUDGETS.procs, finds: RUNNER_THREAD_BUDGETS.finds } as const;
const sumOf = (rows: Readonly<Record<string, number>>): number => Object.values(rows).reduce((sum, row) => sum + row, 0);

describe.each([
  ['this table', RUNNER_THREAD_BUDGETS as Readonly<Record<string, number>>],
  ['the table joined with #219', JOINED as Readonly<Record<string, number>>],
])('the rule of the floor and the reserve at small pools: %s', (_name, table) => {
  const need = runnerPoolNeed(table);
  const floor = runnerPoolFloor(table);
  const classes = Object.keys(table).length;
  const sizes = Array.from({ length: need + 2 }, (_, i) => i + 1);

  it('the smallest pool that keeps both is the floors and the reserve', () => {
    expect(floor).toBe(classes * RUNNER_CLASS_FLOOR + RUNNER_POOL_HEADROOM);
    expect(RUNNER_CLASS_FLOOR).toBe(1);
  });

  it('the floor: every class keeps at least its floor at every pool, and never more than its row', () => {
    for (const size of sizes) {
      for (const [name, row] of Object.entries(scaleThreadRows(size, table))) {
        expect(row, `${name} at ${size}`).toBeGreaterThanOrEqual(RUNNER_CLASS_FLOOR);
        expect(row, `${name} at ${size}`).toBeLessThanOrEqual(table[name]);
      }
    }
  });

  it('the reserve: from the floors and the reserve up, the classes never hold the reserve', () => {
    for (const size of sizes.filter((size) => size >= floor)) {
      expect(sumOf(scaleThreadRows(size, table)), `pool ${size}`).toBeLessThanOrEqual(size - RUNNER_POOL_HEADROOM);
    }
  });

  it('a smaller pool keeps the floors first: each class holds its floor, and the reserve is what is left', () => {
    for (const size of sizes.filter((size) => size < floor)) {
      const rows = scaleThreadRows(size, table);
      expect(Object.values(rows), `pool ${size}`).toEqual(Array(classes).fill(RUNNER_CLASS_FLOOR));
      expect(Math.max(0, size - sumOf(rows)), `pool ${size}`).toBeLessThan(RUNNER_POOL_HEADROOM);
    }
    // a pool with no more threads than classes is held whole by the classes
    for (const size of sizes.filter((size) => size <= classes)) {
      expect(sumOf(scaleThreadRows(size, table)), `pool ${size}`).toBeGreaterThanOrEqual(size);
    }
  });

  it('no class gets more threads in a smaller pool, and the pool that holds the need gives the table', () => {
    for (const size of sizes.slice(1)) {
      const smaller = scaleThreadRows(size - 1, table);
      for (const [name, row] of Object.entries(scaleThreadRows(size, table))) {
        expect(smaller[name], `${name} at ${size - 1} and ${size}`).toBeLessThanOrEqual(row);
      }
    }
    expect(scaleThreadRows(need, table)).toEqual(table);
    expect(scaleThreadRows(need, table)).not.toBe(table);
  });
});

describe('the joined table at the pools the #219 review named', () => {
  it('a pool of 4 (libuv\'s default) is held whole by the four classes, one thread each', () => {
    expect(scaleThreadRows(4, JOINED)).toEqual({ files: 1, tails: 1, procs: 1, finds: 1 });
  });

  it('a pool of 6 keeps the reserve: one thread each, never a second for the largest row', () => {
    expect(scaleThreadRows(6, JOINED)).toEqual({ files: 1, tails: 1, procs: 1, finds: 1 });
  });

  it('the unit\'s pool of 128 holds the joined need of 118', () => {
    expect(runnerPoolNeed(JOINED)).toBe(118);
    expect(scaleThreadRows(RUNNER_THREADPOOL_SIZE, JOINED)).toEqual(JOINED);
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
