import Database from 'better-sqlite3';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  AGY_BRAIN_DIR,
  AGY_SUMMARIES_DB_PATH,
  agyTranscriptPath,
} from '@/lib/providers/agy/paths';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESENCE_LOCK_RE = /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;

const gAgyIdle = globalThis as unknown as { __ptAgyStopFullyIdle?: Map<string, boolean> };
if (!gAgyIdle.__ptAgyStopFullyIdle) gAgyIdle.__ptAgyStopFullyIdle = new Map();
const stopFullyIdleMap = gAgyIdle.__ptAgyStopFullyIdle;

export const recordAgyStopFullyIdle = (sessionId: string | null | undefined, fullyIdle: boolean | null): void => {
  if (!sessionId || !isValidAgySessionId(sessionId)) return;
  const key = sessionId.toLowerCase();
  if (fullyIdle === null) stopFullyIdleMap.delete(key);
  else stopFullyIdleMap.set(key, fullyIdle);
};

export const isValidAgySessionId = (id: unknown): id is string =>
  typeof id === 'string' && UUID_RE.test(id);

export interface IAgySessionSummary {
  sessionId: string;
  cwd: string | null;
  title: string | null;
  model: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  messageCount: number;
  notFullyIdle: boolean;
}

export interface IAgySessionRef {
  sessionId: string;
  jsonlPath: string;
  cwd: string | null;
  lastActivityMs: number;
}

interface IDbSummaryRow {
  conversation_id: string;
  title: string;
  preview: string;
  step_count: number;
  last_modified_time: string;
  workspace_uris: string;
  parent_conversation_id: string;
  nesting_depth: number;
  not_fully_idle: number;
  last_user_input_time: string;
}

const decodeWorkspaceCwd = (workspaceUrisJson: string | null | undefined): string | null => {
  if (!workspaceUrisJson) return null;
  try {
    const parsed = JSON.parse(workspaceUrisJson) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const item of parsed) {
      if (typeof item !== 'string' || !item) continue;
      if (item.startsWith('file://')) {
        try {
          return fileURLToPath(item);
        } catch {
          continue;
        }
      }
      if (path.isAbsolute(item)) return item;
    }
  } catch {
    return null;
  }
  return null;
};

const querySummariesDb = <T>(
  dbPath: string,
  run: (db: Database.Database) => T,
): T | null => {
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    return run(db);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors on readonly handle
    }
  }
};

export const isAgySubagentConversation = (
  sessionId: string,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): boolean => {
  if (!isValidAgySessionId(sessionId)) return false;
  const result = querySummariesDb(dbPath, (db) => {
    const row = db
      .prepare('SELECT parent_conversation_id, nesting_depth FROM conversation_summaries WHERE conversation_id = ?')
      .get(sessionId) as { parent_conversation_id?: string; nesting_depth?: number } | undefined;
    if (!row) return false;
    return Boolean((row.nesting_depth ?? 0) > 0 || (row.parent_conversation_id && row.parent_conversation_id !== ''));
  });
  return result ?? false;
};

export const isAgyNotFullyIdle = (
  sessionId: string,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): boolean => {
  if (!isValidAgySessionId(sessionId)) return false;
  const key = sessionId.toLowerCase();
  const hookOverride = stopFullyIdleMap.get(key);
  const result = querySummariesDb(dbPath, (db) => {
    const row = db
      .prepare('SELECT status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ?')
      .get(sessionId) as { status?: string; not_fully_idle?: number | boolean } | undefined;
    if (!row) return hookOverride === undefined ? false : !hookOverride;
    // During the Stop hook callback, agy has not yet flipped status from RUNNING to IDLE in SQLite,
    // so the Stop hook's own `fullyIdle` boolean is authoritative for that transition.
    if (row.status === 'CASCADE_RUN_STATUS_RUNNING' && hookOverride !== undefined) {
      return !hookOverride;
    }
    return Boolean(row.not_fully_idle);
  });
  if (result !== null) return result;
  return hookOverride === undefined ? false : !hookOverride;
};

export const readAgySummary = async (
  sessionId: string,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): Promise<IAgySessionSummary | null> => {
  if (!isValidAgySessionId(sessionId)) return null;
  const row = querySummariesDb(dbPath, (db) =>
    db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, parent_conversation_id, nesting_depth, not_fully_idle, last_user_input_time
           FROM conversation_summaries
          WHERE conversation_id = ?`,
      )
      .get(sessionId) as IDbSummaryRow | undefined,
  );
  if (!row) return null;
  return {
    sessionId: row.conversation_id,
    cwd: decodeWorkspaceCwd(row.workspace_uris),
    title: row.title?.trim() || row.preview?.trim() || null,
    model: null,
    createdAt: row.last_user_input_time || row.last_modified_time || null,
    updatedAt: row.last_modified_time || null,
    messageCount: typeof row.step_count === 'number' ? row.step_count : 0,
    notFullyIdle: Boolean(row.not_fully_idle),
  };
};

export const listAllAgySessions = async (
  brainDir: string = AGY_BRAIN_DIR,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): Promise<IAgySessionRef[]> => {
  const cwdBySession = new Map<string, string | null>();
  const subagentIds = new Set<string>();

  querySummariesDb(dbPath, (db) => {
    const rows = db
      .prepare(
        'SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries',
      )
      .all() as Array<{
      conversation_id: string;
      workspace_uris: string;
      parent_conversation_id: string;
      nesting_depth: number;
    }>;
    for (const row of rows) {
      if ((row.nesting_depth ?? 0) > 0 || (row.parent_conversation_id && row.parent_conversation_id !== '')) {
        subagentIds.add(row.conversation_id);
        continue;
      }
      cwdBySession.set(row.conversation_id, decodeWorkspaceCwd(row.workspace_uris));
    }
  });

  let dirs: string[] = [];
  try {
    const entries = await fs.readdir(brainDir, { withFileTypes: true });
    dirs = entries.filter((e) => e.isDirectory() && isValidAgySessionId(e.name)).map((e) => e.name);
  } catch {
    return [];
  }

  const refs = await Promise.all(
    dirs.map(async (sessionId): Promise<IAgySessionRef | null> => {
      if (subagentIds.has(sessionId)) return null;
      const jsonlPath = agyTranscriptPath(sessionId, brainDir);
      try {
        const stat = await fs.stat(jsonlPath);
        return {
          sessionId,
          jsonlPath,
          cwd: cwdBySession.get(sessionId) ?? null,
          lastActivityMs: stat.mtimeMs,
        };
      } catch {
        return null;
      }
    }),
  );

  return refs
    .filter((ref): ref is IAgySessionRef => ref !== null)
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs);
};

export const findAgySessionById = async (
  sessionId: string,
  brainDir: string = AGY_BRAIN_DIR,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): Promise<IAgySessionRef | null> => {
  if (!isValidAgySessionId(sessionId)) return null;
  if (isAgySubagentConversation(sessionId, dbPath)) return null;
  const jsonlPath = agyTranscriptPath(sessionId, brainDir);
  try {
    const stat = await fs.stat(jsonlPath);
    const summary = await readAgySummary(sessionId, dbPath);
    return {
      sessionId,
      jsonlPath,
      cwd: summary?.cwd ?? null,
      lastActivityMs: stat.mtimeMs,
    };
  } catch {
    return null;
  }
};

/**
 * `agy` holds an open file descriptor on `~/.gemini/antigravity-cli/presence/<uuid>.lock`
 * exclusively for its top-level conversation (never for child subagents). Reading `/proc/<pid>/fd`
 * binds fresh tabs that were launched without `--resume` without touching any cwd heuristic.
 */
export const findAgySessionByPid = async (
  pid: number,
  procRoot = '/proc',
): Promise<{ sessionId: string; ref: IAgySessionRef | null } | null> => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const fdDir = path.join(procRoot, String(pid), 'fd');
  let entries: string[];
  try {
    entries = await fs.readdir(fdDir);
  } catch {
    return null;
  }

  for (const fd of entries) {
    const target = await fs.readlink(path.join(fdDir, fd)).catch(() => null);
    if (!target) continue;
    const match = target.match(PRESENCE_LOCK_RE);
    if (!match) continue;
    const sessionId = match[1].toLowerCase();
    const ref = await findAgySessionById(sessionId);
    return { sessionId, ref };
  }
  return null;
};
