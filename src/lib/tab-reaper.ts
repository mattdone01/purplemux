import fs from 'fs/promises';
import { agentSide, readAgentProc } from '@/lib/agent-side';
import type { IAgentProcFindRequest, IAgentProcFindResult, TAgentProcEnvName, TAgentSignal } from '@/lib/agent-side/types';
import type { TTabStartBoundSource } from '@/lib/tab-start-bound';

// A tab's processes die with the tab (ADR-0016, story 16). `killSession` signals
// only the pane shell's process group; jobs started with `&` have their own
// groups, and `disown`, `nohup` and `setsid` children survive the hang-up.
// Measured: a loop retried `tab send` to a closed tab for more than a day, and a
// poll outlived its merged PR by ~20 h.
//
// The tab-owned set is (a) every descendant of the pane pid and (b) every
// process of the agent side's uid whose environment holds exactly
// `PMUX_TAB_ID=<tabId>` (story 01 puts it in every tab's environment; it
// survives re-parenting). Never a pattern match (C-341). Every read of an agent
// process goes through the agent side (S5b2-2b): a runner reads them in
// service-user mode, and a read it cannot make finds nothing, never "gone".
//
// Never signalled, whatever they carry: pid 0 and 1, the server itself, its
// ancestors (a server started from inside a tab is a child of that tab's
// shell), its own descendants, and the tmux server. A pid whose start time changed between the scan
// and a signal is a different process (a reused pid) and is left alone.

export const REAP_GRACE_MS = 3_000;
const POLL_MS = 100;
/** How long a SIGKILLed process may take to leave /proc before it is listed as a survivor. */
const SETTLE_MS = 1_000;
const MAX_ARGS_CHARS = 200;

export interface IReapedProcess {
  pid: number;
  comm: string;
  args: string;
}

export interface IReapResult {
  /**
   * `unavailable` without /proc (macOS): only the pane group is signalled (NFR-7).
   * `remote`: the reap ran on the tab's remote host (ADR-0022 §9).
   * `remote-skipped`: the host was taken out of remote.hosts and did not answer; nothing was reaped.
   */
  reaper: 'linux' | 'unavailable' | 'remote' | 'remote-skipped';
  /** Whether the pane's own environment carries the tab marker (absent: a tab created before story 01). */
  envMarker: 'present' | 'absent' | 'unknown';
  killed: IReapedProcess[];
  survivors: IReapedProcess[];
  /**
   * Signalled targets the side still reads as alive but whose start time it cannot read (#155 review r1 (3)): neither
   * killed nor a known survivor.
   */
  unknown: IReapedProcess[];
  /** A remote reap only: tmux on the host reported the session gone after the kill. */
  sessionGone?: boolean;
  /**
   * A remote reap only: the last has-session failed with words that are not tmux's "no server" or "can't find session",
   * so the session is not known gone (#220 r1 (5)). Every reader takes it as unknown, never as closed.
   */
  sessionUnknown?: true;
  /**
   * later_reap_protected_set: a list the reap needed could not be read. `protected-set`: the server's own processes (its
   * descendants, its ancestors or the tmux server); the reaper signalled nothing, and the close still ends the pane's
   * process group and its session. `targets`: the pane's descendants or the marker scan; what the reap did list was reaped, and
   * a process it did not list was not. Either way the result is never "all gone": the orphan sweep can reap the rest.
   */
  unread?: 'protected-set' | 'targets';
}

/** The log line of a reap whose list could not be read, by `IReapResult.unread`. */
export const REAP_UNREAD_LOG: Record<NonNullable<IReapResult['unread']>, string> = {
  'protected-set': 'tab reap skipped: the server\'s own processes could not be listed, so the reaper signalled nothing; the pane\'s process group and its session are still closed',
  targets: 'tab reap incomplete: a list of the tab\'s processes could not be read, and a process it did not list was not signalled',
};

/** The orphan scan's refusal when the server's own processes could not be listed: no process can be told from them. */
export class ProtectedSetUnreadError extends Error {
  constructor() {
    super('the server\'s own processes could not be listed, so no process can be told from them: nothing was listed or reaped; run it again');
    this.name = 'ProtectedSetUnreadError';
  }
}

/** The values of some environ names of one process. */
export type TEnvValues = Partial<Record<TAgentProcEnvName, string[]>>;

export interface ITabReaperDeps {
  procAvailable: () => Promise<boolean>;
  /**
   * The agent side's scan: the processes of its own euid, with their start times, and how many it could not read
   * (`agentSide().procFind`). Rejects when the side cannot read them.
   */
  procFind: (request: IAgentProcFindRequest) => Promise<IAgentProcFindResult>;
  /** The values of `names` in the process's environment, or null when it cannot be read. */
  readEnv: (pid: number, names: readonly TAgentProcEnvName[]) => Promise<TEnvValues | null>;
  /** comm and args of the process that `start` names; null when it is gone or the pid names another process. */
  describe: (pid: number, start: string) => Promise<IReapedProcess | null>;
  /** Every descendant of `pid`; null when a list of children could not be read (never a part of the tree). */
  descendants: (pid: number) => Promise<number[] | null>;
  /** The process group id, or null when the process is gone. */
  processGroup: (pid: number) => Promise<number | null>;
  /**
   * One read of state and start time: 'gone' when the process is gone or a zombie (exited, not yet reaped by its
   * parent), its start time when it runs, null when the side cannot read it. One read, so a process that exits
   * between two reads is never taken for an unreadable one (#155 review r2 (2)).
   */
  liveStart: (pid: number) => Promise<string | 'gone' | null>;
  /** The process start time (/proc/<pid>/stat field 22), or null when it is gone: a pid's identity. */
  startTime: (pid: number) => Promise<string | null>;
  /**
   * Pids never signalled: the server's ancestors and the tmux server. Null when a link of the ancestors, or the tmux
   * server's pid, could not be read (#212 r1 (3)): then no process may be signalled (readProtectedSet).
   */
  protectedPids: () => Promise<number[] | null>;
  /**
   * The server's own descendants (terminal connections, tmux calls): never
   * a tab's, even when the server runs inside that tab's shell under nohup. Null when they could not be listed: then
   * no process may be signalled (readProtectedSet).
   */
  serverDescendants: () => Promise<number[] | null>;
  /** Sends a signal; it rejects (or throws) when the process is gone. S5b2: the agent side sends it (a runner in
   *  service-user mode, where the server's own kill gets EPERM). */
  kill: (pid: number, signal: TAgentSignal) => Promise<void> | void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  selfPid: number;
}

/** Exact value match: `tab-ab` never matches `tab-abc`. Any value of the name counts, as the whole environ did. */
export const hasTabId = (env: TEnvValues | null, tabId: string): boolean => !!env?.PMUX_TAB_ID?.includes(tabId);

/** The parent pid (/proc/<pid>/stat field 4), read through the agent side; null when it is gone or cannot be read. */
export const parentPid = async (pid: number): Promise<number | null> => (await readAgentProc({ pid, fields: ['ppid'] })).ppid ?? null;

/** The parent pid, read through the agent side: `gone` when the process is gone, null when it cannot be read. */
const readParent = async (pid: number): Promise<number | 'gone' | null> => {
  const read = await readAgentProc({ pid, fields: ['ppid'] });
  return read.gone ? 'gone' : read.ppid ?? null;
};

/**
 * Every ancestor of `pid` up to init; null when a link before init could not be read (#212 r1 (3)): a chain cut there
 * would leave an ancestor out of the protected set. A link that is gone ends the chain: nothing above it is ours.
 */
const ancestorsOf = async (pid: number): Promise<number[] | null> => {
  const found: number[] = [];
  let current = await readParent(pid);
  while (current !== 'gone') {
    if (current === null) return null;
    if (current <= 1 || found.includes(current)) break;
    found.push(current);
    current = await readParent(current);
  }
  return found;
};

export interface IDefaultReaperSources {
  descendants: (pid: number) => Promise<number[] | null>;
  /** The tmux server's pid; null when no server runs (tmux's own word); `unknown` when it cannot be read. */
  tmuxServerPid: () => Promise<number | null | 'unknown'>;
}

export const defaultReaperDeps = ({ descendants, tmuxServerPid }: IDefaultReaperSources): ITabReaperDeps => ({
  procAvailable: async () => {
    if (process.platform !== 'linux') return false;
    try {
      await fs.access('/proc/self/environ');
      return true;
    } catch {
      return false;
    }
  },
  procFind: (request) => agentSide().procFind(request),
  readEnv: async (pid, names) => (await readAgentProc({ pid, fields: ['env'], env: names })).env ?? null,
  describe: async (pid, start) => {
    const read = await readAgentProc({ pid, fields: ['comm', 'argv'], expectStart: start });
    if (read.gone) return null;
    return { pid, comm: read.comm?.trim() ?? '', args: (read.argv ?? []).join(' ').slice(0, MAX_ARGS_CHARS) };
  },
  descendants,
  processGroup: async (pid) => (await readAgentProc({ pid, fields: ['pgid'] })).pgid ?? null,
  // A process the side cannot read is not known to be gone: null, and the reaper leaves it unsignalled as unknown.
  liveStart: async (pid) => {
    const read = await readAgentProc({ pid, fields: ['state', 'startTime'] });
    if (read.gone || read.state === 'Z' || read.state === 'X') return 'gone';
    return read.startTime ?? null;
  },
  startTime: async (pid) => (await readAgentProc({ pid, fields: ['startTime'] })).startTime ?? null,
  serverDescendants: () => descendants(process.pid),
  protectedPids: async () => {
    const tmux = await tmuxServerPid().catch(() => 'unknown' as const);
    const ancestors = await ancestorsOf(process.pid);
    if (tmux === 'unknown' || ancestors === null) return null;
    return [...ancestors, ...(tmux === null ? [] : [tmux])];
  },
  kill: (pid, signal) => agentSide().signal({ pid, signal }),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  selfPid: process.pid,
});

/**
 * The pids no reap may signal: this server, its ancestors, the tmux server and the server's own descendants. Null when
 * the descendants, a link of the ancestors or the tmux server's pid could not be read: a reap or a sweep with an unknown
 * protected set signals nothing
 * (later_reap_protected_set).
 */
export const readProtectedSet = async (deps: ITabReaperDeps): Promise<Set<number> | null> => {
  const [protectedPids, own] = [await deps.protectedPids(), await deps.serverDescendants()];
  return own === null || protectedPids === null ? null : new Set<number>([deps.selfPid, ...protectedPids, ...own]);
};

/** A candidate: a pid, with the start time its scan read when the scan read one (a marked process). */
interface ICandidate {
  pid: number;
  start?: string;
}

/**
 * Every process of the agent side's uid whose environment carries this tab's marker, with the start time the scan read.
 * The side matches the entry and filters the owner, so no environ value reaches the server. A scan the side cannot
 * make is null, never none: the descendants and the pane group kill still run, and the reap says it is incomplete.
 * A scan that could not read some of the processes (#223 r1 (2): an environ it could not read may hold the marker)
 * gives its matches and `unread`: the matches are reaped, and the reap says it is incomplete. `startedAfter` is the
 * pane shell's start: an unread process older than it cannot hold the tab's marker, so the side does not count it.
 */
const markedPids = async (
  deps: ITabReaperDeps,
  tabId: string,
  startedAfter: string | null,
): Promise<{ candidates: ICandidate[]; unread: boolean } | null> => {
  let found: IAgentProcFindResult;
  try {
    found = await deps.procFind({ env: { name: 'PMUX_TAB_ID', value: tabId }, ...(startedAfter === null ? {} : { startedAfter }) });
  } catch {
    return null;
  }
  return {
    candidates: found.matches.filter((match) => match.pid !== deps.selfPid).map((match) => ({ pid: match.pid, start: match.startTime })),
    unread: found.unread > 0,
  };
};

const signal = async (deps: ITabReaperDeps, pid: number, sig: TAgentSignal): Promise<void> => {
  try {
    await deps.kill(pid, sig);
  } catch {
    // already gone
  }
};

/** C0, DEL, C1 and the Unicode line/paragraph separators: each ends a line for some reader. */
const isLineBreaking = (code: number): boolean =>
  code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029;

/** Control characters out: one process is one CLI line, whatever its argv holds. */
const printable = (text: string): string =>
  Array.from(text, (ch) => (isLineBreaking(ch.charCodeAt(0)) ? ' ' : ch)).join('');

interface ITarget {
  entry: IReapedProcess;
  start: string;
}

/**
 * The scanned process now: `alive` (alive, with the scan's start time); `gone` (not alive, or the pid now names
 * another process); or `unknown` (the side reads it alive but cannot read its start time). An unknown target is never
 * signalled (signalTarget needs the start time) and never counted as killed.
 */
type TTargetState = 'alive' | 'gone' | 'unknown';

const targetState = async (deps: ITabReaperDeps, pid: number, target: ITarget): Promise<TTargetState> => {
  const live = await deps.liveStart(pid);
  if (live === 'gone') return 'gone';
  if (live === null) return 'unknown';
  return live === target.start ? 'alive' : 'gone';
};

/** Signal only if the pid still names the scanned process (never a reused pid). */
const signalTarget = async (deps: ITabReaperDeps, pid: number, target: ITarget, sig: TAgentSignal): Promise<void> => {
  if ((await deps.startTime(pid)) === target.start) await signal(deps, pid, sig);
};

const describeTargets = async (deps: ITabReaperDeps, candidates: Iterable<ICandidate>, into: Map<number, ITarget>): Promise<number[]> => {
  const added: number[] = [];
  for (const { pid, start: scanned } of candidates) {
    if (into.has(pid)) continue;
    const start = scanned ?? await deps.startTime(pid);
    if (start === null) continue; // gone before it was signalled
    // Read with the scan's start time: a pid reused since the scan reads as gone, and is never signalled.
    const described = await deps.describe(pid, start);
    if (described === null) continue;
    into.set(pid, { entry: { pid, comm: printable(described.comm), args: printable(described.args) }, start });
    added.push(pid);
  }
  return added;
};

interface ITargetStates {
  alive: number[];
  unknown: number[];
}

const statesAmong = async (deps: ITabReaperDeps, targets: Map<number, ITarget>, pids: number[]): Promise<ITargetStates> => {
  const states: ITargetStates = { alive: [], unknown: [] };
  for (const pid of pids) {
    const state = await targetState(deps, pid, targets.get(pid)!);
    if (state !== 'gone') states[state].push(pid);
  }
  return states;
};

/**
 * Poll until none of `pids` is alive or `ms` passes. Returns the ones still alive, and the ones whose state turned
 * unknown on the way (they are not polled again: they cannot be signalled).
 */
const waitGone = async (deps: ITabReaperDeps, targets: Map<number, ITarget>, pids: number[], ms: number): Promise<ITargetStates> => {
  const deadline = deps.now() + ms;
  let states = await statesAmong(deps, targets, pids);
  const unknown = [...states.unknown];
  while (states.alive.length > 0 && deps.now() < deadline) {
    await deps.sleep(POLL_MS);
    states = await statesAmong(deps, targets, states.alive);
    unknown.push(...states.unknown);
  }
  return { alive: states.alive, unknown };
};

export interface ITerminateTarget {
  pid: number;
  comm: string;
  /** The start time the caller's scan read: a pid that no longer has it is a different process and is left alone. */
  start: string;
}

/**
 * The reap's kill steps for processes another scan chose: SIGTERM (+ SIGCONT), up to 3 s of grace, SIGKILL, then a
 * settle. The caller has applied the guards; a pid whose start time changed is never signalled.
 */
export const terminateProcesses = async (
  deps: ITabReaperDeps,
  procs: readonly ITerminateTarget[],
): Promise<{ killed: number[]; survivors: number[]; unknown: number[] }> => {
  const targets = new Map<number, ITarget>(procs.map((p) => [p.pid, { entry: { pid: p.pid, comm: p.comm, args: '' }, start: p.start }]));
  const pids = [...targets.keys()];
  for (const pid of pids) {
    await signalTarget(deps, pid, targets.get(pid)!, 'SIGTERM');
    await signalTarget(deps, pid, targets.get(pid)!, 'SIGCONT');
  }
  for (const pid of (await waitGone(deps, targets, pids, REAP_GRACE_MS)).alive) {
    await signalTarget(deps, pid, targets.get(pid)!, 'SIGKILL');
  }
  const settled = await waitGone(deps, targets, pids, SETTLE_MS);
  const stillAlive = new Set(settled.alive);
  const unknown = new Set(settled.unknown);
  return {
    killed: pids.filter((pid) => !stillAlive.has(pid) && !unknown.has(pid)),
    survivors: pids.filter((pid) => stillAlive.has(pid)),
    unknown: pids.filter((pid) => unknown.has(pid)),
  };
};

/**
 * Reap the tab's processes. Called BEFORE its tmux session is killed, while the
 * environ scan still sees children whose parent is alive, and also when the
 * session is already gone (`panePid: null`): the marker outlives the session.
 * SIGTERM (+ SIGCONT for a stopped job), up to 3 s of grace, SIGKILL survivors,
 * then one rescan for anything a target forked meanwhile. `keepProcesses`
 * skips the environ scan (today's behaviour: the pane's process group only).
 */
/** What a reap is told of the tab's start (#223 r2): the marker scans' bound, from tab-start-bound.ts. */
export interface IReapStartBound {
  /**
   * The start bound of the marker scans, in clock ticks; null for no bound. Undefined: the reaper reads the pane
   * shell's start itself.
   */
  startedAfter?: string | null;
  /** Which source gave the bound: it goes into the audit line. */
  startBound?: TTabStartBoundSource;
}

export const reapTabProcesses = async (
  deps: ITabReaperDeps,
  opts: { tabId: string; panePid: number | null; keepProcesses?: boolean } & IReapStartBound,
): Promise<IReapResult> => {
  const result: IReapResult = { reaper: 'unavailable', envMarker: 'unknown', killed: [], survivors: [], unknown: [] };
  if (!(await deps.procAvailable())) return result;
  result.reaper = 'linux';

  if (opts.panePid !== null) {
    const paneEnv = await deps.readEnv(opts.panePid, ['PMUX_TAB_ID']);
    if (paneEnv) result.envMarker = hasTabId(paneEnv, opts.tabId) ? 'present' : 'absent';
  }
  // The start bound: the marker's origin, so the scans count no unread process older than it (#223 r1 (2), (F)). The
  // close and the restart pass it (tab-start-bound.ts, #223 r2); else it is the pane shell's start. Unknown (no pane,
  // a stat it cannot read), the scans have no bound.
  const paneStart = opts.startedAfter !== undefined
    ? opts.startedAfter
    : opts.panePid !== null && !opts.keepProcesses ? await deps.startTime(opts.panePid) : null;
  const candidates: ICandidate[] = [];
  let targetsUnread = false;
  if (opts.panePid !== null) {
    const below = await deps.descendants(opts.panePid);
    if (below === null) targetsUnread = true;
    for (const pid of below ?? []) {
      // --keep-processes is today's behaviour: the pane's own process group only.
      if (opts.keepProcesses && (await deps.processGroup(pid)) !== opts.panePid) continue;
      candidates.push({ pid });
    }
  }
  if (!opts.keepProcesses) {
    const marked = await markedPids(deps, opts.tabId, paneStart);
    if (marked === null || marked.unread) targetsUnread = true;
    candidates.push(...(marked?.candidates ?? []));
  }

  // Read AFTER the candidates: a server child started between the two reads is
  // then in the protected set, never a candidate the protection missed.
  const protectedSet = await readProtectedSet(deps);
  if (protectedSet === null) {
    result.unread = 'protected-set';
    return result;
  }
  // The pane shell goes with the session.
  if (opts.panePid !== null) protectedSet.add(opts.panePid);
  const eligible = (pid: number) => Number.isInteger(pid) && pid > 1 && !protectedSet.has(pid);

  const targets = new Map<number, ITarget>();
  const first = await describeTargets(deps, candidates.filter(({ pid }) => eligible(pid)), targets);
  for (const pid of first) {
    await signalTarget(deps, pid, targets.get(pid)!, 'SIGTERM');
    await signalTarget(deps, pid, targets.get(pid)!, 'SIGCONT'); // a stopped job only sees SIGTERM once continued
  }
  for (const pid of (await waitGone(deps, targets, first, REAP_GRACE_MS)).alive) {
    await signalTarget(deps, pid, targets.get(pid)!, 'SIGKILL');
  }

  // Anything a target forked during the scan or the grace carries the marker too.
  if (!opts.keepProcesses) {
    const marked = await markedPids(deps, opts.tabId, paneStart);
    if (marked === null || marked.unread) targetsUnread = true;
    const late = await describeTargets(deps, (marked?.candidates ?? []).filter(({ pid }) => eligible(pid)), targets);
    for (const pid of late) await signalTarget(deps, pid, targets.get(pid)!, 'SIGKILL');
  }

  const settled = await waitGone(deps, targets, [...targets.keys()], SETTLE_MS);
  const stillAlive = new Set(settled.alive);
  const unknown = new Set(settled.unknown);
  for (const [pid, target] of targets) {
    if (stillAlive.has(pid)) result.survivors.push(target.entry);
    else if (unknown.has(pid)) result.unknown.push(target.entry);
    else result.killed.push(target.entry);
  }
  if (targetsUnread) result.unread = 'targets';
  return result;
};

export interface IReapAudit {
  (entry: Record<string, unknown>): Promise<unknown>;
}

/**
 * The close step every close path runs (ADR-0016): reap the tab, and write
 * one `tab-reap` audit entry when anything was signalled or a list it needed could not be read.
 */
export const reapTabForClose = async (
  deps: ITabReaperDeps,
  audit: IReapAudit,
  opts: { tabId: string; session: string; sessionAlive: boolean; panePid: number | null; keepProcesses?: boolean } & IReapStartBound,
): Promise<IReapResult> => {
  const reap = await reapTabProcesses(deps, {
    tabId: opts.tabId, panePid: opts.panePid, keepProcesses: opts.keepProcesses,
    ...(opts.startedAfter === undefined ? {} : { startedAfter: opts.startedAfter }),
  });
  if (reap.killed.length > 0 || reap.survivors.length > 0 || reap.unknown.length > 0 || reap.unread) {
    await audit({
      event: 'tab-reap',
      tabId: opts.tabId,
      session: opts.session,
      sessionAlive: opts.sessionAlive,
      keepProcesses: !!opts.keepProcesses,
      killed: reap.killed,
      survivors: reap.survivors,
      unknown: reap.unknown,
      ...(reap.unread ? { unread: reap.unread } : {}),
      ...(opts.startBound ? { startBound: opts.startBound } : {}),
    });
  }
  return reap;
};
