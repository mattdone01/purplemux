import { AGENT_PROC_FIND_ENVIRON_AT_ONCE } from '@/lib/agent-side/proc';
import { MAX_FINDS, MAX_PROCESS_TAILS, MAX_PROCS } from '@/lib/agent-side/protocol';

// The thread budgets of the two processes that run agent-side file calls: the runner's (service-user mode) and the
// server's (single-user mode, where the local side runs in the server). Each profile is one table of how many threadpool
// threads each class of call may hold at one time (later_runner_hung_fs and later_runner_proc, lead ruling D2;
// later_local_hung_fs, lead ruling (a)). Node's async fs runs on libuv's threadpool, and a call on
// a mount that hangs holds its thread in the kernel until the mount answers, whatever the server gave up on. So each
// class has its own row, and the pool is larger than their sum: a class that is full refuses its own calls and never
// takes another class's threads.
//
// The rule of the floor and the reserve (#219 r1 (7), kept for both profiles): each class keeps RUNNER_CLASS_FLOOR
// thread at every pool size, and RUNNER_POOL_HEADROOM threads stay that no class takes; a pool of at least
// runnerPoolFloor(table) keeps both. A smaller pool keeps the floors first: the runner's four classes (files, tails,
// procs, finds) hold the whole of libuv's default pool of 4 at their floors. thread-budgets.test.ts checks the rule at
// every pool under the need, on each profile.
//
// The pool's size comes from the environment the process starts with. Under tsx (how the units run runner.ts and
// server.ts) the pool is up before the entry's first import, so a value set in code is never read: each unit sets
// UV_THREADPOOL_SIZE, and so does every other start (tests/unit/agent-side/runner-starts.test.ts and
// tests/unit/server-starts.test.ts list them).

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

/** A profile's rows: each class's most threads in flight in the process. */
export type TThreadRows = Readonly<Record<string, number>>;

/** The pool the server gets from each of its starts (`Environment=UV_THREADPOOL_SIZE=64` in the live drop-in). */
export const SERVER_THREADPOOL_SIZE = 64;

/** The environment key that gives the server its pool: every start of the server passes it. */
export const SERVER_POOL_ENV: Readonly<Record<'UV_THREADPOOL_SIZE', string>> = Object.freeze({ UV_THREADPOOL_SIZE: String(SERVER_THREADPOOL_SIZE) });

/**
 * The server's rows in single-user mode. `files` and `tails` are the lanes' classes, as in the runner; `server` is the
 * server's own pool work (its stores, its logs, dns, crypto), which no lane takes. The sum and the headroom is 64.
 */
export const SERVER_THREAD_BUDGETS = {
  /** The local side's file calls (IAgentFiles but tail), in all mounts. */
  files: 32,
  /** The local side's tails (MAX_PROCESS_TAILS). */
  tails: MAX_PROCESS_TAILS,
  /** The server's own pool work: no lane takes it, so no hung mount can. */
  server: 14,
} as const;

export type TServerThreadBudgets = Record<keyof typeof SERVER_THREAD_BUDGETS, number>;

/**
 * The most calls of one class in flight on one mount (runner-fs-lanes.ts). It is a bound inside a row, not a row: a
 * mount that hangs holds at most this many threads of each class that goes through the lanes.
 */
export const RUNNER_MOUNT_LANE_MAX = 4;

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
export function scaleThreadRows(size: number): TRunnerThreadBudgets;
export function scaleThreadRows<T extends TThreadRows>(size: number, table: T): Record<keyof T, number>;
export function scaleThreadRows(size: number, table: TThreadRows = RUNNER_THREAD_BUDGETS): Record<string, number> {
  const need = runnerPoolNeed(table);
  if (size >= need) return { ...table };
  const rows = Object.entries(table);
  const floors = rows.length * RUNNER_CLASS_FLOOR;
  const room = Math.max(0, size - RUNNER_POOL_HEADROOM - floors);
  const over = need - RUNNER_POOL_HEADROOM - floors;
  const scaled: Record<string, number> = {};
  // Every row at its floor leaves nothing to split (and 0 / 0 is NaN): each row is its floor.
  for (const [name, row] of rows) scaled[name] = over === 0 ? RUNNER_CLASS_FLOOR : RUNNER_CLASS_FLOOR + Math.floor(((row - RUNNER_CLASS_FLOOR) * room) / over);
  return scaled;
}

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

/** What a process starts with: its pool, its rows, and whether the pool is under what the rows need. */
export interface IProcessThreads<T> {
  size: number;
  need: number;
  budgets: T;
  small: boolean;
}

export type IRunnerThreads = IProcessThreads<TRunnerThreadBudgets>;

export const runnerThreads = (env: TRunnerStartEnv): IRunnerThreads => {
  const size = startedPoolSize(env);
  const need = runnerPoolNeed();
  return { size, need, budgets: runnerThreadBudgets(size), small: size < need };
};

/**
 * What the server starts with in single-user mode: its pool and its rows. Under a pool of 64 the rows scale down. With
 * libuv's default pool of 4, the lanes get 1 file call and 1 tail, and 2 threads stay that no hung mount can take.
 */
export const serverThreads = (env: TRunnerStartEnv): IProcessThreads<TServerThreadBudgets> => {
  const size = startedPoolSize(env);
  const need = runnerPoolNeed(SERVER_THREAD_BUDGETS);
  return { size, need, budgets: scaleThreadRows(size, SERVER_THREAD_BUDGETS), small: size < need };
};
