import { readFileSync } from 'fs';
import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { AGENT_FILE_TOO_LARGE, AGENT_READ_MAX_BYTES, AGENT_TAIL_MAX_BYTES, heldOf, type IAgentStat } from '@/lib/agent-side/types';
import { createLogger } from '@/lib/logger';
import { confinementReason, isPathConfinementError } from '@/lib/confine';
import { agentFileSource, isAbsentPath } from '@/lib/path-validation';
import { failureCode, type ITranscriptSource } from '@/lib/transcript-source';

// The pulse's filesystem calls (ADR-0034 §9, story 12 architect CONCERN C1). The files are the agents' (their project
// folders), so the agent side reads them (S5b2-2d part 7c-1); only the host's mount table is the server's own read.
//
// In a single-user install the agent side is this process. Node's async fs runs on a libuv threadpool of 4 workers
// shared by the whole server (tab status, session parsing, static files). A read on an sshfs mount that hangs keeps its
// worker blocked in the kernel even after the caller's deadline abandons the promise, so unbounded pulse reads on the
// `_output` mount could pin every worker while host-b is unreachable. With an agent user the calls share the runner's
// connection with the terminals and the timelines, and one past its queue is refused; the runner reads on its own
// threads, and a read it runs on a hung mount holds one of them until it ends, whatever the server gave up on (#204 r1
// (1)). So every call goes through a process-wide limiter, a slot freed only when the call is over on the agent side:
// when it settles, or, for a runner call the server gave up on, when the runner answers it late or the connection ends
// (`held`). The bound holds per connection: a runner that dials again after a drop keeps its blocked threads (#204 r2). At most 2 in flight under the `fuse.sshfs` mounts, with a breaker per mount (after a timeout no new read is
// issued there until one probe `stat` of the mount returns; the probe needs a slot too), and at most 4 anywhere else.

export const PULSE_FS_MAX_IN_FLIGHT = 2;
/** The most calls in flight off the guarded mounts: what Node's threadpool ran at one time before the limit. */
export const PULSE_FS_LOCAL_MAX_IN_FLIGHT = 4;
/**
 * A call off the guarded mounts that is still queued after this is never issued. It equals a source's read deadline
 * (PULSE_READ_DEADLINE_MS), which does not cancel the read: this bound, not the deadline, keeps a slow side from
 * issuing the queued calls of past refreshes late.
 */
export const PULSE_FS_LOCAL_QUEUE_TIMEOUT_MS = 10_000;
/** An issued call slower than this, timed from when it left the queue, opens its mount's breaker. */
export const PULSE_FS_CALL_TIMEOUT_MS = 5_000;
/** A call still queued after this is never issued and fails "busy"; a wait in the queue never opens the breaker. */
export const PULSE_FS_QUEUE_TIMEOUT_MS = 5_000;
/**
 * The mount list is re-read when older than this (confirm r2, F1): the server may start before the sshfs mount
 * is up, or the mount unit may remount it. Reading `/proc/mounts` never touches the sshfs mount itself.
 */
export const PULSE_FS_MOUNTS_TTL_MS = 60_000;

/** The read could not be served now; never absence (`orAbsent` rethrows it). */
export class PulseFsUnavailableError extends Error {}

/** A mount the breaker holds open: the sources that read it are "not measured: <mount> not answering since <time>". */
export class MountNotAnsweringError extends PulseFsUnavailableError {
  readonly mount: string;
  readonly since: number;

  constructor(mount: string, since: number) {
    super(`${mount} not answering since ${new Date(since).toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
    this.name = 'MountNotAnsweringError';
    this.mount = mount;
    this.since = since;
  }
}

/** Both slots stayed busy for the whole queue timeout: the call was never issued, and the mount is not judged (F2). */
export class MountBusyError extends PulseFsUnavailableError {
  readonly mount: string;

  constructor(mount: string) {
    super(`${mount} busy: no read slot free in ${seconds(state.queueTimeoutMs)} s`);
    this.name = 'MountBusyError';
    this.mount = mount;
  }
}

/** Why no mount breaker guards a path: the mount table could not be read (#204 r1 (5)). Empty when it was read. */
const mountTableNote = (): string => (state.mountsError === null ? '' : `; no mount breaker: the mount table could not be read (${state.mountsError})`);

/** Every slot off the guarded mounts stayed busy for the whole queue timeout: the call was never issued. */
export class LocalBusyError extends PulseFsUnavailableError {
  constructor() {
    super(`project files busy: no read slot free in ${seconds(state.localQueueTimeoutMs)} s${mountTableNote()}`);
    this.name = 'LocalBusyError';
  }
}

/** An issued call off the guarded mounts gave no answer within the call timeout; its slot stays held until it ends. */
export class LocalNotAnsweringError extends PulseFsUnavailableError {
  constructor() {
    super(`project files not answering in ${seconds(state.callTimeoutMs)} s${mountTableNote()}`);
    this.name = 'LocalNotAnsweringError';
  }
}

/**
 * A path that is there, or may be, and could not be read: its reason is the failure's code, never absence. The source
 * that read it is not measured, and names it (S5d: unreadable is never absent; no partial figure, as S5b2-2c ruled).
 */
export class PulseReadError extends Error {
  readonly code: string;

  constructor(readonly target: string, cause: unknown) {
    // A refusal names its reason (a link out of the rule, a FIFO in place of a file), not the one code all refusals share.
    // Over the runner a refusal carries its reason only in its message (confinementReason).
    const code = isPathConfinementError(cause) ? `refused: ${confinementReason(cause) ?? 'outside its rule'}` : failureCode(cause);
    super(`${target} cannot be read (${code})`, { cause });
    this.name = 'PulseReadError';
    this.code = code;
  }
}

const seconds = (ms: number): number => Math.round(ms / 100) / 10;

interface IBreaker {
  openSince: number | null;
  probing: boolean;
}

/** One limiter: its slots, and who waits for one, in order. */
interface ILane {
  readonly max: number;
  inFlight: number;
  waiters: Set<() => void>;
}

interface IPulseFsState {
  /** The calls under the guarded mounts. */
  guarded: ILane;
  /** Every other call. */
  local: ILane;
  breakers: Map<string, IBreaker>;
  mounts: string[] | null;
  mountsReadAt: number;
  /** The code of the last failed read of the mount table, or null when the last read worked. */
  mountsError: string | null;
  readMounts: () => string;
  now: () => number;
  callTimeoutMs: number;
  queueTimeoutMs: number;
  localQueueTimeoutMs: number;
  /** Calls issued since the last reset, per guarded mount and under PULSE_FS_LOCAL: the measure of what the pulse costs. */
  issued: Map<string, number>;
}

/** The key of the calls off the guarded mounts in `pulseFsIssued`. */
export const PULSE_FS_LOCAL = 'local';

const readProcMounts = (): string => readFileSync('/proc/mounts', 'utf8');
const log = createLogger('pulse-fs');

const g = globalThis as unknown as { __ptPulseFs?: IPulseFsState };
if (!g.__ptPulseFs) {
  g.__ptPulseFs = {
    guarded: { max: PULSE_FS_MAX_IN_FLIGHT, inFlight: 0, waiters: new Set() },
    local: { max: PULSE_FS_LOCAL_MAX_IN_FLIGHT, inFlight: 0, waiters: new Set() },
    breakers: new Map(), mounts: null, mountsReadAt: 0, mountsError: null, readMounts: readProcMounts, now: Date.now,
    callTimeoutMs: PULSE_FS_CALL_TIMEOUT_MS, queueTimeoutMs: PULSE_FS_QUEUE_TIMEOUT_MS,
    localQueueTimeoutMs: PULSE_FS_LOCAL_QUEUE_TIMEOUT_MS, issued: new Map(),
  };
}
const state = g.__ptPulseFs;

/** `/proc/mounts` lines of type `fuse.sshfs`: their mount points (octal escapes decoded). */
export const parseSshfsMounts = (text: string): string[] =>
  text.split('\n').flatMap((line) => {
    const [, point, type] = line.split(' ');
    return type === 'fuse.sshfs' && point ? [point.replace(/\\(\d{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)))] : [];
  });

const mounts = (): string[] => {
  const now = state.now();
  if (state.mounts === null || now - state.mountsReadAt >= PULSE_FS_MOUNTS_TTL_MS) {
    try {
      state.mounts = parseSshfsMounts(state.readMounts());
      state.mountsError = null;
    } catch (err) {
      // Unreadable: keep the last list (none before the first read), retried at the next period. Logged once per
      // failure run, and named in the reason of a source whose read then fails off the guarded lane.
      const code = failureCode(err);
      if (state.mountsError === null) log.warn(`the mount table could not be read (${code}): no sshfs mount breaker until it is`);
      state.mountsError = code;
      state.mounts ??= [];
    }
    state.mountsReadAt = now;
  }
  return state.mounts;
};

/** The guarded mount a path lies under (the longest match), or null for a local path. */
export const mountOf = (target: string): string | null => {
  const resolved = path.resolve(target);
  let best: string | null = null;
  for (const point of mounts()) {
    if ((resolved === point || resolved.startsWith(`${point}/`)) && (best === null || point.length > best.length)) best = point;
  }
  return best;
};

const breakerOf = (mount: string): IBreaker => {
  let breaker = state.breakers.get(mount);
  if (!breaker) state.breakers.set(mount, breaker = { openSince: null, probing: false });
  return breaker;
};

const QUEUED = 'pulse fs queue timed out';

/** Open the mount's breaker (once) and name it: every later read there is refused until a probe returns. */
const notAnswering = (mount: string): MountNotAnsweringError => {
  const breaker = breakerOf(mount);
  if (breaker.openSince === null) breaker.openSince = Date.now();
  return new MountNotAnsweringError(mount, breaker.openSince);
};

/** A slot of `lane` within `queueTimeoutMs`, or a rejection: a call that never got a slot is never issued. */
const acquire = (lane: ILane, queueTimeoutMs: number): Promise<void> => new Promise((resolve, reject) => {
  if (lane.inFlight < lane.max) {
    lane.inFlight += 1;
    resolve();
    return;
  }
  const grant = () => {
    clearTimeout(timer);
    lane.inFlight += 1;
    resolve();
  };
  const timer = setTimeout(() => {
    lane.waiters.delete(grant);
    reject(new Error(QUEUED));
  }, queueTimeoutMs);
  timer.unref?.();
  lane.waiters.add(grant);
});

const release = (lane: ILane): void => {
  lane.inFlight -= 1;
  const [next] = lane.waiters;
  if (!next) return;
  lane.waiters.delete(next);
  next();
};

/**
 * Issue `call` in a slot that `acquire` gave. The slot is held until the call is over on the agent side: when it
 * settles, or, if it failed with a `held` promise (a runner call the server gave up on), when that settles.
 */
const start = <T>(lane: ILane, key: string, call: () => Promise<T>): Promise<T> => {
  state.issued.set(key, (state.issued.get(key) ?? 0) + 1);
  const pending = call();
  const free = () => release(lane);
  void pending.then(free, (err: unknown) => {
    const held = heldOf(err);
    if (held) void held.then(free, free);
    else free();
  });
  return pending;
};

/** The call, or past the call timeout `late()`; the call's slot stays held either way (start). */
const withinCallTimeout = async <T>(pending: Promise<T>, late: () => Error): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(late()), state.callTimeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

/** Run one call off the guarded mounts, within the queue timeout and then the call timeout (#204 r1 (5)). */
const issueLocal = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    await acquire(state.local, state.localQueueTimeoutMs);
  } catch {
    throw new LocalBusyError();
  }
  return withinCallTimeout(start(state.local, PULSE_FS_LOCAL, call), () => new LocalNotAnsweringError());
};

/**
 * Run one call on a guarded mount. Past the call timeout the caller gets an error and the mount's breaker opens; the
 * slot stays held until the call settles.
 */
const issue = async <T>(mount: string, call: () => Promise<T>): Promise<T> => {
  try {
    await acquire(state.guarded, state.queueTimeoutMs);
  } catch {
    // Only the queue waited: the mount may be slow but healthy (a cold start), so it is busy, not "not answering" (F2).
    throw new MountBusyError(mount);
  }
  return withinCallTimeout(start(state.guarded, mount, call), () => notAnswering(mount));
};

/** While a mount's breaker is open, one probe `stat` of the mount at a time; it closes the breaker when it returns. */
const probe = (mount: string, breaker: IBreaker): void => {
  if (breaker.probing) return;
  breaker.probing = true;
  issue(mount, () => agentSide().files.stat(mount)).then(() => {
    breaker.openSince = null;
  }, () => undefined).finally(() => {
    breaker.probing = false;
  });
};

const limited = async <T>(target: string, call: () => Promise<T>): Promise<T> => {
  const mount = mountOf(target);
  if (!mount) return issueLocal(call);
  const breaker = breakerOf(mount);
  if (breaker.openSince !== null) {
    probe(mount, breaker);
    throw new MountNotAnsweringError(mount, breaker.openSince);
  }
  return issue(mount, call);
};

/** `call` through the limiter. A failure is an absent path (its own error), an unavailable side, or a PulseReadError. */
const guarded = async <T>(target: string, call: () => Promise<T>): Promise<T> => {
  try {
    return await limited(target, call);
  } catch (err) {
    if (err instanceof PulseFsUnavailableError || isAbsentPath(err)) throw err;
    throw new PulseReadError(target, err);
  }
};

/** A fallback for an absent path (ENOENT, ENOTDIR). Any other failure is rethrown: a path that cannot be read is not absent. */
export const orAbsent = <T>(fallback: T) => (err: unknown): T => {
  if (!isAbsentPath(err)) throw err;
  return fallback;
};

/** The most bytes `text` reads: the agent side's own bound on a whole read. */
export const PULSE_TEXT_MAX_BYTES = AGENT_READ_MAX_BYTES;

/**
 * `read` over the source of the file `target` names, under the agent-file rule (never the server's state), in one slot.
 * The agent side's tail refuses a link in the last part, and the pulse follows one, as it always did: a read that is
 * refused before it pinned a file asks for the real path once and reads that file under its own rule.
 */
const withSource = async <T>(target: string, read: (source: ITranscriptSource) => Promise<T>): Promise<T> => {
  const source = agentFileSource(target);
  try {
    return await guarded(target, () => read(source));
  } catch (err) {
    if (!(err instanceof PulseReadError) || !isPathConfinementError(err.cause) || source.pin !== null) throw err;
    const real = await guarded(target, () => agentSide().files.realpath(path.resolve(target)));
    if (real === path.resolve(target)) throw err;
    // The real file's lane: a link on a local path may lead under a guarded mount (#204 r1 (6)).
    return guarded(real, () => read(agentFileSource(real)));
  }
};

const tooLarge = (target: string, size: number): Error =>
  Object.assign(new Error(`${target} is ${size} bytes, over ${PULSE_TEXT_MAX_BYTES}`), { code: AGENT_FILE_TOO_LARGE });

/** The code of a whole read whose later part saw another size or mtime than its first: no one version was read. */
export const PULSE_CHANGED_WHILE_READ = 'changed-while-read';
const changedWhileRead = (target: string): Error =>
  Object.assign(new Error(`${target} changed while it was read`), { code: PULSE_CHANGED_WHILE_READ });

/**
 * The whole file in tails of one pinned file (#204 r1 (2)): the first tail states the size, and a size past
 * PULSE_TEXT_MAX_BYTES fails before any more is read; a later tail that sees another size or mtime, or no bytes, fails
 * too (as mission-owner-gate's record read does). One call per 512 KiB.
 */
const wholeText = async (target: string, source: ITranscriptSource): Promise<string> => {
  const first = await source.tail(0, Math.min(AGENT_TAIL_MAX_BYTES, PULSE_TEXT_MAX_BYTES + 1));
  if (first.size > PULSE_TEXT_MAX_BYTES) throw tooLarge(target, first.size);
  const parts = [first.data];
  let end = first.end;
  while (end < first.size) {
    const next = await source.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, first.size - end));
    if (next.size !== first.size || next.mtimeMs !== first.mtimeMs || next.data.length === 0) throw changedWhileRead(target);
    parts.push(next.data);
    end = next.end;
  }
  return Buffer.concat(parts).toString('utf8');
};

export const pulseFs = {
  /** Links followed. */
  stat: (target: string): Promise<IAgentStat> => guarded(target, () => agentSide().files.stat(path.resolve(target))),
  list: (target: string) => guarded(target, () => agentSide().files.list(path.resolve(target))),
  /** The whole file as text, one version of it; past PULSE_TEXT_MAX_BYTES it fails (wholeText). */
  readFile: (target: string): Promise<string> => withSource(target, (source) => wholeText(target, source)),
  /** The last `bytes` of a file (at most AGENT_TAIL_MAX_BYTES), as text. */
  tail: (target: string, bytes: number): Promise<string> =>
    withSource(target, async (source) => (await source.tail('end', bytes)).data.toString('utf8')),
};

/** Calls issued since the last reset, per guarded mount and under PULSE_FS_LOCAL (for measurement). */
export const pulseFsIssued = (): ReadonlyMap<string, number> => state.issued;
export const resetPulseFsIssued = (): void => state.issued.clear();

/**
 * Tests only: the guarded mounts, either fixed (`mounts`) or read from `readMounts` (a `/proc/mounts` text) on the
 * real 60 s period against `now`; and short timeouts.
 */
export const configurePulseFsForTests = (options: {
  mounts?: string[]; readMounts?: () => string; now?: () => number; callTimeoutMs?: number; queueTimeoutMs?: number; localQueueTimeoutMs?: number;
}): void => {
  state.readMounts = options.readMounts ?? readProcMounts;
  state.now = options.now ?? Date.now;
  state.mounts = options.mounts ? options.mounts.map((mount) => path.resolve(mount)) : null;
  state.mountsReadAt = options.mounts ? Number.POSITIVE_INFINITY : 0;
  state.mountsError = null;
  state.callTimeoutMs = options.callTimeoutMs ?? PULSE_FS_CALL_TIMEOUT_MS;
  state.queueTimeoutMs = options.queueTimeoutMs ?? options.callTimeoutMs ?? PULSE_FS_QUEUE_TIMEOUT_MS;
  state.localQueueTimeoutMs = options.localQueueTimeoutMs ?? PULSE_FS_LOCAL_QUEUE_TIMEOUT_MS;
  state.breakers.clear();
  state.issued.clear();
};

export const pulseFsInFlight = (): number => state.guarded.inFlight;
export const pulseFsLocalInFlight = (): number => state.local.inFlight;

export const resetPulseFsForTests = (): void => {
  state.mounts = null;
  state.mountsReadAt = 0;
  state.mountsError = null;
  state.readMounts = readProcMounts;
  state.now = Date.now;
  state.callTimeoutMs = PULSE_FS_CALL_TIMEOUT_MS;
  state.queueTimeoutMs = PULSE_FS_QUEUE_TIMEOUT_MS;
  state.localQueueTimeoutMs = PULSE_FS_LOCAL_QUEUE_TIMEOUT_MS;
  state.breakers.clear();
  state.issued.clear();
};
