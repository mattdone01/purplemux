import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runnerProcessLimits, startRunner } from '@/lib/agent-side/runner';
import { AGENT_PROC_FIND_ENVIRON_AT_ONCE } from '@/lib/agent-side/proc';
import { MAX_FINDS, MAX_PROCESS_TAILS, MAX_PROCS } from '@/lib/agent-side/protocol';
import {
  findLimitsOf,
  RUNNER_CLASS_FLOOR,
  RUNNER_MOUNT_LANE_MAX,
  RUNNER_POOL_ENV,
  RUNNER_POOL_HEADROOM,
  RUNNER_THREAD_BUDGETS,
  RUNNER_THREADPOOL_SIZE,
  runnerPoolFloor,
  runnerPoolNeed,
  runnerThreadBudgets,
  runnerThreads,
  scaleThreadRows,
  SERVER_POOL_ENV,
  SERVER_THREAD_BUDGETS,
  SERVER_THREADPOOL_SIZE,
  serverThreads,
  startedPoolSize,
} from '@/lib/agent-side/thread-budgets';

// The thread budgets (later_runner_hung_fs and later_runner_proc, lead ruling D2; the server's profile: #227): a table, a pool at least
// their sum and the reserve, and a small pool scales every row down by the rule of the floor and the reserve.

const sumOf = (rows: Readonly<Record<string, number>>): number => Object.values(rows).reduce((sum, row) => sum + row, 0);

describe('the runner thread budgets', () => {
  it('the table: files 32, tails 16, procs 64, finds 8 (4 scans of 2 threads), 4 per mount per class, reserve 2, a pool of 128', () => {
    expect(RUNNER_THREAD_BUDGETS).toEqual({ files: 32, tails: MAX_PROCESS_TAILS, procs: 2 * MAX_PROCS, finds: 2 * MAX_FINDS * AGENT_PROC_FIND_ENVIRON_AT_ONCE });
    expect([MAX_PROCESS_TAILS, MAX_PROCS, MAX_FINDS, AGENT_PROC_FIND_ENVIRON_AT_ONCE]).toEqual([16, 32, 2, 2]);
    expect(RUNNER_THREAD_BUDGETS.finds).toBe(8);
    expect(RUNNER_MOUNT_LANE_MAX).toBe(4);
    expect(RUNNER_POOL_HEADROOM).toBe(2);
    expect(RUNNER_THREADPOOL_SIZE).toBe(128);
    expect(RUNNER_POOL_ENV).toEqual({ UV_THREADPOOL_SIZE: '128' });
    // the lead's sum (#223 r1 (1)): 32 + 16 + 64 + 8 and the reserve is 122, under the unit's 128
    expect(runnerPoolNeed()).toBe(122);
    expect(RUNNER_THREADPOOL_SIZE).toBeGreaterThanOrEqual(runnerPoolNeed());
  });

  it.each([
    ['unset', undefined, 4],
    ['empty', '', 1],
    ['no digits', 'abc', 1],
    ['a sign and no digits (atoi 0)', '-', 1],
    ['0', '0', 1],
    ['-0', '-0', 1],
    ['1', '1', 1],
    ['128', '128', 128],
    ['leading space and a plus', '  +16', 16],
    ['leading white space and trailing words', ' \t12 threads', 12],
    ['digits then text', '16threads', 16],
    ['a negative wraps', '-1', 1024],
    ['over the max', '5000', 1024],
    ['the max', '1024', 1024],
    ['a decimal reads its whole part', '7.9', 7],
  ])('startedPoolSize as libuv reads it: %s', (_name, value, size) => {
    expect(startedPoolSize(value === undefined ? {} : { UV_THREADPOOL_SIZE: value })).toBe(size);
  });

  it('a pool that holds the rows keeps the table, as a copy', () => {
    const rows = runnerThreadBudgets(RUNNER_THREADPOOL_SIZE);
    expect(rows).toEqual(RUNNER_THREAD_BUDGETS);
    rows.procs = 1;
    expect(RUNNER_THREAD_BUDGETS.procs).toBe(64);
    expect(runnerThreadBudgets(runnerPoolNeed())).toEqual(RUNNER_THREAD_BUDGETS);
    expect(runnerThreadBudgets(1024)).toEqual(RUNNER_THREAD_BUDGETS);
  });

  it.each([
    // each class its floor of 1, then the room past the reserve and the floors (size - 6) split by (row - 1) over 116
    [121, { files: 31, tails: 15, procs: 63, finds: 7 }],
    [49, { files: 12, tails: 6, procs: 24, finds: 3 }],
    [23, { files: 5, tails: 3, procs: 10, finds: 2 }],
    [16, { files: 3, tails: 2, procs: 6, finds: 1 }],
    [7, { files: 1, tails: 1, procs: 1, finds: 1 }],
    [6, { files: 1, tails: 1, procs: 1, finds: 1 }],
    [4, { files: 1, tails: 1, procs: 1, finds: 1 }],
    [1, { files: 1, tails: 1, procs: 1, finds: 1 }],
  ])('a pool of %d: each class its floor, then the rest in proportion: %j', (size, rows) => {
    expect(runnerThreadBudgets(size)).toEqual(rows);
  });

  it('a table with every row at its floor: each row is its floor at every pool, never NaN', () => {
    for (const size of [1, 2, 3, 4, 5, 128]) expect(scaleThreadRows(size, { files: 1, tails: 1 })).toEqual({ files: 1, tails: 1 });
  });
});

// The rule of the floor and the reserve (#219 r1 (7), lead i-4Mt8fRlvQv), at every pool under the need: on the runner's
// table, and on another table, so a row added later keeps it.
describe.each([
  ['the runner\'s table', RUNNER_THREAD_BUDGETS as Readonly<Record<string, number>>],
  ['a two-class table (files 32, tails 16)', { files: 32, tails: 16 } as Readonly<Record<string, number>>],
  ['the server\'s table (single-user mode, #227)', SERVER_THREAD_BUDGETS as Readonly<Record<string, number>>],
])('the rule of the floor and the reserve: %s', (_name, table) => {
  const need = runnerPoolNeed(table);
  const floor = runnerPoolFloor(table);
  const classes = Object.keys(table).length;
  const sizes = Array.from({ length: need + 8 }, (_, i) => i + 1);

  it('the smallest pool that keeps both is the floors and the reserve', () => {
    expect(floor).toBe(classes * RUNNER_CLASS_FLOOR + RUNNER_POOL_HEADROOM);
    expect(RUNNER_CLASS_FLOOR).toBe(1);
  });

  it('the floor: every class keeps at least its floor at every pool, and never more than its row', () => {
    for (const size of sizes) {
      const rows = scaleThreadRows(size, table);
      expect(Object.keys(rows)).toEqual(Object.keys(table));
      for (const [name, row] of Object.entries(rows)) {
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

describe('the runner\'s table at the pools the #219 review named', () => {
  it('the default pool of 4 is held whole by the four classes, one thread each', () => {
    expect(runnerPoolFloor()).toBe(6);
    expect(runnerThreadBudgets(4)).toEqual({ files: 1, tails: 1, procs: 1, finds: 1 });
  });

  it('pools of 6 and 7 keep the reserve: one thread each, never a second for the largest row', () => {
    expect(runnerThreadBudgets(6)).toEqual({ files: 1, tails: 1, procs: 1, finds: 1 });
    expect(runnerThreadBudgets(7)).toEqual({ files: 1, tails: 1, procs: 1, finds: 1 });
  });
});

// #223 r1 (1): a marker scan holds up to AGENT_PROC_FIND_ENVIRON_AT_ONCE threads (its environ reads), so the finds row
// is in threads, and the scans in flight come from it.
describe('the find limits from the finds row (findLimitsOf)', () => {
  it('the unit\'s row of 8 threads: 4 scans, 2 environ reads each', () => {
    expect(findLimitsOf(RUNNER_THREAD_BUDGETS.finds)).toEqual({ finds: 4, environAtOnce: 2 });
    expect(findLimitsOf(RUNNER_THREAD_BUDGETS.finds).finds).toBe(2 * MAX_FINDS);
  });

  it('at every row from the floor up, the scans hold at most the row, and a row of one still runs one scan', () => {
    for (let row = RUNNER_CLASS_FLOOR; row <= 2 * RUNNER_THREAD_BUDGETS.finds; row += 1) {
      const limits = findLimitsOf(row);
      expect(limits.finds, `row ${row}`).toBeGreaterThanOrEqual(1);
      expect(limits.environAtOnce, `row ${row}`).toBeGreaterThanOrEqual(1);
      expect(limits.environAtOnce, `row ${row}`).toBeLessThanOrEqual(AGENT_PROC_FIND_ENVIRON_AT_ONCE);
      expect(limits.finds * limits.environAtOnce, `row ${row}`).toBeLessThanOrEqual(row);
    }
    expect(findLimitsOf(1)).toEqual({ finds: 1, environAtOnce: 1 });
    expect(findLimitsOf(3)).toEqual({ finds: 1, environAtOnce: 2 });
  });
});

describe('the runner start reads its budgets once (runnerThreads, runnerProcessLimits, startRunner)', () => {
  it('runnerThreads: the size, the need, the rows and whether the pool is small', () => {
    expect(runnerThreads(RUNNER_POOL_ENV)).toEqual({ size: 128, need: 122, budgets: RUNNER_THREAD_BUDGETS, small: false });
    expect(runnerThreads({})).toEqual({ size: 4, need: 122, budgets: { files: 1, tails: 1, procs: 1, finds: 1 }, small: true });
  });

  it('the unit\'s pool gives the rows as the limits and logs nothing', () => {
    const log = vi.fn();
    const full = runnerProcessLimits(RUNNER_POOL_ENV, log);
    expect({ rows: full.lanes.rows, tailLimit: full.tailLimit, procLimit: full.procLimit, findLimit: full.findLimit, findEnvironAtOnce: full.findEnvironAtOnce })
      .toEqual({ rows: { files: 32, tails: 16 }, tailLimit: 16, procLimit: 64, findLimit: 4, findEnvironAtOnce: 2 });
    expect(log).not.toHaveBeenCalled();
  });

  it('a smaller pool logs runner-threadpool-small once, with its size, the need and the rows, and scales every limit', () => {
    const log = vi.fn();
    const small = runnerProcessLimits({ UV_THREADPOOL_SIZE: '16' }, log);
    expect({ rows: small.lanes.rows, tailLimit: small.tailLimit, procLimit: small.procLimit, findLimit: small.findLimit, findEnvironAtOnce: small.findEnvironAtOnce })
      .toEqual({ rows: { files: 3, tails: 2 }, tailLimit: 2, procLimit: 6, findLimit: 1, findEnvironAtOnce: 1 });
    expect(log.mock.calls).toEqual([['runner-threadpool-small', { size: 16, need: 122, budgets: { files: 3, tails: 2, procs: 6, finds: 1 } }]]);
    const none = vi.fn();
    expect(runnerProcessLimits({}, none)).toMatchObject({ tailLimit: 1, procLimit: 1, findLimit: 1, findEnvironAtOnce: 1 });
    expect(none).toHaveBeenCalledTimes(1);
  });

  it('startRunner logs runner-threadpool-small once, with the scaled rows, when its pool is under the need; never with the unit\'s pool', () => {
    const socketPath = path.join(os.tmpdir(), `pmux-budgets-${process.pid}-none.sock`);
    for (const [env, expected] of [
      [{}, [['runner-threadpool-small', { size: 4, need: 122, budgets: { files: 1, tails: 1, procs: 1, finds: 1 } }]]],
      [{ UV_THREADPOOL_SIZE: '16' }, [['runner-threadpool-small', { size: 16, need: 122, budgets: { files: 3, tails: 2, procs: 6, finds: 1 } }]]],
      [RUNNER_POOL_ENV, []],
    ] as const) {
      const logs: Array<[string, Record<string, unknown>]> = [];
      const runner = startRunner({ socketPath, env, retryMs: 60_000, log: (event, fields) => logs.push([event, fields]) });
      runner.stop();
      expect(logs.filter(([event]) => event === 'runner-threadpool-small')).toEqual(expected);
    }
  });
});

// The server's profile (later_local_hung_fs, #227): its own table in single-user mode, under the same floor rule.
describe('the server thread budgets', () => {
  it('the table: files 32, tails 16, server 14, headroom 2: a pool of 64', () => {
    expect(SERVER_THREAD_BUDGETS).toEqual({ files: 32, tails: MAX_PROCESS_TAILS, server: 14 });
    expect(runnerPoolNeed(SERVER_THREAD_BUDGETS)).toBe(SERVER_THREADPOOL_SIZE);
    expect(SERVER_THREADPOOL_SIZE).toBe(64);
    expect(SERVER_POOL_ENV).toEqual({ UV_THREADPOOL_SIZE: '64' });
    expect(Object.isFrozen(SERVER_POOL_ENV)).toBe(true);
  });

  it('a server with its key gets the full rows, and is not small', () => {
    expect(serverThreads(SERVER_POOL_ENV)).toEqual({ size: 64, need: 64, budgets: { ...SERVER_THREAD_BUDGETS }, small: false });
  });

  it('a server with no key (libuv\'s pool of 4): 1 file call and 1 tail, and 2 threads that no lane can take', () => {
    const threads = serverThreads({});
    expect(threads).toEqual({ size: 4, need: 64, budgets: { files: 1, tails: 1, server: 1 }, small: true });
    expect(threads.size - threads.budgets.files - threads.budgets.tails).toBeGreaterThanOrEqual(RUNNER_POOL_HEADROOM);
  });

  it('from the server table\'s floor (5) up, the lanes\' rows leave the headroom and at least one thread for the server', () => {
    expect(runnerPoolFloor(SERVER_THREAD_BUDGETS)).toBe(5);
    for (let size = runnerPoolFloor(SERVER_THREAD_BUDGETS); size <= 80; size += 1) {
      const { budgets } = serverThreads({ UV_THREADPOOL_SIZE: String(size) });
      expect(size - budgets.files - budgets.tails).toBeGreaterThanOrEqual(RUNNER_POOL_HEADROOM + 1);
    }
  });
});
