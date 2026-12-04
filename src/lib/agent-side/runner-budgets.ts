import { AGENT_PROC_FIND_ENVIRON_AT_ONCE } from '@/lib/agent-side/proc';
import { MAX_FINDS, MAX_PROCESS_TAILS, MAX_PROCS } from '@/lib/agent-side/protocol';

// The runner's thread budgets: the one table of how many threadpool threads each class of call may hold at one time
// (later_runner_hung_fs and later_runner_proc, lead ruling D2). Node's async fs runs on libuv's threadpool, and a call on
// a mount that hangs, or a /proc read of a process in D state, holds its thread in the kernel until it answers, whatever
// the server gave up on. So each class has its own row, and the pool is larger than their sum: a class that is full
// refuses its own calls and never takes another class's threads.
//
// The rule of the floor and the reserve (#219 r1 (7), lead i-4Mt8fRlvQv):
// - the floor: each class keeps at least RUNNER_CLASS_FLOOR thread, at every pool size, so no class refuses every call;
// - the reserve: RUNNER_POOL_HEADROOM threads that no class takes, for the runner's own pool work;
// - a pool of at least runnerPoolFloor() (the floors and the reserve) keeps both: the classes together hold at most the
//   pool past the reserve, at every size;
// - a smaller pool keeps the floors first, and the reserve is what is left: with the four classes of this table, every
//   pool of five or less, libuv's default of 4 among them, is held whole by the classes at their floors.
// Every row added to the table keeps the rule: runner-budgets.test.ts checks it at every pool under the need.
//
// The pool's size comes from the environment the runner starts with. Under tsx (how the unit runs runner.ts) the pool
// is up before runner.ts's first import, so a value set in code is never read: the unit sets UV_THREADPOOL_SIZE, and so
// does every other start of a runner (tests/unit/agent-side/runner-starts.test.ts lists them).

/** The pool the unit gives the runner (`Environment=UV_THREADPOOL_SIZE=128`; runner-unit.test.ts pins the line). */
export const RUNNER_THREADPOOL_SIZE = 128;

/** The environment key that gives a runner its pool: the unit's line, and every other start of a runner passes it. */
export const RUNNER_POOL_ENV: Readonly<Record<'UV_THREADPOOL_SIZE', string>> = Object.freeze({ UV_THREADPOOL_SIZE: String(RUNNER_THREADPOOL_SIZE) });

/** Threads no class may take: what the runner's own pool work (dns, crypto, zlib) keeps. */
export const RUNNER_POOL_HEADROOM = 2;

/** The rows: the most threads each class holds in the runner process, in all its sessions. */
export const RUNNER_THREAD_BUDGETS = {
  /** File calls (IAgentFiles but tail), in all mounts: runner-fs-lanes.ts. */
  files: 32,
  /** Tails: the tail budget (MAX_PROCESS_TAILS). */
  tails: MAX_PROCESS_TAILS,
  /**
   * `proc` reads (later_runner_proc), one thread each: a read of cmdline or environ takes the target's memory lock, so a
   * process in D state holds its thread. Two connections' worth of MAX_PROCS, so a new connection runs a full set while
   * the held reads of the one before it end.
   */
  procs: 2 * MAX_PROCS,
  /**
   * `procFind` scans: two connections' worth of MAX_FINDS, each holding at most AGENT_PROC_FIND_ENVIRON_AT_ONCE threads
   * (its environ reads; its stat reads do not hold). findLimitsOf turns the row into scans.
   */
  finds: 2 * MAX_FINDS * AGENT_PROC_FIND_ENVIRON_AT_ONCE,
} as const;

export type TRunnerThreadClass = keyof typeof RUNNER_THREAD_BUDGETS;
export type TRunnerThreadBudgets = Record<TRunnerThreadClass, number>;

/**
 * The most calls of one class in flight on one mount (runner-fs-lanes.ts). It is a bound inside a row, not a row: a
 * mount that hangs holds at most this many threads of each class that goes through the lanes.
 */
export const RUNNER_MOUNT_LANE_MAX = 4;

/** A table of rows: the runner's, or another table the tests run the rule on. */
type TThreadRows<K extends string = string> = Readonly<Record<K, number>>;

/** The pool size the rows need: their sum and the headroom. */
export const runnerPoolNeed = (budgets: TThreadRows = RUNNER_THREAD_BUDGETS): number =>
  Object.values(budgets).reduce((sum, row) => sum + row, 0) + RUNNER_POOL_HEADROOM;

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

/** The fewest threads a row ever gets: a class at its floor still serves one call at a time. */
export const RUNNER_CLASS_FLOOR = 1;

/**
 * The floor rule (#219 r1 (7)): the smallest pool whose rows, each at RUNNER_CLASS_FLOOR, leave RUNNER_POOL_HEADROOM
 * free. Under it, the rows at their floors can hold the whole pool; a row added to a table keeps the default pool (4)
 * at or over this, or the runner's start says why not.
 */
export const runnerPoolFloor = (table: TThreadRows = RUNNER_THREAD_BUDGETS): number =>
  Object.keys(table).length * RUNNER_CLASS_FLOOR + RUNNER_POOL_HEADROOM;

/**
 * The rows of `table` for a pool of `size`. A pool that holds the table's need keeps the table. Else each row gets its
 * floor first, and the room past the headroom and the floors is split by (row - floor), rounded down. So from
 * runnerPoolFloor(table) up the rows never take the headroom, and no row falls as the pool grows.
 */
export const scaleThreadRows = <K extends string>(size: number, table: TThreadRows<K>): Record<K, number> => {
  const need = runnerPoolNeed(table);
  if (size >= need) return { ...table };
  const rows = Object.entries(table) as Array<[K, number]>;
  const floors = rows.length * RUNNER_CLASS_FLOOR;
  const room = Math.max(0, size - RUNNER_POOL_HEADROOM - floors);
  const over = need - RUNNER_POOL_HEADROOM - floors;
  const scaled = {} as Record<K, number>;
  // Every row at its floor leaves nothing to split (and 0 / 0 is NaN): each row is its floor.
  for (const [name, row] of rows) scaled[name] = over === 0 ? RUNNER_CLASS_FLOOR : RUNNER_CLASS_FLOOR + Math.floor(((row - RUNNER_CLASS_FLOOR) * room) / over);
  return scaled;
};

/** The runner's rows for a pool of `size`. */
export const runnerThreadBudgets = (size: number): TRunnerThreadBudgets => scaleThreadRows(size, RUNNER_THREAD_BUDGETS);

/** What a finds row of threads allows: the scans in flight, and the environ reads each scan runs at once. */
export interface IFindLimits {
  finds: number;
  environAtOnce: number;
}

/**
 * The scans and the environ reads at once for a finds row of `row` threads (#223 r1 (1)): together they hold at most
 * `row` threads, at every row from the floor up, and a row of one still runs one scan, one environ read at a time.
 */
export const findLimitsOf = (row: number): IFindLimits => ({
  finds: Math.max(1, Math.floor(row / AGENT_PROC_FIND_ENVIRON_AT_ONCE)),
  environAtOnce: Math.max(1, Math.min(AGENT_PROC_FIND_ENVIRON_AT_ONCE, row)),
});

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
