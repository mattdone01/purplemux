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

export const isGrokRunning = async (
  panePid: number,
  preloadedChildPids?: number[],
): Promise<boolean> => await grokRunState(panePid, preloadedChildPids) === 'running';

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
  let currentSessionId: string | null = null;
  // The grok this watcher knew has ended, and no settled answer reported it yet (S5b2-2d).
  let endUnreported = false;
  // The last answer, while it names a session whose transcript could not be read (#197 r1 (2)): each poll looks again.
  let unreadInfo: ISessionInfo | null = null;
  const watchedSession = options?.tmuxSession;

  const rememberInfo = (info: ISessionInfo) => {
    if (info.pid) currentPid = info.pid;
    if (info.status !== 'unknown') endUnreported = false;
    currentSessionId = info.sessionId;
    unreadInfo = info.unread !== undefined && info.sessionId ? info : null;
  };

  // A hook lands before the transcript file exists, so the id it carries is
  // resolved to a path here rather than trusted to be complete.
  const handleSessionInfo = async (tmuxSession: string, info: ISessionInfo) => {
    if (stopped || !watchedSession || tmuxSession !== watchedSession) return;
    let resolved: ISessionInfo = info;
    if (!info.jsonlPath && info.sessionId) {
      try {
        resolved = { ...info, jsonlPath: (await findGrokSessionByIdOrFail(info.sessionId))?.jsonlPath ?? null };
      } catch (error) {
        resolved = { ...info, unread: failureCode(error) };
      }
    }
    if (stopped) return;
    rememberInfo(resolved);
    onChange(resolved);
  };

  if (watchedSession) grokHookEvents.on('session-info', handleSessionInfo);

  const poll = async () => {
    if (stopped) return;
    if (!currentPid) {
      const info = await detectActiveSession(panePid, undefined, {
        tmuxSession: watchedSession,
      });
      if (stopped) return;
      const settlesEnd = endUnreported && info.status !== 'unknown';
      rememberInfo(info);
      if (info.sessionId || settlesEnd) onChange(info);
      return;
    }
    // Only a process known to be gone has ended; one whose state could not be read is asked again at the next poll.
    const state = await processState(currentPid);
    if (stopped || state === 'unknown') return;
    if (state === 'gone') {
      currentPid = null;
      endUnreported = true;
      const info = await detectActiveSession(panePid, undefined, { tmuxSession: watchedSession });
      if (stopped) return;
      // A later poll or a hook reported the end, or the next session, while this detection ran.
      if (!endUnreported && !info.sessionId) return;
      rememberInfo(info);
      onChange(info);
      return;
    }
    const unread = unreadInfo;
    if (unread?.sessionId) {
      const ref = await findGrokSessionByIdOrFail(unread.sessionId).catch(() => 'unread' as const);
      // Still unread, or a hook or another poll answered meanwhile.
      if (stopped || ref === 'unread' || unreadInfo !== unread) return;
      const info: ISessionInfo = { ...unread, jsonlPath: ref?.jsonlPath ?? null, cwd: ref?.cwd ?? unread.cwd };
      delete info.unread;
      rememberInfo(info);
      onChange(info);
      return;
    }
    if (!currentSessionId) {
      const info = await detectActiveSession(panePid, undefined, {
        tmuxSession: watchedSession,
      });
      if (info.sessionId !== currentSessionId) {
        rememberInfo(info);
        onChange(info);
      }
    }
  };

  const pollTimer = setInterval(poll, PID_POLL_INTERVAL);

  if (!options?.skipInitial) {
    detectActiveSession(panePid, undefined, {
      tmuxSession: watchedSession,
    }).then((info) => {
      if (stopped) return;
      rememberInfo(info);
      onChange(info);
    });
  }

  return {
    stop: () => {
      stopped = true;
      clearInterval(pollTimer);
      if (watchedSession) grokHookEvents.off('session-info', handleSessionInfo);
    },
  };
};
