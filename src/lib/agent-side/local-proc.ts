import fs from 'fs/promises';
import {
  AGENT_PROC_ARGV_BYTES,
  AGENT_PROC_ENV_VALUE_BYTES,
  AGENT_PROC_FIND_ENVIRON_AT_ONCE,
  AGENT_PROC_ENV_VALUES,
  AGENT_PROC_ENVIRON_BYTES,
  AGENT_PROC_FIND_MAX,
  AGENT_PROC_MAX_CHILDREN,
  assertAgentProc,
  assertAgentProcFind,
  boundedProc,
  unreadableProc,
} from '@/lib/agent-side/proc';
import type {
  IAgentProc,
  IAgentProcFindOptions,
  IAgentProcFindRequest,
  IAgentProcFindResult,
  IAgentProcMatch,
  IAgentProcRequest,
  TAgentProcEnvName,
  TAgentProcField,
} from '@/lib/agent-side/types';

// The local side's process reads (S5b2-2b): the only module of the server that reads /proc/<pid> of a process that is
// not its own (tests/unit/lib/agent-proc-sites.test.ts). In service-user mode the runner runs this code as the agents'
// user. A request gets exactly the fields it names; the environ is filtered here, and its raw bytes never leave.

/** The file calls the reads use: the real ones, or a fake /proc in tests. */
export interface ILocalProcIo {
  platform: NodeJS.Platform;
  /** The side's own effective uid: `procFind` returns only processes it owns. */
  euid: () => number;
  /** The side's own pid: `procFind` never returns it. */
  selfPid: number;
  readFile: (file: string) => Promise<Buffer>;
  /** At most `max` bytes from the start of `file`, and whether the file holds more. */
  readHead: (file: string, max: number) => Promise<{ data: Buffer; more: boolean }>;
  readlink: (file: string) => Promise<string>;
  readdir: (dir: string) => Promise<string[]>;
  /** The owner uid of `file`. */
  ownerUid: (file: string) => Promise<number>;
}

/** The reads `readHeadFrom` makes on an open file: a FileHandle, or a fake in tests. */
export interface IHeadReader {
  read: (buffer: Buffer, offset: number, length: number, position: null) => Promise<{ bytesRead: number }>;
}

/** One read asks for at most this many bytes: a 4 MiB environ cap never allocates 4 MiB up front. */
export const HEAD_CHUNK_BYTES = 64 * 1024;

/**
 * At most `max` bytes from the reader's position, and whether it holds more: chunks of HEAD_CHUNK_BYTES until max + 1
 * bytes or the end, so the memory a read takes follows the file's size, not the cap.
 */
export const readHeadFrom = async (reader: IHeadReader, max: number): Promise<{ data: Buffer; more: boolean }> => {
  const chunks: Buffer[] = [];
  let filled = 0;
  while (filled <= max) {
    const want = Math.min(HEAD_CHUNK_BYTES, max + 1 - filled);
    const chunk = Buffer.alloc(want);
    const { bytesRead } = await reader.read(chunk, 0, want, null);
    if (bytesRead === 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    filled += bytesRead;
  }
  const data = Buffer.concat(chunks, filled);
  return { data: data.subarray(0, Math.min(filled, max)), more: filled > max };
};

const readHead = async (file: string, max: number): Promise<{ data: Buffer; more: boolean }> => {
  const handle = await fs.open(file, 'r');
  try {
    return await readHeadFrom(handle, max);
  } finally {
    await handle.close();
  }
};

export const NODE_PROC_IO: ILocalProcIo = {
  platform: process.platform,
  euid: () => process.geteuid?.() ?? -1,
  selfPid: process.pid,
  readFile: (file) => fs.readFile(file),
  readHead,
  readlink: (file) => fs.readlink(file),
  readdir: (dir) => fs.readdir(dir),
  ownerUid: async (file) => (await fs.stat(file)).uid,
};

const enosys = (): NodeJS.ErrnoException =>
  Object.assign(new Error('ENOSYS: agent-side proc reads need Linux'), { code: 'ENOSYS' });

const e2big = (): NodeJS.ErrnoException =>
  Object.assign(new Error(`E2BIG: agent-side procFind found more than ${AGENT_PROC_FIND_MAX} processes`), { code: 'E2BIG' });

/** The error of a pid that names no process. */
const isGoneError = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ESRCH';
};

interface IStat {
  state: string;
  ppid: number;
  pgid: number;
  startTime: string;
}

/** The fields of /proc/<pid>/stat after the comm in parentheses (which may itself hold spaces and parentheses). */
export const parseProcStat = (raw: string): IStat | null => {
  const close = raw.lastIndexOf(')');
  if (close === -1) return null;
  const fields = raw.slice(close + 2).split(' ');
  const [state, ppid, pgid] = [fields[0], Number(fields[1]), Number(fields[2])];
  const startTime = fields[19];
  if (!state || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid) || !startTime || !/^\d+$/.test(startTime)) return null;
  return { state, ppid, pgid, startTime };
};

const NUL = 0;
const EQUALS = 0x3d;

/** The NUL-separated entries of an environ or a cmdline, as views of `raw` (no copy, no decode). */
const entriesOf = (raw: Buffer): Buffer[] => {
  const entries: Buffer[] = [];
  let start = 0;
  for (let at = raw.indexOf(NUL); at !== -1; at = raw.indexOf(NUL, start)) {
    entries.push(raw.subarray(start, at));
    start = at + 1;
  }
  if (start < raw.length) entries.push(raw.subarray(start));
  return entries;
};

/**
 * The values of `names` in `raw`, an environ: an entry counts only when the bytes before its FIRST `=` equal a name
 * exactly. Values in environ order, at most AGENT_PROC_ENV_VALUES per name; a value over AGENT_PROC_ENV_VALUE_BYTES is
 * dropped. No other entry is decoded.
 */
export const filterEnviron = (raw: Buffer, names: readonly TAgentProcEnvName[]): Partial<Record<TAgentProcEnvName, string[]>> => {
  const wanted = names.map((name) => ({ name, bytes: Buffer.from(name, 'latin1') }));
  const result: Partial<Record<TAgentProcEnvName, string[]>> = {};
  for (const { name } of wanted) result[name] = [];
  for (const entry of entriesOf(raw)) {
    const equals = entry.indexOf(EQUALS);
    if (equals === -1) continue;
    const key = entry.subarray(0, equals);
    const match = wanted.find(({ bytes }) => bytes.equals(key));
    if (!match) continue;
    const values = result[match.name]!;
    const value = entry.subarray(equals + 1);
    if (values.length < AGENT_PROC_ENV_VALUES && value.length <= AGENT_PROC_ENV_VALUE_BYTES) values.push(value.toString('utf-8'));
  }
  return result;
};

/** Whether `raw`, an environ, holds the entry `<name>=<value>` byte for byte. */
export const environHasEntry = (raw: Buffer, name: string, value: string): boolean => {
  const wanted = Buffer.from(`${name}=${value}`, 'utf-8');
  return entriesOf(raw).some((entry) => entry.equals(wanted));
};

/** `procFind` reads in parallel batches: a busy host has thousands of processes. */
const FIND_BATCH = 64;

/**
 * Runs at most `max` of the calls given to it at one time, the rest in the order they came. A call that ends hands its
 * slot to the first one that waits, so a call that comes in between never takes it too.
 */
export const limiter = (max: number) => {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(call: () => Promise<T>): Promise<T> => {
    if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await call();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
};

/**
 * What a marker scan learned of one pid it listed (#223 r1 (2), the lead's ruling (F)): another user's process; one of
 * the side's own that it read, with this marker or without it; or one of the side's own that it could not read to the
 * end, with the parent and the start time its first stat gave (null when that stat could not be read).
 */
type TFindSeen =
  | { kind: 'other' }
  | { kind: 'marked' }
  | { kind: 'clean'; start: string }
  | { kind: 'unread'; ppid: number | null; start: string | null };

const OTHER: TFindSeen = { kind: 'other' };
const MARKED: TFindSeen = { kind: 'marked' };

/** The most parents the walk reads; past it the process counts. */
export const FIND_WALK_MAX = 64;

/**
 * The cgroup v2 unified path (`0::<path>`) of a /proc/<pid>/cgroup file, or null when absent (cgroup v1, unreadable,
 * or malformed). Only unified v2 paths are compared; anything else fails closed.
 */
export const parseCgroupV2 = (raw: string): string | null => {
  for (const line of raw.split('\n')) {
    if (line.startsWith('0::/')) return line.slice(3).trimEnd();
  }
  return null;
};

const inCgroupSubtree = (cgroup: string, root: string): boolean =>
  cgroup === root || cgroup.startsWith(`${root}/`);

/**
 * Whether `cgroup` is provably outside the agent side's own service/session hierarchy, so a root-parented (`ppid <= 1`)
 * process there cannot be an orphaned child of a tab owned by this side:
 * - a system/machine unit (`/system.slice/<unit>` or `/machine.slice/<unit>`, e.g. `smbd.service`, `ssh.service`,
 *   `containerd.service`, `docker-*.scope`) is foreign unless the agent side itself runs in that same unit;
 * - when the walk crossed another user's process (e.g. a root `sshd-session` orphaned by an `sshd` reload), another
 *   user's slice (`/user.slice/user-<otherUid>.slice/...`) or a login session scope
 *   (`/user.slice/user-<uid>.slice/session-<id>.scope`) distinct from the side's own user manager / session scope is
 *   also foreign.
 * Everything else (including `/`, bare slices, same user manager, or same session scope) fails closed (`false`).
 */
export const isForeignCgroup = (cgroup: string, selfCgroup: string, euid: number, viaOtherUser: boolean): boolean => {
  const sysUnit = /^(\/(?:system|machine)\.slice\/[^/]+)(?:\/|$)/.exec(cgroup)?.[1];
  if (sysUnit) return !inCgroupSubtree(selfCgroup, sysUnit);
  if (!viaOtherUser) return false;
  const userSlice = /^(\/user\.slice\/user-(\d+)\.slice)(?:\/|$)/.exec(cgroup);
  if (userSlice && Number(userSlice[2]) !== euid) return !inCgroupSubtree(selfCgroup, userSlice[1]);
  const sessionScope = /^(\/user\.slice\/user-\d+\.slice\/session-[^/]+\.scope)(?:\/|$)/.exec(cgroup)?.[1];
  if (sessionScope) {
    const selfUserMgr = `/user.slice/user-${euid}.slice/user@${euid}.service`;
    const selfSessionScope = /^(\/user\.slice\/user-\d+\.slice\/session-[^/]+\.scope)(?:\/|$)/.exec(selfCgroup)?.[1];
    if (inCgroupSubtree(selfCgroup, selfUserMgr) || (selfSessionScope !== undefined && selfSessionScope !== sessionScope)) {
      return true;
    }
  }
  return false;
};

interface IOtherAncestor {
  ppid: number;
  startTime: string;
  cgroup: string | null;
}

interface IMarkerWalkLookup {
  euid: number;
  selfCgroup: () => Promise<string | null>;
  otherAncestor: (pid: number) => Promise<IOtherAncestor | null>;
  unreadCgroup: (pid: number, expectStart: string) => Promise<string | null>;
}

/**
 * Whether an unread process could hold the scan's marker (the lead's ruling (F) on #223 r1 (2)):
 * - one that started before `startedAfter` (the pane shell's start) did not inherit the tab's marker: it does not count;
 * - else the walk up its parents: a parent with the marker, a parent the scan did not list (gone, new, the side itself,
 *   which sets markers by explicit environment), or a chain reaching pid 1 inside a non-foreign cgroup count; the first
 *   readable parent without the marker did not pass it on, so the process does not count.
 * - when the walk hits a process of another user (e.g. root `sshd-session`, `smbd`, `containerd-shim`, or `sudo`), its
 *   stat is read lazily to continue walking up its parents (checking start-time monotonicity to reject recycled pids);
 *   only when the chain terminates at pid 1 in a provably foreign systemd unit/session cgroup does it not count.
 * It fails closed: an unknown start, unreadable stat, missing/v1 cgroup, cycle, or walk past FIND_WALK_MAX counts.
 */
export const couldHoldMarker = async (
  pid: number,
  entry: Extract<TFindSeen, { kind: 'unread' }>,
  seen: ReadonlyMap<number, TFindSeen>,
  startedAfter: string | undefined,
  lookup: IMarkerWalkLookup,
): Promise<boolean> => {
  if (startedAfter !== undefined && entry.start !== null && BigInt(entry.start) < BigInt(startedAfter)) return false;
  const visited = new Set([pid]);
  let currentPid = pid;
  let currentStart = entry.start;
  let parent = entry.ppid;
  let viaOtherUser = false;

  const isForeignAtRoot = async (rootCgroup: string | null): Promise<boolean> => {
    if (rootCgroup === null) return false;
    const selfCgroup = await lookup.selfCgroup();
    return selfCgroup !== null && isForeignCgroup(rootCgroup, selfCgroup, lookup.euid, viaOtherUser);
  };

  for (let depth = 0; depth < FIND_WALK_MAX; depth += 1) {
    if (parent === null) return true;
    if (parent <= 1) {
      if (currentStart === null) return true;
      const cgroup = await lookup.unreadCgroup(currentPid, currentStart);
      return !(await isForeignAtRoot(cgroup));
    }
    if (visited.has(parent)) return true;
    visited.add(parent);
    const above = seen.get(parent);
    if (above === undefined || above.kind === 'marked') return true;
    if (above.kind === 'clean') {
      if (viaOtherUser && (currentStart === null || BigInt(above.start) > BigInt(currentStart))) return true;
      return false;
    }
    if (above.kind === 'other') {
      if (currentStart === null) return true;
      const other = await lookup.otherAncestor(parent);
      if (other === null || BigInt(other.startTime) > BigInt(currentStart)) return true;
      viaOtherUser = true;
      currentPid = parent;
      currentStart = other.startTime;
      if (other.ppid <= 1) return !(await isForeignAtRoot(other.cgroup));
      parent = other.ppid;
      continue;
    }
    currentPid = parent;
    currentStart = above.start;
    parent = above.ppid;
  }
  return true;
};

/** How many passes over a process's threads a children read makes when threads exit during it. */
const CHILDREN_PASSES = 3;

/** The local reads, on `io`. */
export const localProcOn = (io: ILocalProcIo) => {
  const statOf = async (base: string): Promise<IStat | 'gone' | null> => {
    try {
      return parseProcStat((await io.readFile(`${base}/stat`)).toString('utf-8'));
    } catch (error) {
      return isGoneError(error) ? 'gone' : null;
    }
  };

  const orNull = async <T>(read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch {
      return null;
    }
  };

  /**
   * One pass over the threads: each thread's children file, unioned (a child belongs to the thread that forked it).
   * `retry` when a thread's file could not be read and the thread is no longer listed: it exited, and the kernel moved
   * its children to a live thread that may already be read (later_children_partial_read). `retry` too when a thread read
   * in the pass is no longer listed at its end: a thread that exits as it is read opens and reads empty (#220 r1 (1)).
   * Null when a thread still listed could not be read, when there is no listing, or past the cap: never a list with a
   * thread left out. Limit: a group leader that exits while its other threads run stays listed (a zombie); its children
   * move to a sibling with no thread leaving the listing, so a sibling read before that is short, and no check sees it.
   */
  const childrenPass = async (base: string): Promise<number[] | 'retry' | null> => {
    const tasks = await orNull(() => io.readdir(`${base}/task`));
    if (!tasks) return null;
    const found = new Set<number>();
    for (const tid of tasks) {
      if (!/^\d+$/.test(tid)) continue;
      const raw = await orNull(() => io.readFile(`${base}/task/${tid}/children`));
      if (!raw) {
        const now = await orNull(() => io.readdir(`${base}/task`));
        return now && !now.includes(tid) ? 'retry' : null;
      }
      for (const part of raw.toString('utf-8').trim().split(/\s+/)) {
        const child = Number(part);
        if (part && Number.isSafeInteger(child)) found.add(child);
      }
      if (found.size > AGENT_PROC_MAX_CHILDREN) return null;
    }
    const after = await orNull(() => io.readdir(`${base}/task`));
    if (!after) return null;
    if (tasks.some((tid) => /^\d+$/.test(tid) && !after.includes(tid))) return 'retry';
    return [...found].sort((a, b) => a - b);
  };

  /**
   * The process's children: the union of one pass in which every thread was read. A thread that exits during a pass
   * starts the pass again, at most CHILDREN_PASSES times. A list is a snapshot: a child forked after its thread was
   * read is not in it, as with any single read. Null is unknown (a kernel with no children file, a thread that cannot be
   * read, the process gone, threads that keep exiting): the caller falls back (readChildPids: pgrep).
   */
  const childrenOf = async (base: string): Promise<number[] | null> => {
    for (let pass = 0; pass < CHILDREN_PASSES; pass++) {
      const read = await childrenPass(base);
      if (read !== 'retry') return read;
    }
    return null;
  };

  const argvOf = async (base: string): Promise<string[] | null> => {
    const head = await orNull(() => io.readHead(`${base}/cmdline`, AGENT_PROC_ARGV_BYTES));
    if (!head) return null;
    return entriesOf(head.data).filter((part) => part.length > 0).map((part) => part.toString('utf-8'));
  };

  const envOf = async (base: string, names: readonly TAgentProcEnvName[]): Promise<IAgentProc['env']> => {
    const head = await orNull(() => io.readHead(`${base}/environ`, AGENT_PROC_ENVIRON_BYTES));
    if (!head || head.more) return null;
    return filterEnviron(head.data, names);
  };

  const gone = (request: IAgentProcRequest): IAgentProc => ({ ...unreadableProc(request), gone: true });

  const proc = async (request: IAgentProcRequest): Promise<IAgentProc> => {
    assertAgentProc(request);
    if (io.platform !== 'linux') throw enosys();
    const base = `/proc/${String(request.pid)}`;
    const first = await statOf(base);
    if (first === 'gone') return gone(request);
    // Without a start time no other field can be tied to the pid.
    if (first === null) return unreadableProc(request);
    if (request.expectStart !== undefined && first.startTime !== request.expectStart) return gone(request);
    const record: IAgentProc = { pid: request.pid, gone: false };
    const set = (field: TAgentProcField, value: unknown) => { (record as unknown as Record<string, unknown>)[field] = value; };
    let readsMore = false;
    for (const field of request.fields) {
      if (field === 'state' || field === 'ppid' || field === 'pgid' || field === 'startTime') {
        set(field, first[field]);
        continue;
      }
      readsMore = true;
      if (field === 'comm') set(field, (await orNull(() => io.readFile(`${base}/comm`)))?.toString('utf-8').replace(/\n$/, '') ?? null);
      else if (field === 'argv') set(field, await argvOf(base));
      else if (field === 'cwd') set(field, await orNull(() => io.readlink(`${base}/cwd`)));
      else if (field === 'children') set(field, await childrenOf(base));
      else set(field, await envOf(base, request.env ?? []));
    }
    if (!readsMore) return record;
    // The same process from the first read to the last: a pid reused during the reads reads as gone.
    const last = await statOf(base);
    if (last === 'gone' || (last !== null && last.startTime !== first.startTime)) return gone(request);
    // A record past AGENT_PROC_ANSWER_BYTES reads as unreadable, here and through the runner (later_runner_proc).
    return last === null ? unreadableProc(request) : boundedProc(request, record);
  };

  const procFind = async (request: IAgentProcFindRequest, options: IAgentProcFindOptions = {}): Promise<IAgentProcFindResult> => {
    assertAgentProcFind(request);
    if (io.platform !== 'linux') throw enosys();
    const euid = io.euid();
    const pids = (await io.readdir('/proc'))
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 1 && pid !== io.selfPid)
      .sort((a, b) => a - b);
    const marker = request.env;
    // At most this many environ reads at once (#223 r1 (1)): each takes the target's memory lock, so a process in D
    // state holds its thread. The runner passes the bound its finds row allows; the stat reads run in batches.
    const environ = limiter(Math.max(1, options.environAtOnce ?? AGENT_PROC_FIND_ENVIRON_AT_ONCE));
    // What the scan learned of each pid it listed: what the walk up an unread process's parents reads (#223 r1 (2)).
    const seen = new Map<number, TFindSeen>();
    /** Processes of this euid that hold the marker and could not be read to the end: they count with no walk. */
    let unreadMarked = 0;
    const matchOf = async (pid: number): Promise<IAgentProcMatch | null> => {
      const base = `/proc/${String(pid)}`;
      // The owner filter stays explicit: never left to EACCES, which a root side or a ptrace capability would pass.
      // It runs first, so another user's process (most of a busy host) costs one stat of its directory and no stat
      // read (#155 review r2 (3)).
      const owner = await orNull(() => io.ownerUid(base));
      if (owner === null) return null;
      if (owner !== euid) {
        seen.set(pid, OTHER);
        return null;
      }
      const first = await statOf(base);
      if (first === 'gone') return null;
      if (first === null) {
        seen.set(pid, { kind: 'unread', ppid: null, start: null });
        return null;
      }
      // Again between the two stat reads: a pid reused between the first owner check and the first stat read is
      // another process, and its owner is tied to the start time only here.
      if ((await orNull(() => io.ownerUid(base))) !== euid) {
        seen.set(pid, OTHER);
        return null;
      }
      const unread: TFindSeen = { kind: 'unread', ppid: first.ppid, start: first.startTime };
      if (marker) {
        let head: { data: Buffer; more: boolean };
        try {
          head = await environ(() => io.readHead(`${base}/environ`, AGENT_PROC_ENVIRON_BYTES));
        } catch (error) {
          // A process that exited is no match; one that would not be read (not dumpable, say) may be one.
          if (!isGoneError(error)) seen.set(pid, unread);
          return null;
        }
        if (head.more) {
          seen.set(pid, unread);
          return null;
        }
        if (!environHasEntry(head.data, marker.name, marker.value)) {
          seen.set(pid, { kind: 'clean', start: first.startTime });
          return null;
        }
        seen.set(pid, MARKED);
      }
      const last = await statOf(base);
      if (last === 'gone' || (last !== null && last.startTime !== first.startTime)) return null;
      if (last === null) {
        // It holds the marker (or, with no marker, it is one of the side's own) and is not read to the end.
        if (marker) unreadMarked += 1;
        else seen.set(pid, unread);
        return null;
      }
      return { pid, startTime: first.startTime };
    };
    const found: IAgentProcMatch[] = [];
    for (let i = 0; i < pids.length; i += FIND_BATCH) {
      for (const match of await Promise.all(pids.slice(i, i + FIND_BATCH).map(matchOf))) {
        if (!match) continue;
        if (found.length >= AGENT_PROC_FIND_MAX) throw e2big();
        found.push(match);
      }
    }
    const readCgroup = async (pid: number): Promise<string | null> => {
      const raw = await orNull(() => io.readFile(`/proc/${String(pid)}/cgroup`));
      return raw ? parseCgroupV2(raw.toString('utf-8')) : null;
    };
    let selfCgroupPromise: Promise<string | null> | undefined;
    const otherCache = new Map<number, Promise<IOtherAncestor | null>>();
    const unreadCgroupCache = new Map<number, Promise<string | null>>();
    const lookup: IMarkerWalkLookup = {
      euid,
      selfCgroup: () => {
        if (!selfCgroupPromise) selfCgroupPromise = readCgroup(io.selfPid);
        return selfCgroupPromise;
      },
      otherAncestor: (pid) => {
        let cached = otherCache.get(pid);
        if (!cached) {
          cached = (async () => {
            const base = `/proc/${String(pid)}`;
            const first = await statOf(base);
            if (first === 'gone' || first === null) return null;
            const owner = await orNull(() => io.ownerUid(base));
            if (owner === null || owner === euid) return null;
            const cgroup = first.ppid <= 1 ? await readCgroup(pid) : null;
            const last = await statOf(base);
            if (last === 'gone' || last === null || last.startTime !== first.startTime) return null;
            return { ppid: first.ppid, startTime: first.startTime, cgroup };
          })();
          otherCache.set(pid, cached);
        }
        return cached;
      },
      unreadCgroup: (pid, expectStart) => {
        let cached = unreadCgroupCache.get(pid);
        if (!cached) {
          cached = (async () => {
            const cgroup = await readCgroup(pid);
            if (cgroup === null) return null;
            const last = await statOf(`/proc/${String(pid)}`);
            if (last === 'gone' || last === null || last.startTime !== expectStart) return null;
            return cgroup;
          })();
          unreadCgroupCache.set(pid, cached);
        }
        return cached;
      },
    };
    let unread = unreadMarked;
    for (const [pid, entry] of seen) {
      if (entry.kind !== 'unread') continue;
      // A scan with no marker reads no environ: each of the side's own processes it could not read counts.
      if (!marker || await couldHoldMarker(pid, entry, seen, request.startedAfter, lookup)) unread += 1;
    }
    return { matches: found, unread };
  };

  return { proc, procFind };
};

export const LOCAL_PROC = localProcOn(NODE_PROC_IO);
