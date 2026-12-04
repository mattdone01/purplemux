import { MAX_FINDS, MAX_PROCS } from '@/lib/agent-side/protocol';

// The runner's thread budgets: the one table of how many threadpool threads each class of call may hold at one time
// (later_runner_hung_fs and later_runner_proc, lead ruling D2). Node's async fs runs on libuv's threadpool, and a call on
// a mount that hangs, or a /proc read of a process in D state, holds its thread in the kernel until it answers,
// whatever the server gave up on. So each class has its own row, and the pool is larger than their sum: a class that is
// full refuses its own calls and never takes another class's threads.
//
// The rule of the floor and the reserve (the #219 review, lead i-4Mt8fRlvQv):
// - the floor: each class keeps at least RUNNER_CLASS_FLOOR thread, at every pool size, so no class refuses every call;
// - the reserve: RUNNER_POOL_HEADROOM threads that no class takes, for the runner's own pool work;
// - a pool of at least runnerPoolFloor() (the floors and the reserve) keeps both: the classes together hold at most the
//   pool past the reserve, at every size;
// - a smaller pool keeps the floors first, and the reserve is what is left: the classes hold one thread each, so a pool
//   with no more threads than classes is held whole by the classes, and nothing is reserved. With the four classes of
//   this table and #219's joined, that is every pool of four or less, libuv's default among them.
// Every row added to the table keeps the rule: runner-budgets.test.ts checks it at every pool under the need.
//
// The pool's size comes from the environment the runner starts with. Under tsx (how the unit runs runner.ts) the pool
// is up before runner.ts's first import, so a value set in code is never read: the unit sets UV_THREADPOOL_SIZE
// (RUNNER_POOL_ENV), and a start with no such line logs runner-threadpool-small.

/** The pool the unit gives the runner (`Environment=UV_THREADPOOL_SIZE=128`; runner-unit.test.ts pins the line). */
export const RUNNER_THREADPOOL_SIZE = 128;

/** The environment key that gives a runner its pool: the unit's line, and every other start of a runner passes it. */
export const RUNNER_POOL_ENV: Readonly<Record<'UV_THREADPOOL_SIZE', string>> = Object.freeze({ UV_THREADPOOL_SIZE: String(RUNNER_THREADPOOL_SIZE) });

/** Threads no class may take: what the runner's own pool work (dns, crypto, zlib) keeps (the reserve). */
export const RUNNER_POOL_HEADROOM = 2;

/** The threads each class keeps at every pool size (the floor). */
export const RUNNER_CLASS_FLOOR = 1;

/**
 * The rows: the most calls of each class in flight in the runner process, in all its sessions. The file and tail rows
 * come with later_runner_hung_fs (#219); whichever of the two merges second joins the tables.
 */
export const RUNNER_THREAD_BUDGETS = {
  /**
   * `proc` reads (later_runner_proc): a read of cmdline or environ takes the target's memory lock, so a process in D
   * state holds its thread. Two connections' worth of MAX_PROCS, so a new connection runs a full set while the held
   * reads of the one before it end.
   */
  procs: 2 * MAX_PROCS,
  /** `procFind` scans: two connections' worth of MAX_FINDS. */
  finds: 2 * MAX_FINDS,
} as const;

export type TRunnerThreadClass = keyof typeof RUNNER_THREAD_BUDGETS;
export type TRunnerThreadBudgets = Record<TRunnerThreadClass, number>;

/** A table of rows: the runner's, or the rows of two PRs joined (the tests run the rule on both). */
type TThreadRows<K extends string = string> = Readonly<Record<K, number>>;

/** The pool size the rows need: their sum and the headroom. */
export const runnerPoolNeed = (budgets: TThreadRows = RUNNER_THREAD_BUDGETS): number =>
  Object.values(budgets).reduce((sum, row) => sum + row, 0) + RUNNER_POOL_HEADROOM;

/** The smallest pool that keeps every class's floor and the whole reserve. */
export const runnerPoolFloor = (budgets: TThreadRows = RUNNER_THREAD_BUDGETS): number =>
  Object.keys(budgets).length * RUNNER_CLASS_FLOOR + RUNNER_POOL_HEADROOM;

/** libuv's own bounds on UV_THREADPOOL_SIZE. */
const POOL_DEFAULT = 4;
const POOL_MAX = 1024;

/** The environment a runner starts with: only UV_THREADPOOL_SIZE is read. */
export type TRunnerStartEnv = Readonly<Record<string, string | undefined>>;

/**
 * The size of the pool this process started with, as libuv reads UV_THREADPOOL_SIZE (measured with equal pbkdf2 jobs):
 * unset, 4; else n = atoi(value) (leading space, a sign, digits; no digits is 0); 0 gives 1; libuv keeps n in an
 * unsigned int, so a negative wraps, and anything over 1024 is 1024.
 */
export const startedPoolSize = (env: TRunnerStartEnv): number => {
  const raw = env.UV_THREADPOOL_SIZE;
  if (raw === undefined) return POOL_DEFAULT;
  const digits = /^\s*([+-]?\d+)/.exec(raw);
  const n = digits ? Number.parseInt(digits[1], 10) : 0;
  if (n === 0) return 1;
  return n < 0 || n > POOL_MAX ? POOL_MAX : n;
};

/**
 * The rows for a pool of `size`, by the rule of the floor and the reserve: the table when the pool holds their sum and
 * the reserve. Else each class gets its floor first, and the room past the reserve and the floors is split in proportion
 * to what each row holds over its floor, rounded down. The classes then hold at most the pool past the reserve, and no
 * class gets more in a smaller pool. A pool under runnerPoolFloor() gives each class its floor only.
 */
export const scaleThreadRows = <K extends string>(size: number, budgets: TThreadRows<K>): Record<K, number> => {
  const need = runnerPoolNeed(budgets);
  if (size >= need) return { ...budgets };
  const rows = Object.entries(budgets) as Array<[K, number]>;
  const floors = rows.length * RUNNER_CLASS_FLOOR;
  const rest = Math.max(0, size - RUNNER_POOL_HEADROOM - floors);
  const over = need - RUNNER_POOL_HEADROOM - floors;
  const scaled = {} as Record<K, number>;
  for (const [name, row] of rows) {
    scaled[name] = RUNNER_CLASS_FLOOR + Math.floor(((row - RUNNER_CLASS_FLOOR) * rest) / over);
  }
  return scaled;
};

/** The runner's rows for a pool of `size` (scaleThreadRows on RUNNER_THREAD_BUDGETS). */
export const runnerThreadBudgets = (size: number): TRunnerThreadBudgets => scaleThreadRows(size, RUNNER_THREAD_BUDGETS);

/** What a runner process starts with: its pool, its rows, and whether the pool is under what the rows need. */
export interface IRunnerThreads {
  size: number;
  need: number;
  budgets: TRunnerThreadBudgets;
  small: boolean;
}

export const runnerThreads = (env: TRunnerStartEnv): IRunnerThreads => {
  const size = startedPoolSize(env);
  const need = runnerPoolNeed();
  return { size, need, budgets: runnerThreadBudgets(size), small: size < need };
};
