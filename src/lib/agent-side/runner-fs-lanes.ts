import {
  AGENT_FS_BUSY,
  AGENT_FS_NOT_ANSWERING,
  type IAgentFiles,
  type IAgentSide,
  type IAgentWatch,
  type IAgentWatchHandlers,
  type IAgentWatchRequest,
} from '@/lib/agent-side/types';
import { RUNNER_MOUNT_LANE_MAX, type TRunnerThreadBudgets } from '@/lib/agent-side/thread-budgets';
import { MountTable } from '@/lib/mount-table';

// The runner's mount lanes (later_runner_hung_fs). A file call or a tail on a mount that hangs (an sshfs mount whose far
// end stopped) holds its threadpool thread in the kernel until the mount answers: the server's deadline gives up on the
// call, the thread stays, and a redial meets it still held (#204 r2). Unbounded, four such calls stopped every file call
// of the runner, whoever asked. So every call that runs on the pool goes through a lane, and the state is the process's,
// shared by every session:
// - A lane is a mount (mount-table.ts, the path as named) and a class (files or tails). A lane runs at most
//   RUNNER_MOUNT_LANE_MAX calls at one time, and a class at most its row in thread-budgets.ts, in all mounts.
// - A call that waits for a slot past the queue bound is refused (AGENT_FS_BUSY); it never ran.
// - A call in flight past the stuck bound marks its mount not answering: every new call there, of either class, is
//   refused at once (AGENT_FS_NOT_ANSWERING) until each stuck call has ended. The stuck call is the probe: when the mount
//   answers it ends, and the mount is served again. A mount that is slow but answers heals the same way.
// Known limit: the lane is the path as named. A link from one mount into a hung one holds the first mount's lane (at
// most RUNNER_MOUNT_LANE_MAX threads), and then that lane refuses until the stuck call ends; it never takes the pool.

/** A call in flight past this marks its mount not answering. It is under the server's file deadline (FILE_ANSWER_MS). */
export const RUNNER_LANE_STUCK_MS = 5_000;
/** A call that waits for a slot past this is refused and never runs. */
export const RUNNER_LANE_QUEUE_MS = 5_000;
/** The mount table is read again when older than this: a mount can come up or go while the runner runs. */
export const RUNNER_MOUNTS_TTL_MS = 60_000;

/** The classes that go through the lanes: their rows are in thread-budgets.ts. */
export type TLaneClass = 'files' | 'tails';

const codedError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const isoSeconds = (at: number): string => new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');

interface ICall {
  readonly cls: TLaneClass;
}

interface ILane {
  readonly mount: string;
  readonly inFlight: Record<TLaneClass, number>;
  /** The calls in flight past the stuck bound. While any is here, the mount takes no new call. */
  readonly stuck: Set<ICall>;
  /** When the mount stopped answering, or null while it answers. */
  since: number | null;
}

interface IWaiter {
  readonly lane: ILane;
  readonly cls: TLaneClass;
  readonly start: () => void;
  readonly refuse: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

export type TLanesLog = (event: string, fields: Record<string, unknown>) => void;

export interface IFsLanesOptions {
  /** The rows of the classes (runnerThreadBudgets): each class's most calls in flight, in all mounts. */
  budgets: Pick<TRunnerThreadBudgets, TLaneClass>;
  table?: MountTable;
  log?: TLanesLog;
  now?: () => number;
  stuckMs?: number;
  queueMs?: number;
  /** The most calls of a class in flight on one mount; default RUNNER_MOUNT_LANE_MAX (a test of another bound lifts it). */
  laneMax?: number;
  /** The process the log lines name: `runner` (the default) or `server` (the local side in single-user mode). */
  process?: 'runner' | 'server';
}

export class FsLanes {
  private readonly lanes = new Map<string, ILane>();
  private readonly total: Record<TLaneClass, number> = { files: 0, tails: 0 };
  private readonly waiters: IWaiter[] = [];
  private readonly table: MountTable;
  private readonly log: TLanesLog;
  private readonly now: () => number;
  private readonly stuckMs: number;
  private readonly queueMs: number;
  private readonly classMax: Record<TLaneClass, number>;
  private readonly laneMax: Record<TLaneClass, number>;
  private readonly processName: 'runner' | 'server';

  constructor(options: IFsLanesOptions) {
    this.log = options.log ?? (() => {});
    this.processName = options.process ?? 'runner';
    this.now = options.now ?? Date.now;
    this.stuckMs = options.stuckMs ?? RUNNER_LANE_STUCK_MS;
    this.queueMs = options.queueMs ?? RUNNER_LANE_QUEUE_MS;
    this.table = options.table ?? new MountTable({
      ttlMs: RUNNER_MOUNTS_TTL_MS,
      // With no table every path is one lane, `/`: the bounds hold, and a hung mount stops the whole lane, not the pool.
      onError: (code) => this.log(`${this.processName}-mount-table-unreadable`, { code, note: 'every path is one lane until it is read' }),
    });
    this.classMax = { files: options.budgets.files, tails: options.budgets.tails };
    const laneMax = options.laneMax ?? RUNNER_MOUNT_LANE_MAX;
    this.laneMax = { files: Math.min(laneMax, options.budgets.files), tails: Math.min(laneMax, options.budgets.tails) };
  }

  /**
   * Runs `call` in the lane of `target`'s mount and `cls`, or refuses it (AGENT_FS_NOT_ANSWERING, AGENT_FS_BUSY). The
   * call gets that mount's type from the same table, or null when the table cannot be read or names no mount.
   */
  run<T>(cls: TLaneClass, target: string, call: (fsType: string | null) => Promise<T>): Promise<T> {
    const mount = this.table.mountAt(target);
    const fsType = this.table.error === null ? (mount?.type ?? null) : null;
    const lane = this.laneOf(mount?.point ?? '/');
    if (lane.stuck.size > 0) return Promise.reject(this.notAnswering(lane));
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.issue(lane, cls, () => call(fsType)).then(resolve, reject);
      };
      if (this.fits(lane, cls)) {
        start();
        return;
      }
      const waiter: IWaiter = {
        lane,
        cls,
        start,
        refuse: reject,
        timer: setTimeout(() => {
          this.dropWaiter(waiter);
          reject(codedError(AGENT_FS_BUSY, `${lane.mount}: no ${cls} slot came free in ${this.queueMs} ms`));
        }, this.queueMs),
      };
      this.waiters.push(waiter);
    });
  }

  /** Each class's most calls in flight, in all mounts: its row. */
  get rows(): Readonly<Record<TLaneClass, number>> {
    return { ...this.classMax };
  }

  /** The calls in flight now, per class (tests and the log). */
  inFlight(cls: TLaneClass): number {
    return this.total[cls];
  }

  /** The mounts that do not answer now, with when they stopped. */
  notAnsweringMounts(): Array<{ mount: string; since: number }> {
    return [...this.lanes.values()].filter((lane) => lane.since !== null).map((lane) => ({ mount: lane.mount, since: lane.since as number }));
  }

  private laneOf(mount: string): ILane {
    let lane = this.lanes.get(mount);
    if (!lane) this.lanes.set(mount, (lane = { mount, inFlight: { files: 0, tails: 0 }, stuck: new Set(), since: null }));
    return lane;
  }

  private fits(lane: ILane, cls: TLaneClass): boolean {
    return lane.inFlight[cls] < this.laneMax[cls] && this.total[cls] < this.classMax[cls];
  }

  private notAnswering(lane: ILane): Error {
    return codedError(AGENT_FS_NOT_ANSWERING, `${lane.mount} not answering since ${isoSeconds(lane.since ?? this.now())}`);
  }

  private issue<T>(lane: ILane, cls: TLaneClass, call: () => Promise<T>): Promise<T> {
    lane.inFlight[cls] += 1;
    this.total[cls] += 1;
    const entry: ICall = { cls };
    const timer = setTimeout(() => this.markStuck(lane, entry), this.stuckMs);
    let running: Promise<T>;
    try {
      running = call();
    } catch (error) {
      running = Promise.reject(error);
    }
    return running.finally(() => {
      clearTimeout(timer);
      lane.inFlight[cls] -= 1;
      this.total[cls] -= 1;
      if (lane.stuck.delete(entry) && lane.stuck.size === 0) {
        this.log(`${this.processName}-mount-answering`, { mount: lane.mount, afterMs: this.now() - (lane.since ?? this.now()) });
        lane.since = null;
      }
      this.drain();
    });
  }

  private markStuck(lane: ILane, entry: ICall): void {
    lane.stuck.add(entry);
    if (lane.since !== null) return;
    lane.since = this.now();
    this.log(`${this.processName}-mount-not-answering`, { mount: lane.mount, since: isoSeconds(lane.since), stuckMs: this.stuckMs });
    // A mount that came up after the last read is keyed to its parent until the table is read again: read it at the next
    // call, so a call there gets its own lane (#219 r1 (5)). The bound: only a lane's first stuck call gets here (`since`
    // is null), and the lane trips again only after it heals and a new call runs past the stuck bound. So it is one
    // read of the kernel's table per trip, at most one per lane per stuckMs (5 s), and the table is /proc, which never
    // hangs.
    this.table.invalidate();
    // The calls that wait for this mount would only wait out their queue bound: they are refused now.
    this.drain();
  }

  private dropWaiter(waiter: IWaiter): void {
    const at = this.waiters.indexOf(waiter);
    if (at >= 0) this.waiters.splice(at, 1);
  }

  /** Each waiter in order: refused when its mount does not answer, started when its lane and class have room. */
  private drain(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.lane.stuck.size > 0) {
        this.dropWaiter(waiter);
        clearTimeout(waiter.timer);
        waiter.refuse(this.notAnswering(waiter.lane));
      } else if (this.fits(waiter.lane, waiter.cls)) {
        this.dropWaiter(waiter);
        clearTimeout(waiter.timer);
        waiter.start();
      }
    }
  }
}

/**
 * `files` with every call in its lane: the path a call names keys its mount (a rename and a link by the path they
 * write); a tail is in the tails class, every other call in the files class. Each key of IAgentFiles is named here, so a
 * new call fails tsc until it has its lane (runner-fs-lanes.test.ts also compares the keys at run time).
 */
export const lanedFiles = (files: IAgentFiles, lanes: FsLanes): IAgentFiles => {
  const laned: { [K in keyof IAgentFiles]-?: IAgentFiles[K] } = {
    read: (file, options) => lanes.run('files', file, () => files.read(file, options)),
    write: (file, data, options) => lanes.run('files', file, () => files.write(file, data, options)),
    stat: (file, options) => lanes.run('files', file, () => files.stat(file, options)),
    list: (dir) => lanes.run('files', dir, (fsType) => files.list(dir, { fsType })),
    realpath: (file) => lanes.run('files', file, () => files.realpath(file)),
    readlink: (file) => lanes.run('files', file, () => files.readlink(file)),
    rm: (target, options) => lanes.run('files', target, () => files.rm(target, options)),
    mkdir: (dir, options) => lanes.run('files', dir, () => files.mkdir(dir, options)),
    symlink: (target, link) => lanes.run('files', link, () => files.symlink(target, link)),
    rename: (from, to) => lanes.run('files', to, () => files.rename(from, to)),
    chmod: (target, mode) => lanes.run('files', target, () => files.chmod(target, mode)),
    createConfined: (file, data, rule) => lanes.run('files', file, () => files.createConfined(file, data, rule)),
    tail: (file, request) => lanes.run('tails', file, () => files.tail(file, request)),
  };
  return laned;
};

/** Whether an error is a lane's refusal: the call never ran. */
export const isLaneRefusal = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === AGENT_FS_NOT_ANSWERING || code === AGENT_FS_BUSY;
};

/**
 * A watch armed after a stat of its path in its lane. `fs.watch` arms with `inotify_add_watch`, which runs on the main
 * thread, not the pool: on a mount that hangs it stops the whole runner, every terminal with it. So a watch on a mount
 * that does not answer, or whose stat does not answer within the lane's bounds, is refused and never armed.
 *
 * The race that stays (lead ruling (a)): a mount that hangs after the stat answers and before `inotify_add_watch` runs
 * still stops the main thread. A watch worker thread closes it: its own ticket, later_runner_watch_worker.
 */
export const lanedWatch = (side: IAgentSide, lanes: FsLanes) =>
  (request: IAgentWatchRequest, handlers: IAgentWatchHandlers): IAgentWatch => {
    let inner: IAgentWatch | null = null;
    let closed = false;
    const ready = lanes.run('files', request.path, () => side.files.stat(request.path)).then(
      () => undefined,
      (error: unknown) => {
        // A refusal: the mount does not answer. Any other answer (ENOENT, EACCES) came from the mount, so it answers,
        // and the watch's own arm names that failure.
        if (isLaneRefusal(error)) throw error;
      },
    ).then(() => {
      if (closed) return undefined;
      inner = side.watch(request, handlers);
      return inner.ready;
    });
    return {
      ready,
      close: () => {
        closed = true;
        inner?.close();
      },
    };
  };

/** `side` with its files and its watch in the lanes. Its exec, processes, terminals and signals do not use the pool. */
export const lanedSide = (side: IAgentSide, lanes: FsLanes): IAgentSide =>
  Object.create(side, {
    files: { value: lanedFiles(side.files, lanes), enumerable: true },
    watch: { value: lanedWatch(side, lanes), enumerable: true },
  }) as IAgentSide;
