import path from 'path';
import { listGrokHomes, listGrokHomesOrFail, workspaceIdForGrokHome } from '@/lib/grok-home';
import { createLogger } from '@/lib/logger';
import { agentDirEntries, agentFileSource, agentStat } from '@/lib/path-validation';
import { failureCode, isAbsentRead, transcriptText } from '@/lib/transcript-source';
import {
  GROK_ACTIVE_SESSIONS_FILENAME,
  GROK_CWD_MARKER_FILENAME,
  GROK_SIGNALS_FILENAME,
  GROK_SUMMARY_FILENAME,
  GROK_UPDATES_FILENAME,
  grokSessionsRoot,
} from '@/lib/providers/grok/paths';

/** Grok mints UUIDv7 ids, and an ACP client may supply its own UUID with `-s`. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isValidGrokSessionId = (id: unknown): id is string =>
  typeof id === 'string' && UUID_RE.test(id);

export interface IGrokSessionSummary {
  sessionId: string;
  cwd: string | null;
  title: string | null;
  model: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  messageCount: number;
}

export interface IGrokSessionRef {
  sessionId: string;
  home: string;
  /** null for the unscoped `~/.grok`; the owning workspace otherwise. */
  workspaceId: string | null;
  sessionDir: string;
  jsonlPath: string;
  cwd: string | null;
  lastActivityMs: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value ? value : null;

/**
 * A file's text, read through the agent side (S5b2-2c); null when the file is absent. Any other failure rejects: an
 * unreadable file is never read as an absent one.
 */
const readText = async (file: string): Promise<string | null> => {
  const source = agentFileSource(file);
  try {
    return await transcriptText(source);
  } catch (error) {
    if (isAbsentRead(source, error)) return null;
    throw error;
  }
};

/** A JSON file's value; null when it is absent or malformed. An unreadable file rejects. */
const readJson = async (file: string): Promise<unknown> => {
  const text = await readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/**
 * `summary.json` is the session's index entry (`17-sessions.md`, "Session
 * Metadata"): `info.id`, `info.cwd`, timestamps, counts and the model. Null when
 * it is absent or malformed; an unreadable summary rejects.
 */
export const readGrokSummary = async (sessionDir: string): Promise<IGrokSessionSummary | null> => {
  const parsed = await readJson(path.join(sessionDir, GROK_SUMMARY_FILENAME));
  if (!isRecord(parsed)) return null;
  const info = isRecord(parsed.info) ? parsed.info : {};
  const sessionId = asString(info.id) ?? path.basename(sessionDir);

  return {
    sessionId,
    cwd: asString(info.cwd),
    title: asString(parsed.generated_title) ?? asString(parsed.session_summary),
    model: asString(parsed.current_model_id),
    createdAt: asString(parsed.created_at),
    updatedAt: asString(parsed.last_active_at) ?? asString(parsed.updated_at),
    messageCount: typeof parsed.num_messages === 'number' ? parsed.num_messages : 0,
  };
};

export interface IGrokSignals {
  turnCount: number;
  userMessageCount: number;
  assistantMessageCount: number;
  toolCallCount: number;
  toolsUsed: string[];
  primaryModelId: string | null;
}

export const readGrokSignals = async (sessionDir: string): Promise<IGrokSignals | null> => {
  const parsed = await readJson(path.join(sessionDir, GROK_SIGNALS_FILENAME));
  if (!isRecord(parsed)) return null;
  const count = (key: string): number => (typeof parsed[key] === 'number' ? parsed[key] as number : 0);
  return {
    turnCount: count('turnCount'),
    userMessageCount: count('userMessageCount'),
    assistantMessageCount: count('assistantMessageCount'),
    toolCallCount: count('toolCallCount'),
    toolsUsed: Array.isArray(parsed.toolsUsed)
      ? parsed.toolsUsed.filter((tool): tool is string => typeof tool === 'string')
      : [],
    primaryModelId: asString(parsed.primaryModelId),
  };
};

/**
 * The working directory a session group is named after.
 *
 * Grok URL-encodes the cwd into the group's directory name, and falls back to a
 * slug plus a hash — with the real path in a `.cwd` file — when that name would
 * exceed 255 bytes (`17-sessions.md`, "Storage Layout"). purplemux never
 * reconstructs the name: it reads the group's own record, so a change to the
 * encoding cannot silently unbind a tab from its transcript.
 */
export const readGrokGroupCwd = async (groupDir: string): Promise<string | null> => {
  let marker: string | null;
  try {
    marker = await readText(path.join(groupDir, GROK_CWD_MARKER_FILENAME));
  } catch {
    // An unreadable marker leaves the cwd unknown: the group name may be a slug, never a cwd to trust.
    return null;
  }
  if (marker?.trim()) return marker.trim();
  try {
    return decodeURIComponent(path.basename(groupDir));
  } catch {
    return null;
  }
};

/** The folders in `dir`, listed by the agent side: none when `dir` is absent; any other failure rejects. */
const listDirs = async (dir: string): Promise<string[]> =>
  (await agentDirEntries(dir)).filter((entry) => entry.kind === 'dir').map((entry) => entry.name);

const toRef = async (
  home: string,
  groupDir: string,
  groupCwd: string | null,
  sessionId: string,
): Promise<IGrokSessionRef | null> => {
  const sessionDir = path.join(groupDir, sessionId);
  const jsonlPath = path.join(sessionDir, GROK_UPDATES_FILENAME);
  // A session with no transcript yet is not listed; a stat the agent side cannot make rejects.
  const stat = await agentStat(jsonlPath);
  if (stat === null) return null;
  const lastActivityMs = stat.mtimeMs;
  // The group name is the cheap answer; `summary.json` is the authoritative one
  // and is only read when the group could not name its own directory. An
  // unreadable summary leaves the cwd unknown.
  const cwd = groupCwd ?? (await readGrokSummary(sessionDir).catch(() => null))?.cwd ?? null;
  return {
    sessionId,
    home,
    workspaceId: workspaceIdForGrokHome(home),
    sessionDir,
    jsonlPath,
    cwd,
    lastActivityMs,
  };
};

/** Every session under one grok home, newest first. */
export const listGrokSessionsInHome = async (home: string): Promise<IGrokSessionRef[]> => {
  const root = grokSessionsRoot(home);
  const groups = await listDirs(root);

  const perGroup = await Promise.all(groups.map(async (group) => {
    const groupDir = path.join(root, group);
    const groupCwd = await readGrokGroupCwd(groupDir);
    const sessionIds = (await listDirs(groupDir)).filter(isValidGrokSessionId);
    const refs = await Promise.all(sessionIds.map((id) => toRef(home, groupDir, groupCwd, id)));
    return refs.filter((ref): ref is IGrokSessionRef => ref !== null);
  }));

  return perGroup.flat().sort((a, b) => b.lastActivityMs - a.lastActivityMs);
};

/** Every session across the unscoped home and every workspace home, newest first. */
export const listAllGrokSessions = async (): Promise<IGrokSessionRef[]> => {
  const homes = await listGrokHomesOrFail();
  const perHome = await Promise.all(homes.map(listGrokSessionsInHome));
  return perHome.flat().sort((a, b) => b.lastActivityMs - a.lastActivityMs);
};

const log = createLogger('grok-session-store');

/**
 * The sessions of one home for a lookup by id, cwd or pid (S5b2-2c): a home the agent side cannot list is logged and
 * gives no match, as a failed listing did before. Only the full listing (`listAllGrokSessions`) rejects.
 */
const sessionsForLookup = async (home: string): Promise<IGrokSessionRef[]> => {
  try {
    return await listGrokSessionsInHome(home);
  } catch (err) {
    log.warn({ err, home }, 'grok sessions unreadable: no match in this home');
    return [];
  }
};

export const findGrokSessionById = async (sessionId: string): Promise<IGrokSessionRef | null> => {
  if (!isValidGrokSessionId(sessionId)) return null;
  for (const home of await listGrokHomes()) {
    const found = (await sessionsForLookup(home)).find((ref) => ref.sessionId === sessionId);
    if (found) return found;
  }
  return null;
};

/**
 * The homes a lookup can search, and why another may be missing (#197 r1 (1)): a workspace the agent side cannot read
 * hides no other home, and its failure counts only when the homes listed here do not have the session.
 */
const homesForLookup = async (): Promise<{ homes: string[]; failures: unknown[] }> => {
  try {
    return { homes: await listGrokHomesOrFail(), failures: [] };
  } catch (error) {
    return { homes: await listGrokHomes(), failures: [error] };
  }
};

/**
 * `findGrokSessionById` for a caller that must tell not found from unknown (S5b2-2d: the session-key resolver, the
 * detection): a session found in any home is decisive; without one, a home or a session folder the agent side cannot
 * read rejects, never no match.
 */
export const findGrokSessionByIdOrFail = async (sessionId: string): Promise<IGrokSessionRef | null> => {
  if (!isValidGrokSessionId(sessionId)) return null;
  const { homes, failures } = await homesForLookup();
  for (const home of homes) {
    const refs = await listGrokSessionsInHome(home).catch((error: unknown) => {
      failures.push(error);
      return [];
    });
    const found = refs.find((ref) => ref.sessionId === sessionId);
    if (found) return found;
  }
  if (failures.length > 0) throw failures[0];
  return null;
};

/** The newest session grok recorded for `cwd`, in `home` when one is named. */
export const findLatestGrokSessionForCwd = async (
  cwd: string,
  home?: string,
): Promise<IGrokSessionRef | null> => {
  const homes = home ? [home] : await listGrokHomes();
  const resolved = path.resolve(cwd);
  for (const candidate of homes) {
    const match = (await sessionsForLookup(candidate))
      .find((ref) => ref.cwd !== null && path.resolve(ref.cwd) === resolved);
    if (match) return match;
  }
  return null;
};

export interface IGrokActiveSession {
  sessionId: string;
  pid: number;
  cwd: string | null;
}

const parseActiveSessions = (parsed: unknown): IGrokActiveSession[] => {
  if (!Array.isArray(parsed)) return [];
  const out: IGrokActiveSession[] = [];
  for (const row of parsed) {
    if (!isRecord(row)) continue;
    const sessionId = asString(row.session_id);
    const pid = row.pid;
    if (!sessionId || !isValidGrokSessionId(sessionId) || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
      continue;
    }
    out.push({ sessionId, pid, cwd: asString(row.cwd) });
  }
  return out;
};

const readActiveSessions = async (home: string): Promise<IGrokActiveSession[]> =>
  parseActiveSessions(await readJson(path.join(home, GROK_ACTIVE_SESSIONS_FILENAME)));

/**
 * Bind a grok process to its own session via `$GROK_HOME/active_sessions.json`.
 * Newest-session-for-cwd is not a substitute: two grok tabs in one workspace
 * share a cwd, and that heuristic attaches the tab without `--session-id` to
 * the neighbour's live conversation. `unread` is the code of a read the agent side could not make (S5b2-2d): of the
 * session's folder, or, with a null `sessionId`, of a home's active sessions when no other home names the pid.
 */
export const findGrokSessionByPid = async (
  pid: number,
  home?: string,
): Promise<{ sessionId: string | null; ref: IGrokSessionRef | null; unread?: string } | null> => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const { homes, failures } = home ? { homes: [home], failures: [] } : await homesForLookup();
  let unread = failures.length > 0 ? failureCode(failures[0]) : undefined;
  for (const candidate of homes) {
    const active = await readActiveSessions(candidate).catch((err: unknown) => {
      log.warn({ err, home: candidate }, 'grok active sessions unreadable: no match in this home');
      unread ??= failureCode(err);
      return [];
    });
    const entry = active.find((row) => row.pid === pid);
    if (!entry) continue;
    try {
      const ref = (await listGrokSessionsInHome(candidate)).find((row) => row.sessionId === entry.sessionId) ?? null;
      return { sessionId: entry.sessionId, ref };
    } catch (err) {
      log.warn({ err, home: candidate }, 'grok sessions unreadable: the transcript of a running session is unknown');
      return { sessionId: entry.sessionId, ref: null, unread: failureCode(err) };
    }
  }
  return unread === undefined ? null : { sessionId: null, ref: null, unread };
};
