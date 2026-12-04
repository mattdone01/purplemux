import path from 'path';
import { createLogger } from '@/lib/logger';
import { agentDirEntries, agentStat } from '@/lib/path-validation';
import { isSubagentSessionMeta, readRolloutFirstLine } from '@/lib/providers/codex/session-meta-line';
import { failureCode } from '@/lib/transcript-source';
import type { ISessionInfo } from '@/types/timeline';
import type { IAgentSessionDetectionOptions, IAgentSessionWatchOptions, ISessionWatcher } from '@/lib/providers/types';
import { codexHookEvents } from '@/lib/providers/codex/hook-events';
import { runCodexPreflight } from '@/lib/providers/codex/preflight';
import { getProcessCwd, getProcessStartTimeMs, processState } from '@/lib/process-utils';
import { agentRunState, findAgentProcess, paneProcesses, type TAgentRunState } from '@/lib/agent-run-state';
import { agentHome } from '@/lib/homes';

const CODEX_DIR = path.join(agentHome(), '.codex');
const SESSIONS_ROOT = path.join(CODEX_DIR, 'sessions');
const PID_POLL_INTERVAL = 10_000;
const SESSION_SCAN_DAYS = 30;
const SESSION_PROCESS_GRACE_MS = 60_000;
const CODEX_SESSION_ID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const CODEX_RESUME_ARG_RE = new RegExp(
  `(?:^|\\s)(?:resume|--resume-session-id)(?:=|\\s+)["']?(${CODEX_SESSION_ID_RE})["']?(?=\\s|$)`,
  'i',
);

const log = createLogger('codex-session-detection');

const NOT_RUNNING: ISessionInfo = {
  status: 'not-running',
  sessionId: null,
  jsonlPath: null,
  pid: null,
  startedAt: null,
  cwd: null,
};

/** No codex was found and the store or the pane's processes could not be read (S5b2-2d): never "not running" or "not installed". */
const UNKNOWN: ISessionInfo = { ...NOT_RUNNING, status: 'unknown' };

/**
 * A read of the codex session store the agent side could not make (S5b2-2d): a day folder it could not list, a rollout
 * it could not stat or read. `code` is the failure's code. A lookup that rejects with it found no session it can vouch
 * for; it never answers an older session, or none, in its place.
 */
export class CodexSessionsUnreadableError extends Error {
  constructor(readonly code: string) {
    super(`codex sessions unreadable (${code})`);
    this.name = 'CodexSessionsUnreadableError';
  }
}

const unreadable = (error: unknown): CodexSessionsUnreadableError =>
  (error instanceof CodexSessionsUnreadableError ? error : new CodexSessionsUnreadableError(failureCode(error)));

const matchesCodexArgs = (args: string): boolean => args.includes('codex');

interface ICodexSessionMeta {
  sessionId: string;
  jsonlPath: string;
  /** A native subagent's rollout (its session_meta says so): never a tab's own session. */
  subagent?: boolean;
  cwd: string | null;
  startedAt: number | null;
  mtimeMs: number | null;
}

type TCodexDetectedSessionMeta = Omit<ICodexSessionMeta, 'jsonlPath'> & {
  jsonlPath: string | null;
};

interface IFindLatestCodexSessionOptions {
  sessionsRoot?: string;
  daysBack?: number;
  now?: Date;
}

const dayDirPath = (sessionsRoot: string, date: Date): string =>
  path.join(
    sessionsRoot,
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  );

/**
 * Reads a rollout found by scanning `sessionsRoot`; the read stays inside that root (S10). An absent rollout, one the
 * rule refuses, and one whose first line is no session_meta are null; one the agent side cannot read rejects.
 */
const readCodexSessionMeta = async (jsonlPath: string, sessionsRoot: string): Promise<ICodexSessionMeta | null> => {
  let read;
  try {
    read = await readRolloutFirstLine(jsonlPath, sessionsRoot);
  } catch (error) {
    throw unreadable(error);
  }
  if (read.kind !== 'read' || !read.line) return null;
  const firstLine = read.line;

  try {
    const parsed = JSON.parse(firstLine) as {
      type?: string;
      timestamp?: string;
      payload?: {
        id?: string;
        cwd?: string;
        timestamp?: string;
      };
    };
    if (parsed.type !== 'session_meta' || !parsed.payload?.id) return null;

    const startedRaw = parsed.payload.timestamp ?? parsed.timestamp;
    const startedAt = startedRaw ? new Date(startedRaw).getTime() : null;
    return {
      sessionId: parsed.payload.id,
      jsonlPath,
      subagent: isSubagentSessionMeta(firstLine),
      cwd: parsed.payload.cwd ?? null,
      startedAt: startedAt !== null && Number.isFinite(startedAt) ? startedAt : null,
      mtimeMs: null,
    };
  } catch {
    return null;
  }
};

/** The meta with its rollout's mtime, through the agent side; a stat that fails leaves the mtime null (not known). */
const withJsonlMtime = async (meta: ICodexSessionMeta): Promise<ICodexSessionMeta> => {
  try {
    const stat = await agentStat(meta.jsonlPath);
    return stat ? { ...meta, mtimeMs: stat.mtimeMs } : meta;
  } catch {
    return meta;
  }
};

/** The `.jsonl` names in one day folder, listed by the agent side: an absent folder has none; any other failure rejects. */
const rolloutNames = async (dir: string): Promise<string[]> => {
  try {
    return (await agentDirEntries(dir)).map((entry) => entry.name).filter((name) => name.endsWith('.jsonl'));
  } catch (error) {
    throw unreadable(error);
  }
};

/**
 * The latest root session (not a subagent's) whose cwd is `cwd`, by rollout mtime, newest first, through the agent side
 * (S5b2-2d). Strict: a day folder it cannot list, or a rollout newer than the match that it cannot stat or read, rejects
 * with CodexSessionsUnreadableError: that rollout may be the latest one, so no older session stands in for it.
 */
export const findLatestCodexSessionForCwdOrFail = async (
  cwd: string,
  {
    sessionsRoot = SESSIONS_ROOT,
    daysBack = SESSION_SCAN_DAYS,
    now = new Date(),
  }: IFindLatestCodexSessionOptions = {},
): Promise<ICodexSessionMeta | null> => {
  const candidates: { jsonlPath: string; mtimeMs: number }[] = [];

  for (let i = 0; i < daysBack; i++) {
    const date = new Date(now);
    date.setDate(now.getDate() - i);
    const dir = dayDirPath(sessionsRoot, date);

    const names = await rolloutNames(dir);
    await Promise.all(names.map(async (name) => {
      const jsonlPath = path.join(dir, name);
      let stat;
      try {
        stat = await agentStat(jsonlPath);
      } catch (error) {
        throw unreadable(error);
      }
      // A rollout gone while scanning, or a name that is no file, is no candidate.
      if (stat?.kind === 'file') candidates.push({ jsonlPath, mtimeMs: stat.mtimeMs });
    }));
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const candidate of candidates) {
    const meta = await readCodexSessionMeta(candidate.jsonlPath, sessionsRoot);
    // A native subagent shares its root's cwd and writes more recently: never the tab's session.
    if (meta?.cwd === cwd && !meta.subagent) return { ...meta, mtimeMs: candidate.mtimeMs };
  }

  return null;
};

/** The lenient form of a strict lookup: a store it cannot read is no session (logged). For the callers not yet moved. */
const orNull = async <T>(lookup: Promise<T | null>, what: string): Promise<T | null> => {
  try {
    return await lookup;
  } catch (error) {
    if (!(error instanceof CodexSessionsUnreadableError)) throw error;
    log.warn({ code: error.code }, `${what}: the codex sessions could not be read; answered as no session`);
    return null;
  }
};

export const findLatestCodexSessionForCwd = (
  cwd: string,
  options: IFindLatestCodexSessionOptions = {},
): Promise<ICodexSessionMeta | null> => orNull(findLatestCodexSessionForCwdOrFail(cwd, options), 'latest session for a cwd');

/**
 * The session `sessionId`, through the agent side (S5b2-2d). A session found is decisive (its rollout names the id
 * and its session_meta says it). Strict: when it is not found and a day folder or a rollout of that id could not be
 * read, it rejects with CodexSessionsUnreadableError (the first failure's code), never "not found".
 */
export const findCodexSessionByIdOrFail = async (
  sessionId: string,
  {
    sessionsRoot = SESSIONS_ROOT,
    daysBack = SESSION_SCAN_DAYS,
    now = new Date(),
  }: IFindLatestCodexSessionOptions = {},
): Promise<ICodexSessionMeta | null> => {
  let failure: CodexSessionsUnreadableError | null = null;
  for (let i = 0; i < daysBack; i++) {
    const date = new Date(now);
    date.setDate(now.getDate() - i);
    const dir = dayDirPath(sessionsRoot, date);

    let names: string[];
    try {
      names = await rolloutNames(dir);
    } catch (error) {
      failure ??= unreadable(error);
      continue;
    }

    for (const name of names.filter((n) => n.includes(sessionId))) {
      let meta: ICodexSessionMeta | null;
      try {
        meta = await readCodexSessionMeta(path.join(dir, name), sessionsRoot);
      } catch (error) {
        failure ??= unreadable(error);
        continue;
      }
      if (meta?.sessionId === sessionId) return withJsonlMtime(meta);
    }
  }

  if (failure) throw failure;
  return null;
};

export const findCodexSessionById = (
  sessionId: string,
  options: IFindLatestCodexSessionOptions = {},
): Promise<ICodexSessionMeta | null> => orNull(findCodexSessionByIdOrFail(sessionId, options), 'session by id');

const extractResumeSessionId = (args: string): string | null =>
  args.match(CODEX_RESUME_ARG_RE)?.[1] ?? null;

const isLikelySessionForProcess = async (
  pid: number,
  meta: ICodexSessionMeta,
): Promise<boolean> => {
  if (meta.startedAt === null) return false;
  const processStartedAt = await getProcessStartTimeMs(pid, { timeoutMs: 1_000 });
  if (!processStartedAt) return true;

  const earliestSessionTime = processStartedAt - SESSION_PROCESS_GRACE_MS;
  return meta.startedAt >= earliestSessionTime;
};

const toRunningSessionInfo = (
  found: { pid: number; cwd: string | null },
  meta?: TCodexDetectedSessionMeta | null,
): ISessionInfo => ({
  status: 'running',
  sessionId: meta?.sessionId ?? null,
  jsonlPath: meta?.jsonlPath ?? null,
  pid: found.pid,
  startedAt: meta?.startedAt ?? null,
  cwd: meta?.cwd ?? found.cwd,
});

export const codexRunState = async (
  panePid: number,
  preloadedChildPids?: number[],
): Promise<TAgentRunState> => agentRunState(await paneProcesses(panePid, preloadedChildPids), matchesCodexArgs);

export const detectActiveSession = async (
  panePid: number,
  preloadedChildPids?: number[],
  options: IAgentSessionDetectionOptions = {},
): Promise<ISessionInfo> => {
  // ~/.codex through the agent side (S5b2-2d): absent is not initialized (or not installed); a stat the side cannot make
  // is unknown, which the pane keeps only when no codex runs in it.
  let storeUnknown = false;
  try {
    if (await agentStat(CODEX_DIR) === null) {
      const { installed } = await runCodexPreflight();
      const status = installed ? 'not-initialized' : 'not-installed';
      return { status, sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
    }
  } catch (error) {
    log.warn({ code: failureCode(error) }, '~/.codex could not be read');
    storeUnknown = true;
  }

  // A process list or arguments that could not be read leave the pane unknown too, unless a codex is found.
  const match = await findAgentProcess(await paneProcesses(panePid, preloadedChildPids), matchesCodexArgs);
  if (match === 'unknown') return UNKNOWN;
  if (!match) return storeUnknown ? UNKNOWN : NOT_RUNNING;
  const found = { ...match, cwd: await getProcessCwd(match.pid) };

  const resumeSessionId = extractResumeSessionId(found.args);
  if (resumeSessionId) {
    // The id from the arguments stands, and no other session is looked up in its place. A rollout the side cannot read
    // is `unread`, never a session without one.
    const named = { sessionId: resumeSessionId, jsonlPath: null, cwd: found.cwd, startedAt: null, mtimeMs: null };
    try {
      return toRunningSessionInfo(found, await findCodexSessionByIdOrFail(resumeSessionId) ?? named);
    } catch (error) {
      if (!(error instanceof CodexSessionsUnreadableError)) throw error;
      return { ...toRunningSessionInfo(found, named), unread: error.code };
    }
  }

  if (options.allowCwdFallback && found.cwd) {
    // A newer rollout the side cannot read means the latest session is unknown: no session is attached.
    const meta = await findLatestCodexSessionForCwd(found.cwd);
    if (meta && await isLikelySessionForProcess(found.pid, meta)) {
      return toRunningSessionInfo(found, meta);
    }
  }

  return toRunningSessionInfo(found);
};

export const watchSessionsDir = (
  panePid: number,
  onChange: (info: ISessionInfo) => void,
  options?: IAgentSessionWatchOptions,
): ISessionWatcher => {
  let stopped = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let currentPid: number | null = null;
  let currentSessionId: string | null = null;
  let currentJsonlPath: string | null = null;
  // The caller shows a codex that runs: the last answer given, or at the start the caller's detect or an agent that the
  // client was told starts. A detection that settles that no codex runs is then the end, whatever came between: a hook
  // never takes the end away (later_watch_end_report).
  let showsRunning = options?.callerShowsRunning === true || options?.baseline?.status === 'running';
  // A hook named the session of the codex that runs. Its arguments name only the session it started with, so no
  // detection replaces the hook's session until the watch sees that codex end (a resume, then /new).
  let hookNamed = false;
  // Hooks in the order they came: a detection that started before one gives only its process (#197 r2 (4)).
  let hooks = 0;
  // The last answer, while it names a session whose rollout could not be read (#197 r1 (2)): each poll looks again.
  let unreadInfo: ISessionInfo | null = null;
  // A lookup of this watch runs: no poll starts another, so a store that hangs holds one at a time (#197 r2 (1)).
  let looking = false;
  const watchedSession = options?.tmuxSession;

  const rememberInfo = (info: ISessionInfo) => {
    if (info.pid) currentPid = info.pid;
    if (info.status !== 'running' && info.status !== 'unknown') hookNamed = false;
    currentSessionId = info.sessionId;
    currentJsonlPath = info.jsonlPath;
    unreadInfo = info.unread !== undefined && info.sessionId ? info : null;
  };

  const hasNewSessionInfo = (info: ISessionInfo): boolean =>
    info.sessionId !== currentSessionId || info.jsonlPath !== currentJsonlPath;

  const report = (info: ISessionInfo) => {
    // An unknown answer changes nothing that the caller shows.
    if (info.status !== 'unknown') showsRunning = info.status === 'running';
    onChange(info);
  };

  /** No codex runs, and the answer says so: not an answer that could not be read. */
  const settlesNone = (info: ISessionInfo): boolean => info.status !== 'running' && info.status !== 'unknown';

  /**
   * A detection that a hook came after, or that finds the codex whose session a hook named: only its process is news.
   * True when it took the detection so.
   */
  const keepsHookSession = (info: ISessionInfo, hooksBefore: number): boolean => {
    if (hooksBefore === hooks && !(hookNamed && info.status === 'running')) return false;
    if (info.status === 'running' && info.pid) currentPid = info.pid;
    return true;
  };

  const handleSessionInfo = (tmuxSession: string, info: ISessionInfo) => {
    if (stopped || !watchedSession || tmuxSession !== watchedSession) return;
    hooks += 1;
    rememberInfo(info);
    if (info.sessionId) hookNamed = true;
    report(info);
  };

  if (watchedSession) {
    codexHookEvents.on('session-info', handleSessionInfo);
  }

  /** The session of the codex that runs: its first detection, its unread rollout again, or a session it had not yet. */
  const look = async () => {
    const unread = unreadInfo;
    const hooksBefore = hooks;
    if (!currentPid) {
      const info = await detectActiveSession(panePid);
      // An answer that could not be read changes nothing that the watch remembers (#214 r1 (1)).
      if (stopped || info.status === 'unknown' || keepsHookSession(info, hooksBefore)) return;
      const settlesEnd = showsRunning && settlesNone(info);
      rememberInfo(info);
      if (info.sessionId || info.jsonlPath || settlesEnd) report(info);
    } else if (unread?.sessionId) {
      const meta = await findCodexSessionByIdOrFail(unread.sessionId).catch(() => 'unread' as const);
      // Still unread, or a hook or another poll answered meanwhile.
      if (stopped || meta === 'unread' || unreadInfo !== unread) return;
      const info: ISessionInfo = { ...unread, jsonlPath: meta?.jsonlPath ?? null, startedAt: meta?.startedAt ?? null, cwd: meta?.cwd ?? unread.cwd };
      delete info.unread;
      rememberInfo(info);
      report(info);
    } else if (!currentSessionId && !currentJsonlPath) {
      const info = await detectActiveSession(panePid);
      if (stopped || keepsHookSession(info, hooksBefore) || !hasNewSessionInfo(info)) return;
      rememberInfo(info);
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
        // The codex whose session a hook named has ended.
        currentPid = null;
        hookNamed = false;
        const hooksBefore = hooks;
        const info = await detectActiveSession(panePid);
        // A hook came meanwhile, or a later poll reported the end.
        if (stopped || keepsHookSession(info, hooksBefore) || (settlesNone(info) && !showsRunning)) return;
        rememberInfo(info);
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
    }
  };

  pollTimer = setInterval(poll, PID_POLL_INTERVAL);

  if (!options?.skipInitial) {
    detectActiveSession(panePid).then((info) => {
      if (stopped || keepsHookSession(info, 0)) return;
      rememberInfo(info);
      report(info);
    });
  }

  return {
    stop: () => {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (watchedSession) {
        codexHookEvents.off('session-info', handleSessionInfo);
      }
    },
  };
};
