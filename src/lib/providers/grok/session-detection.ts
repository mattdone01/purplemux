import path from 'path';
import type { ISessionInfo } from '@/types/timeline';
import type {
  IAgentSessionDetectionOptions,
  IAgentSessionWatchOptions,
  ISessionWatcher,
} from '@/lib/providers/types';
import { workspaceGrokHomeDir } from '@/lib/grok-home';
import { workspaceIdFromSessionName } from '@/lib/workspace-home';
import { grokHookEvents } from '@/lib/providers/grok/hook-events';
import { runGrokPreflight } from '@/lib/providers/grok/preflight';
import {
  findGrokSessionById,
  findGrokSessionByIdOrFail,
  findGrokSessionByPid,
  isValidGrokSessionId,
  type IGrokSessionRef,
} from '@/lib/providers/grok/session-store';
import { getProcessCwd, processState } from '@/lib/process-utils';
import { failureCode } from '@/lib/transcript-source';
import { agentRunState, findAgentProcess, paneProcesses, type TAgentRunState } from '@/lib/agent-run-state';

const PID_POLL_INTERVAL = 10_000;

export { isValidGrokSessionId };

/**
 * `-s/--session-id` names a NEW session's id; `-r/--resume` resumes one.
 * `--resume` also accepts a title, so only a UUID-shaped value is taken as an
 * id (`17-sessions.md`, "Resuming Sessions").
 */
const SESSION_ARG_RE =
  /(?:^|\s)(?:--session-id|-s|--resume|-r)(?:=|\s+)["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']?(?=\s|$)/i;

const CWD_ARG_RE = /(?:^|\s)--cwd(?:=|\s+)["']?([^"'\s]+)["']?(?=\s|$)/;

const NOT_RUNNING: ISessionInfo = {
  status: 'not-running',
  sessionId: null,
  jsonlPath: null,
  pid: null,
  startedAt: null,
  cwd: null,
};

/** No grok was found and the pane's processes could not be read (S5b2-2d): never "not running" or "not installed". */
const UNKNOWN: ISessionInfo = { ...NOT_RUNNING, status: 'unknown' };

/** The binary is `grok`; the install also links it as `agent`. */
const matchesGrokArgs = (args: string): boolean => /(^|\/|\s)(grok|agent)(\s|$)/.test(args);

export const extractGrokSessionId = (args: string): string | null =>
  args.match(SESSION_ARG_RE)?.[1]?.toLowerCase() ?? null;

export const extractGrokCwd = (args: string): string | null => args.match(CWD_ARG_RE)?.[1] ?? null;

const toSessionInfo = (
  found: { pid: number; cwd: string | null },
  ref: IGrokSessionRef | null,
): ISessionInfo => ({
  status: 'running',
  sessionId: ref?.sessionId ?? null,
  jsonlPath: ref?.jsonlPath ?? null,
  pid: found.pid,
  startedAt: null,
  cwd: ref?.cwd ?? found.cwd,
});

export const grokRunState = async (
  panePid: number,
  preloadedChildPids?: number[],
): Promise<TAgentRunState> => agentRunState(await paneProcesses(panePid, preloadedChildPids), matchesGrokArgs);

/**
 * The grok home a pane's agent runs under. `workspaceEnv` sets `GROK_HOME` to
 * exactly this path for a workspace pane (`tmux.ts`), so the tmux session name
 * resolves it without reading the process environment. An ad-hoc pane has no
 * workspace segment and runs against the unscoped `~/.grok`.
 */
const paneGrokHome = (tmuxSession: string | undefined): string | undefined => {
  const wsId = tmuxSession ? workspaceIdFromSessionName(tmuxSession) : null;
  return wsId ? workspaceGrokHomeDir(wsId) : undefined;
};

/**
 * Bind order:
 * 1. `--session-id` / `--resume <uuid>` on the process args.
 * 2. `$GROK_HOME/active_sessions.json` keyed by the grok pid — this is how a
 *    legacy tab launched without `--session-id` still maps to ITS conversation.
 * Newest-session-for-cwd is never a bind. Two grok tabs in one workspace share
 * a cwd, and that heuristic attaches the tab without an id to the neighbour.
 */
export const detectActiveSession = async (
  panePid: number,
  preloadedChildPids?: number[],
  options: IAgentSessionDetectionOptions = {},
): Promise<ISessionInfo> => {
  const processes = await paneProcesses(panePid, preloadedChildPids);
  const match = await findAgentProcess(processes, matchesGrokArgs);
  if (match === 'unknown') return UNKNOWN;
  if (processes.pids.length === 0) {
    const { installed } = await runGrokPreflight();
    return installed
      ? NOT_RUNNING
      : { status: 'not-installed', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
  }

  if (!match) return NOT_RUNNING;
  const found = { ...match, cwd: extractGrokCwd(match.args) ?? await getProcessCwd(match.pid) };

  const stub = (sessionId: string): IGrokSessionRef => ({
    sessionId,
    home: '',
    workspaceId: null,
    sessionDir: '',
    jsonlPath: '',
    cwd: found.cwd,
    lastActivityMs: 0,
  });

  const argSessionId = extractGrokSessionId(found.args);
  if (argSessionId) {
    // A store the side cannot read leaves the transcript `unread` (S5b2-2d), never a session without one.
    try {
      return toSessionInfo(found, await findGrokSessionByIdOrFail(argSessionId) ?? stub(argSessionId));
    } catch (error) {
      return { ...toSessionInfo(found, stub(argSessionId)), unread: failureCode(error) };
    }
  }

  const byPid = await findGrokSessionByPid(found.pid, paneGrokHome(options.tmuxSession));
  if (byPid) {
    const info = toSessionInfo(found, byPid.ref ?? (byPid.sessionId ? stub(byPid.sessionId) : null));
    return byPid.unread === undefined ? info : { ...info, unread: byPid.unread };
  }

  return toSessionInfo(found, null);
};

/**
 * Resolves the transcript for a session id the hook already told us about. The
 * hook fires before the first `updates.jsonl` write on a brand-new session, so
 * a miss here is expected and the poller picks it up.
 */
export const resolveGrokJsonlPath = async (sessionId: string): Promise<string | null> =>
  (await findGrokSessionById(sessionId))?.jsonlPath ?? null;

export const grokSessionDirFromJsonlPath = (jsonlPath: string): string => path.dirname(jsonlPath);

export const watchSessions = (
  panePid: number,
  onChange: (info: ISessionInfo) => void,
  options?: IAgentSessionWatchOptions,
): ISessionWatcher => {
  let stopped = false;
  let currentPid: number | null = null;
  // A seeded watch knows the hook's session, so a poll after the first one reads only the process (no detection).
  let currentSessionId: string | null = options?.hookSession?.sessionId ?? null;
  // The caller shows a grok that runs: the last answer given, or at the start the caller's detect or an agent that the
  // client was told starts. A detection that settles that no grok runs is then the end, whatever came between: a hook
  // never takes the end away (later_watch_end_report).
  let showsRunning = options?.callerShowsRunning === true || options?.baseline?.status === 'running';
  // A hook named the session of the grok that runs. Its arguments name only the session it started with, so no
  // detection replaces the hook's session until the watch sees that grok end (a resume, then /new).
  // A connect that found a running grok seeds the session that its last hook named (later_connect_hook_session): the
  // watch starts as after that hook, so a poll that reads the arguments' session gives only its process.
  let hookNamed = options?.hookSession !== undefined;
  // The last answer, while it names a session whose transcript could not be read (#197 r1 (2)): each poll looks again.
  let unreadInfo: ISessionInfo | null = null;
  // Polls and hooks in the order they came, and the latest one that named a session or settled that no grok runs: an
  // earlier one that answers late never puts its session back (#197 r2 (4)). A running grok without a session settles
  // nothing, so a hook that waits for its transcript still names it (r3 (1)).
  let asked = 0;
  let answered = 0;
  // A lookup of this watch runs: no other one starts, so a store that hangs holds one at a time (#197 r2 (1)).
  let looking = false;
  // The latest hook whose transcript is still to look up.
  let waiting: { info: ISessionInfo; ask: number } | null = null;
  const watchedSession = options?.tmuxSession;

  /** No grok runs, and the answer says so: not an answer that could not be read. */
  const settlesNone = (info: ISessionInfo): boolean => info.status !== 'running' && info.status !== 'unknown';

  const report = (info: ISessionInfo) => {
    // An unknown answer changes nothing that the caller shows.
    if (info.status !== 'unknown') showsRunning = info.status === 'running';
    onChange(info);
  };

  /** A detection that finds the grok whose session a hook named: only its process is news. True when it took it so. */
  const keepsHookSession = (info: ISessionInfo): boolean => {
    if (!hookNamed || info.status !== 'running') return false;
    if (info.pid) currentPid = info.pid;
    return true;
  };

  const rememberInfo = (info: ISessionInfo, ask: number) => {
    if (info.sessionId || (info.status !== 'running' && info.status !== 'unknown')) answered = ask;
    if (info.pid) currentPid = info.pid;
    if (settlesNone(info)) hookNamed = false;
    currentSessionId = info.sessionId;
    unreadInfo = info.unread !== undefined && info.sessionId ? info : null;
  };

  const settleHook = (info: ISessionInfo, ask: number) => {
    if (stopped || ask < answered) return;
    rememberInfo(info, ask);
    if (info.sessionId) hookNamed = true;
    report(info);
  };

  const lookUpWaiting = async () => {
    if (looking) return;
    looking = true;
    try {
      while (!stopped && waiting) {
        const { sessionId } = waiting.info;
        const found: Partial<ISessionInfo> = sessionId
          ? await findGrokSessionByIdOrFail(sessionId).then(
            (ref) => ({ jsonlPath: ref?.jsonlPath ?? null }),
            (error: unknown) => ({ unread: failureCode(error) }),
          )
          : {};
        // A later hook of the same session gets this answer too; one of another session is looked up next.
        if (waiting.info.sessionId !== sessionId) continue;
        const { info, ask } = waiting;
        waiting = null;
        settleHook({ ...info, ...found }, ask);
      }
    } finally {
      looking = false;
    }
  };

  // A hook lands before the transcript file exists, so the id it carries is
  // resolved to a path here rather than trusted to be complete.
  const handleSessionInfo = (tmuxSession: string, info: ISessionInfo) => {
    if (stopped || !watchedSession || tmuxSession !== watchedSession) return;
    asked += 1;
    if (info.jsonlPath || !info.sessionId) {
      settleHook(info, asked);
      return;
    }
    waiting = { info, ask: asked };
    void lookUpWaiting();
  };

  if (watchedSession) grokHookEvents.on('session-info', handleSessionInfo);

  const detect = () => detectActiveSession(panePid, undefined, { tmuxSession: watchedSession });

  /** The session of the grok that runs: its first detection, its unread transcript again, or a session it had not yet. */
  const look = async () => {
    asked += 1;
    const ask = asked;
    const unread = unreadInfo;
    if (!currentPid) {
      const info = await detect();
      if (stopped) return;
      if (ask < answered) {
        // A hook named the session meanwhile: only the process is news.
        if (info.pid) currentPid = info.pid;
        return;
      }
      // An answer that could not be read changes nothing that the watch remembers (#214 r1 (1)).
      if (info.status === 'unknown' || keepsHookSession(info)) return;
      const settlesEnd = showsRunning && settlesNone(info);
      rememberInfo(info, ask);
      if (info.sessionId || settlesEnd) report(info);
    } else if (unread?.sessionId) {
      const ref = await findGrokSessionByIdOrFail(unread.sessionId).catch(() => 'unread' as const);
      // Still unread, or a hook or another poll answered meanwhile.
      if (stopped || ref === 'unread' || unreadInfo !== unread) return;
      // The process that this poll found: a caller's ask (lookAgain) can come before the watch knew it.
      const info: ISessionInfo = { ...unread, pid: currentPid, jsonlPath: ref?.jsonlPath ?? null, cwd: ref?.cwd ?? unread.cwd };
      delete info.unread;
      rememberInfo(info, ask);
      report(info);
    } else if (!currentSessionId) {
      const info = await detect();
      if (stopped || ask < answered || keepsHookSession(info) || info.sessionId === currentSessionId) return;
      rememberInfo(info, ask);
      report(info);
    }
  };

  const poll = async () => {
    if (stopped) return;
    if (currentPid) {
      // Only a process known to be gone has ended; one whose state could not be read is asked again at the next poll.
      const state = await processState(currentPid);
      if (stopped || state === 'unknown') return;
      if (state === 'gone') {
        // The grok whose session a hook named has ended.
        currentPid = null;
        hookNamed = false;
        asked += 1;
        const ask = asked;
        const info = await detect();
        // A hook or a later poll answered meanwhile; or the caller was never told that this grok runs.
        if (stopped || ask < answered || (settlesNone(info) && !showsRunning)) return;
        rememberInfo(info, ask);
        report(info);
        return;
      }
    }
    if (looking) return;
    looking = true;
    try {
      await look();
    } finally {
      looking = false;
      void lookUpWaiting();
    }
  };

  const pollTimer = setInterval(poll, PID_POLL_INTERVAL);

  // A connect whose lookup failed asks this (#197 r2 ruling 2): the poll's unread branch then looks the session up, one
  // lookup at a time. A seeded watch never looks its hook's session up otherwise.
  const lookAgain = (sessionId: string, unread: string) => {
    if (stopped || sessionId !== currentSessionId || unreadInfo?.sessionId === sessionId) return;
    unreadInfo = { status: 'running', sessionId, jsonlPath: null, pid: currentPid, startedAt: null, cwd: null, unread };
  };

  if (!options?.skipInitial) {
    asked += 1;
    const ask = asked;
    detect().then((info) => {
      if (stopped || ask < answered) return;
      rememberInfo(info, ask);
      report(info);
    });
  }

  return {
    lookAgain,
    stop: () => {
      stopped = true;
      clearInterval(pollTimer);
      if (watchedSession) grokHookEvents.off('session-info', handleSessionInfo);
    },
  };
};
