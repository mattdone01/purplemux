import { agentSide } from '@/lib/agent-side';
import path from 'path';
import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import type { IAgentWatch } from '@/lib/agent-side/types';
import type { ISessionInfo } from '@/types/timeline';
import type { ISessionWatcher } from '@/lib/providers/types';
import { getShellPath } from '@/lib/preflight';
import { listWorkspaceClaudeHomesOrFail } from '@/lib/workspace-home';
import {
  getProcessArgs,
  getProcessCwd,
  processState,
  readChildPids,
} from '@/lib/process-utils';
import { agentRunState, paneProcesses, type TAgentRunState } from '@/lib/agent-run-state';
import { agentHome } from '@/lib/homes';
import { agentDirEntries, agentFileSource, agentStat, transcriptPresence } from '@/lib/path-validation';
import { readTranscript, transcriptText } from '@/lib/transcript-source';

const execFile = promisify(execFileCb);

const CLAUDE_DIR = path.join(agentHome(), '.claude');
const CLAUDE_KNOWN_PATHS = [path.join(agentHome(), '.local', 'bin', 'claude')];
const PID_POLL_INTERVAL = 10_000;
const SESSION_DIR_DEBOUNCE = 200;
const WATCH_SYNC_INTERVAL = 60_000;

// A pane launched with a workspace CLAUDE_CONFIG_DIR (src/lib/tmux.ts) writes
// its session pid file and transcripts into that workspace's claude-home; a
// pane launched unscoped writes into ~/.claude. Session pid files name their
// process, so scanning every home and matching on pid cannot attribute a
// session to the wrong pane.
// S5b2-2d: `complete` is false when the agent side could not list the workspace homes. ~/.claude is still scanned, and
// a pane with no session found there is unknown, never not running (#188 r1 (2)).
const candidateClaudeHomes = async (): Promise<{ homes: string[]; complete: boolean }> => {
  try {
    return { homes: [CLAUDE_DIR, ...(await listWorkspaceClaudeHomesOrFail())], complete: true };
  } catch {
    return { homes: [CLAUDE_DIR], complete: false };
  }
};

interface IPidFileData {
  pid: number;
  sessionId: string;
  cwd: string;
  startedAt: number;
}

const MAX_SANITIZED_LENGTH = 200;

const simpleHash = (str: string): string => {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
};

export const toClaudeProjectName = (dirPath: string): string => {
  const sanitized = dirPath.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= MAX_SANITIZED_LENGTH) {
    return sanitized;
  }
  const hash = simpleHash(dirPath);
  return `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${hash}`;
};

/**
 * S5b2-2d: a read the agent side cannot make. The session state it would decide is unknown, never not running, and
 * nothing is removed on its account.
 */
const UNREADABLE = 'unreadable' as const;

const getClaudeSessionFromArgs = async (
  childPids: number[],
): Promise<{ pid: number; sessionId: string; cwd: string | null } | null | typeof UNREADABLE> => {
  let unreadable = false;
  for (const pid of childPids) {
    const args = await getProcessArgs(pid);
    if (args === null && await processState(pid) !== 'gone') unreadable = true;
    if (!args) continue;
    const match = args.match(/claude\s+--resume\s+([0-9a-f-]{36})/);
    if (match) {
      const cwd = await getProcessCwd(pid);
      return { pid, sessionId: match[1], cwd };
    }
  }
  return unreadable ? UNREADABLE : null;
};

const UNKNOWN_SESSION: ISessionInfo = { status: 'unknown', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };

/** A session pid file, read through the agent side: null when it is absent or is no pid file. */
const readPidFile = async (filePath: string): Promise<IPidFileData | null | typeof UNREADABLE> => {
  let read;
  try {
    read = await readTranscript(agentFileSource(filePath, { home: true }), transcriptText);
  } catch {
    return UNREADABLE;
  }
  if (read.kind === 'absent') return null;
  if (read.kind === 'unreadable') return UNREADABLE;
  try {
    const data = JSON.parse(read.value);
    if (!data?.pid || !data.sessionId) return null;
    return data as IPidFileData;
  } catch {
    return null;
  }
};

const findJsonlPath = async (projectDir: string, sessionId: string): Promise<string | null | typeof UNREADABLE> => {
  const jsonlPath = path.join(projectDir, `${sessionId}.jsonl`);
  const presence = await transcriptPresence(jsonlPath);
  if (presence === 'unreadable') return UNREADABLE;
  return presence === 'present' ? jsonlPath : null;
};

/** Whether an agent-home path is there, by a stat through the agent side; UNREADABLE when the side cannot tell. */
const agentPathExists = async (file: string): Promise<boolean | typeof UNREADABLE> => {
  try {
    return (await agentStat(file)) !== null;
  } catch {
    return UNREADABLE;
  }
};

const isClaudeInstalled = async (): Promise<boolean | typeof UNREADABLE> => {
  try {
    await execFile('claude', ['--version'], { timeout: 5000, env: { PATH: await getShellPath() } });
    return true;
  } catch {
    let unreadable = false;
    for (const p of CLAUDE_KNOWN_PATHS) {
      const exists = await agentPathExists(p);
      if (exists === true) return true;
      if (exists === UNREADABLE) unreadable = true;
    }
    return unreadable ? UNREADABLE : false;
  }
};

export const claudeRunState = async (panePid: number, preloadedChildPids?: number[]): Promise<TAgentRunState> => {
  const direct = preloadedChildPids ?? await readChildPids(panePid);
  return agentRunState({ pids: direct ?? [], complete: direct !== null }, (args) => args.includes('claude'));
};

export const isClaudeRunning = async (panePid: number, preloadedChildPids?: number[]): Promise<boolean> =>
  await claudeRunState(panePid, preloadedChildPids) === 'running';

/**
 * The session of one claude-home whose pid file names a process of the pane. UNREADABLE when none was found but a
 * listing, a pid file, a process's args or the transcript could not be read: the pane's session is then unknown.
 */
const findSessionInHome = async (
  home: string,
  childPidSet: Set<number>,
): Promise<ISessionInfo | null | typeof UNREADABLE> => {
  const sessionsDir = path.join(home, 'sessions');
  const projectsDir = path.join(home, 'projects');

  let pidFiles: string[];
  try {
    pidFiles = (await agentDirEntries(sessionsDir)).map((entry) => entry.name);
  } catch {
    return UNREADABLE;
  }

  let unreadable = false;
  for (const file of pidFiles.filter((f) => f.endsWith('.json'))) {
    const data = await readPidFile(path.join(sessionsDir, file));
    if (data === UNREADABLE) {
      unreadable = true;
      continue;
    }
    if (!data) continue;
    if (!childPidSet.has(data.pid)) continue;

    const processArgs = await getProcessArgs(data.pid);
    // No args read: only a process known to be gone leaves a stale pid file. Otherwise the process is unknown, and its
    // pid file stays (S5b2-2d, #188 r1 (5)).
    if (processArgs === null && await processState(data.pid) !== 'gone') {
      unreadable = true;
      continue;
    }
    if (!processArgs?.includes('claude')) {
      await agentSide().files.rm(path.join(sessionsDir, file)).catch(() => {});
      continue;
    }

    const projectDir = path.join(projectsDir, toClaudeProjectName(data.cwd));
    let jsonlPath = await findJsonlPath(projectDir, data.sessionId);
    let effectiveSessionId = data.sessionId;

    if (!jsonlPath) {
      const resumeMatch = processArgs.match(/--resume\s+([0-9a-f-]{36})/);
      if (resumeMatch) {
        const resumeJsonlPath = await findJsonlPath(projectDir, resumeMatch[1]);
        if (resumeJsonlPath) {
          jsonlPath = resumeJsonlPath;
          effectiveSessionId = resumeMatch[1];
        }
      }
    }
    if (jsonlPath === UNREADABLE) return UNREADABLE;

    return {
      status: 'running',
      sessionId: effectiveSessionId,
      jsonlPath,
      pid: data.pid,
      startedAt: data.startedAt,
      cwd: data.cwd,
    };
  }

  return unreadable ? UNREADABLE : null;
};

/**
 * The pane's claude session. S5b2-2d: every read goes through the agent side, and a read it cannot make gives
 * `unknown`, never `not-running` (or `not-installed`), unless the process args alone name the session.
 */
export const detectActiveSession = async (panePid: number, preloadedChildPids?: number[]): Promise<ISessionInfo> => {
  const claudeDir = await agentPathExists(CLAUDE_DIR);
  if (claudeDir === UNREADABLE) return UNKNOWN_SESSION;
  if (!claudeDir) {
    const installed = await isClaudeInstalled();
    if (installed === UNREADABLE) return UNKNOWN_SESSION;
    const status = installed ? 'not-initialized' : 'not-installed';
    return { status, sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
  }

  // Claude CLI may spawn a child process (e.g. for --resume), so the session
  // PID file can belong to a grandchild of the pane. Include one extra level.
  const { pids: allPids, complete: allListed } = await paneProcesses(panePid, preloadedChildPids);

  if (allPids.length === 0 && allListed) {
    return { status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
  }

  const childPidSet = new Set(allPids);

  const { homes, complete } = await candidateClaudeHomes();
  let unreadable = !complete || !allListed;
  for (const home of homes) {
    const info = await findSessionInHome(home, childPidSet);
    if (info === UNREADABLE) unreadable = true;
    else if (info) return info;
  }

  const fromArgs = await getClaudeSessionFromArgs(allPids);
  if (fromArgs === UNREADABLE) return UNKNOWN_SESSION;
  if (fromArgs?.cwd) {
    const projectName = toClaudeProjectName(fromArgs.cwd);
    let jsonlPath: string | null = null;
    for (const home of homes) {
      const found = await findJsonlPath(path.join(home, 'projects', projectName), fromArgs.sessionId);
      if (found === UNREADABLE) return UNKNOWN_SESSION;
      jsonlPath = found;
      if (jsonlPath) break;
    }
    return {
      status: 'running',
      sessionId: fromArgs.sessionId,
      jsonlPath,
      pid: fromArgs.pid,
      startedAt: null,
      cwd: fromArgs.cwd,
    };
  }

  if (unreadable) return UNKNOWN_SESSION;
  return { status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
};

/** Whether two detects name the same session state: the status, the session, its transcript and its process. */
const sameSession = (a: ISessionInfo, b: ISessionInfo): boolean =>
  a.status === b.status && a.sessionId === b.sessionId && a.jsonlPath === b.jsonlPath && a.pid === b.pid;

export const watchSessionsDir = (
  panePid: number,
  onChange: (info: ISessionInfo) => void,
  options?: { skipInitial?: boolean; baseline?: ISessionInfo },
): ISessionWatcher => {
  const watchers = new Map<string, IAgentWatch>();
  let pidPollTimer: ReturnType<typeof setInterval> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  let currentPid: number | null = null;
  let stopped = false;
  let firstSync = true;
  // What the caller already knows (r3 1): its own detect, or the initial detect this watcher reports. Without either,
  // the first sync takes one just before it arms.
  const initialDetect = options?.skipInitial ? null : detectActiveSession(panePid);
  let baseline: Promise<ISessionInfo> | null = options?.baseline ? Promise.resolve(options.baseline) : initialDetect;

  const pollPid = async () => {
    const pid = currentPid;
    if (stopped || !pid) return;
    // Only a process known to be gone has ended, and its end is reported once the pane's session is known (S5b2-2d):
    // until then the pid stays, and the next poll asks again.
    if (await processState(pid) !== 'gone') return;
    const info = await detectActiveSession(panePid);
    if (stopped || currentPid !== pid || info.status === 'unknown') return;
    currentPid = null;
    onChange(info);
  };

  const handleSessionDirChange = () => {
    if (stopped) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      if (stopped) return;
      const info = await detectActiveSession(panePid);
      if (info.pid) currentPid = info.pid;
      onChange(info);
    }, SESSION_DIR_DEBOUNCE);
  };

  // A dir the agent side cannot stat keeps its watch: only a dir that is not there loses it (S5b2-2d).
  const dirExists = async (dir: string) => (await agentPathExists(dir)) !== false;

  // Sessions dirs can appear after the watch starts (the first claude run
  // creates ~/.claude/sessions, a repointed workspace recreates its
  // claude-home), so watches are reconciled periodically instead of being
  // established once. A dir that gains its watch may already contain the
  // session file (written before the watch armed), hence the re-detect after
  // adding (r2 B). On the first sync that detect is reported only when it
  // differs from the baseline, the state the caller already holds (r3 1).
  const syncWatchers = async () => {
    if (stopped) return;
    const first = firstSync;
    firstSync = false;
    const { homes, complete } = await candidateClaudeHomes();
    const dirs = homes.map((home) => path.join(home, 'sessions'));
    const wanted = new Set(dirs);

    for (const [dir, watcher] of watchers) {
      // A listing that failed names no workspace home: each one keeps its watch until a listing says it is gone.
      if ((wanted.has(dir) || !complete) && await dirExists(dir)) continue;
      watcher.close();
      watchers.delete(dir);
    }

    if (stopped) return;
    // S5b2: each watch goes through the agent side. The map holds a handle from the call on, so a sync that overlaps
    // this one does not arm the same dir twice. A refused or lost watch leaves the map; the next sync retries.
    if (first && !baseline) baseline = Promise.resolve(await detectActiveSession(panePid));
    if (stopped) return;
    const arming: Promise<boolean>[] = [];
    for (const dir of dirs) {
      if (watchers.has(dir)) continue;
      const handle: IAgentWatch = agentSide().watch({ path: dir, kind: 'dir' }, {
        onChange: handleSessionDirChange,
        onLost: () => {
          if (watchers.get(dir) === handle) watchers.delete(dir);
        },
      });
      watchers.set(dir, handle);
      arming.push(handle.ready.then(() => true, () => {
        if (watchers.get(dir) === handle) watchers.delete(dir);
        return false;
      }));
    }
    const added = (await Promise.all(arming)).some(Boolean);
    if (!added || stopped) return;
    if (!first || !baseline) {
      handleSessionDirChange();
      return;
    }
    const [before, after] = await Promise.all([baseline, detectActiveSession(panePid)]);
    if (stopped || sameSession(before, after)) return;
    if (after.pid) currentPid = after.pid;
    onChange(after);
  };

  void syncWatchers();
  syncTimer = setInterval(() => void syncWatchers(), WATCH_SYNC_INTERVAL);
  pidPollTimer = setInterval(pollPid, PID_POLL_INTERVAL);

  if (initialDetect) {
    initialDetect.then((info) => {
      if (stopped) return;
      if (info.pid) currentPid = info.pid;
      onChange(info);
    });
  }

  return {
    stop: () => {
      stopped = true;
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      if (pidPollTimer) clearInterval(pidPollTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (syncTimer) clearInterval(syncTimer);
    },
  };
};
