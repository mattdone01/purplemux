import type { ISessionInfo } from '@/types/timeline';
import type {
  IAgentSessionDetectionOptions,
  IAgentSessionWatchOptions,
  ISessionWatcher,
} from '@/lib/providers/types';
import { agyHookEvents } from '@/lib/providers/agy/hook-events';
import { runAgyPreflight } from '@/lib/providers/agy/preflight';
import {
  findAgySessionById,
  findAgySessionByPid,
  isValidAgySessionId,
  type IAgySessionRef,
} from '@/lib/providers/agy/session-store';
import {
  getChildPids,
  getProcessArgs,
  getProcessCwd,
  isProcessRunning,
} from '@/lib/process-utils';

const PID_POLL_INTERVAL = 10_000;

export { isValidAgySessionId };

const SESSION_ARG_RE =
  /(?:^|\s)(?:--resume|--conversation|-r)(?:=|\s+)["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})["']?(?=\s|$)/i;

const NOT_RUNNING: ISessionInfo = {
  status: 'not-running',
  sessionId: null,
  jsonlPath: null,
  pid: null,
  startedAt: null,
  cwd: null,
};

export const matchesAgyArgs = (args: string): boolean => /(^|\/|\s)agy(\s|$)/.test(args);

export const extractAgySessionId = (args: string): string | null =>
  args.match(SESSION_ARG_RE)?.[1]?.toLowerCase() ?? null;

const collectDescendants = async (panePid: number, preloaded?: number[]): Promise<number[]> => {
  const direct = preloaded ?? await getChildPids(panePid);
  if (direct.length === 0) return [];
  const grand = (await Promise.all(direct.map(getChildPids))).flat();
  return [...direct, ...grand];
};

const findAgyProcess = async (
  pids: number[],
): Promise<{ pid: number; cwd: string | null; args: string } | null> => {
  for (const pid of pids) {
    const args = await getProcessArgs(pid);
    if (!args || !matchesAgyArgs(args)) continue;
    return { pid, cwd: await getProcessCwd(pid), args };
  }
  return null;
};

const toSessionInfo = (
  found: { pid: number; cwd: string | null },
  ref: IAgySessionRef | null,
): ISessionInfo => ({
  status: 'running',
  sessionId: ref?.sessionId ?? null,
  jsonlPath: ref?.jsonlPath || null,
  pid: found.pid,
  startedAt: null,
  cwd: ref?.cwd ?? found.cwd,
});

export const isAgyRunning = async (
  panePid: number,
  preloadedChildPids?: number[],
): Promise<boolean> => {
  for (const pid of await collectDescendants(panePid, preloadedChildPids)) {
    const args = await getProcessArgs(pid);
    if (args && matchesAgyArgs(args)) return true;
  }
  return false;
};

export const detectActiveSession = async (
  panePid: number,
  preloadedChildPids?: number[],
  _options: IAgentSessionDetectionOptions = {},
): Promise<ISessionInfo> => {
  const all = await collectDescendants(panePid, preloadedChildPids);
  if (all.length === 0) {
    const { installed } = await runAgyPreflight();
    return installed
      ? NOT_RUNNING
      : { status: 'not-installed', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
  }

  const found = await findAgyProcess(all);
  if (!found) return NOT_RUNNING;

  const stub = (sessionId: string): IAgySessionRef => ({
    sessionId,
    jsonlPath: '',
    cwd: found.cwd,
    lastActivityMs: 0,
  });

  const argSessionId = extractAgySessionId(found.args);
  if (argSessionId) {
    const ref = await findAgySessionById(argSessionId);
    return toSessionInfo(found, ref ?? stub(argSessionId));
  }

  const byPid = await findAgySessionByPid(found.pid);
  if (byPid) return toSessionInfo(found, byPid.ref ?? stub(byPid.sessionId));

  return toSessionInfo(found, null);
};

export const resolveAgyJsonlPath = async (sessionId: string): Promise<string | null> =>
  (await findAgySessionById(sessionId))?.jsonlPath ?? null;

export const watchSessions = (
  panePid: number,
  onChange: (info: ISessionInfo) => void,
  options?: IAgentSessionWatchOptions,
): ISessionWatcher => {
  let stopped = false;
  let currentPid: number | null = null;
  let currentSessionId: string | null = null;
  const watchedSession = options?.tmuxSession;

  const rememberInfo = (info: ISessionInfo) => {
    if (info.pid) currentPid = info.pid;
    currentSessionId = info.sessionId;
  };

  const handleSessionInfo = async (tmuxSession: string, info: ISessionInfo) => {
    if (stopped || !watchedSession || tmuxSession !== watchedSession) return;
    const jsonlPath = info.jsonlPath
      ?? (info.sessionId ? await resolveAgyJsonlPath(info.sessionId) : null);
    if (stopped) return;
    const resolved: ISessionInfo = { ...info, jsonlPath };
    rememberInfo(resolved);
    onChange(resolved);
  };

  if (watchedSession) agyHookEvents.on('session-info', handleSessionInfo);

  const poll = async () => {
    if (stopped) return;
    if (!currentPid) {
      const info = await detectActiveSession(panePid, undefined, { tmuxSession: watchedSession });
      rememberInfo(info);
      if (info.sessionId) onChange(info);
      return;
    }
    if (!await isProcessRunning(currentPid)) {
      if (stopped) return;
      currentPid = null;
      const info = await detectActiveSession(panePid, undefined, { tmuxSession: watchedSession });
      rememberInfo(info);
      onChange(info);
      return;
    }
    if (!currentSessionId) {
      const info = await detectActiveSession(panePid, undefined, { tmuxSession: watchedSession });
      if (info.sessionId !== currentSessionId) {
        rememberInfo(info);
        onChange(info);
      }
    }
  };

  const pollTimer = setInterval(poll, PID_POLL_INTERVAL);

  if (!options?.skipInitial) {
    detectActiveSession(panePid, undefined, { tmuxSession: watchedSession }).then((info) => {
      if (stopped) return;
      rememberInfo(info);
      onChange(info);
    });
  }

  return {
    stop: () => {
      stopped = true;
      clearInterval(pollTimer);
      if (watchedSession) agyHookEvents.off('session-info', handleSessionInfo);
    },
  };
};
