import { execFile as execFileCb } from '@/lib/child-process';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { agentSide } from '@/lib/agent-side';
import { agentDirEntries, agentStat } from '@/lib/path-validation';
import {
  AGY_BRAIN_DIR,
  AGY_SUMMARIES_DB_PATH,
  agyTranscriptPath,
} from '@/lib/providers/agy/paths';

const execFile = promisify(execFileCb);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRESENCE_LOCK_RE = /\/presence\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.lock$/i;
const SUMMARIES_TIMEOUT_MS = 3000;
const FD_READLINK_TIMEOUT_MS = 2000;

const SUMMARIES_PY = [
  'import json, sqlite3, sys, urllib.parse',
  'p = sys.argv[1]',
  'uri = "file:" + urllib.parse.quote(p, safe="/:") + "?mode=ro"',
  'con = sqlite3.connect(uri, uri=True, timeout=1.0)',
  'con.row_factory = sqlite3.Row',
  'cur = con.execute("SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, parent_conversation_id, nesting_depth, not_fully_idle, last_user_input_time, status FROM conversation_summaries")',
  'print(json.dumps([dict(r) for r in cur.fetchall()]))',
].join('\n');

const FD_READLINK_SH = 'for f in /proc/"$1"/fd/*; do readlink "$f" 2>/dev/null; done';

const gAgyIdle = globalThis as unknown as {
  __ptAgyStopFullyIdle?: Map<string, boolean>;
  __ptAgySummariesCache?: Map<string, { fingerprint: string; rows: Map<string, IDbSummaryRow> }>;
};
if (!gAgyIdle.__ptAgyStopFullyIdle) gAgyIdle.__ptAgyStopFullyIdle = new Map();
if (!gAgyIdle.__ptAgySummariesCache) gAgyIdle.__ptAgySummariesCache = new Map();
const stopFullyIdleMap = gAgyIdle.__ptAgyStopFullyIdle;
const summariesCache = gAgyIdle.__ptAgySummariesCache;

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
  status?: string;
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

/**
 * Reads `conversation_summaries` through `agentSide().exec` (works in both single-user and service-user mode,
 * handles WAL/SHM natively) and caches rows keyed by `.db` + `.db-wal` stat fingerprint.
 */
const loadSummaryRows = async (dbPath: string): Promise<Map<string, IDbSummaryRow> | null> => {
  try {
    const dbStat = await agentStat(dbPath);
    if (!dbStat) return null;
    const walStat = await agentStat(`${dbPath}-wal`).catch(() => null);
    const fingerprint = `${dbStat.mtimeMs}:${dbStat.size}:${walStat?.mtimeMs ?? 0}:${walStat?.size ?? 0}`;
    const cached = summariesCache.get(dbPath);
    if (cached && cached.fingerprint === fingerprint) return cached.rows;

    const { stdout } = await execFile('python3', ['-c', SUMMARIES_PY, dbPath], { timeout: SUMMARIES_TIMEOUT_MS });
    const parsed = JSON.parse(stdout) as unknown;
    if (!Array.isArray(parsed)) return null;

    const rows = new Map<string, IDbSummaryRow>();
    for (const item of parsed) {
      if (item && typeof item === 'object' && typeof (item as IDbSummaryRow).conversation_id === 'string') {
        const row = item as IDbSummaryRow;
        rows.set(row.conversation_id.toLowerCase(), row);
      }
    }
    summariesCache.set(dbPath, { fingerprint, rows });
    return rows;
  } catch {
    return null;
  }
};

export const isAgySubagentConversation = async (
  sessionId: string,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): Promise<boolean> => {
  if (!isValidAgySessionId(sessionId)) return false;
  const rows = await loadSummaryRows(dbPath);
  const row = rows?.get(sessionId.toLowerCase());
  if (!row) return false;
  return Boolean((row.nesting_depth ?? 0) > 0 || (row.parent_conversation_id && row.parent_conversation_id !== ''));
};

export const isAgyNotFullyIdle = async (
  sessionId: string,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): Promise<boolean> => {
  if (!isValidAgySessionId(sessionId)) return false;
  const key = sessionId.toLowerCase();
  const hookOverride = stopFullyIdleMap.get(key);
  const rows = await loadSummaryRows(dbPath);
  if (rows !== null) {
    const row = rows.get(key);
    if (!row) return hookOverride === undefined ? false : !hookOverride;
    // During the Stop hook callback, agy has not yet flipped status from RUNNING to IDLE in SQLite,
    // so the Stop hook's own `fullyIdle` boolean is authoritative for that transition.
    if (row.status === 'CASCADE_RUN_STATUS_RUNNING' && hookOverride !== undefined) {
      return !hookOverride;
    }
    return Boolean(row.not_fully_idle);
  }
  return hookOverride === undefined ? false : !hookOverride;
};

export const readAgySummary = async (
  sessionId: string,
  dbPath: string = AGY_SUMMARIES_DB_PATH,
): Promise<IAgySessionSummary | null> => {
  if (!isValidAgySessionId(sessionId)) return null;
  const rows = await loadSummaryRows(dbPath);
  const row = rows?.get(sessionId.toLowerCase());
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

  const rows = await loadSummaryRows(dbPath);
  if (rows) {
    for (const row of rows.values()) {
      if ((row.nesting_depth ?? 0) > 0 || (row.parent_conversation_id && row.parent_conversation_id !== '')) {
        subagentIds.add(row.conversation_id);
        continue;
      }
      cwdBySession.set(row.conversation_id, decodeWorkspaceCwd(row.workspace_uris));
    }
  }

  let dirs: string[] = [];
  try {
    const entries = await agentDirEntries(brainDir);
    dirs = entries.filter((e) => e.kind === 'dir' && isValidAgySessionId(e.name)).map((e) => e.name);
  } catch {
    return [];
  }

  const refs = await Promise.all(
    dirs.map(async (sessionId): Promise<IAgySessionRef | null> => {
      if (subagentIds.has(sessionId)) return null;
      const jsonlPath = agyTranscriptPath(sessionId, brainDir);
      try {
        const stat = await agentStat(jsonlPath);
        if (!stat) return null;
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
  if (await isAgySubagentConversation(sessionId, dbPath)) return null;
  const jsonlPath = agyTranscriptPath(sessionId, brainDir);
  try {
    const stat = await agentStat(jsonlPath);
    if (!stat) return null;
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

const readPidFdTargets = async (pid: number, procRoot?: string): Promise<string[]> => {
  if (procRoot !== undefined) {
    const fdDir = path.join(procRoot, String(pid), 'fd');
    const files = agentSide().files;
    let entries;
    try {
      entries = await files.list(fdDir);
    } catch {
      return [];
    }
    const targets: string[] = [];
    for (const entry of entries) {
      const target = await files.readlink(path.join(fdDir, entry.name)).catch(() => null);
      if (target) targets.push(target);
    }
    return targets;
  }
  try {
    const { stdout } = await execFile('/bin/sh', ['-c', FD_READLINK_SH, '_', String(pid)], {
      timeout: FD_READLINK_TIMEOUT_MS,
    });
    return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
};

/**
 * `agy` holds an open file descriptor on `~/.gemini/antigravity-cli/presence/<uuid>.lock`
 * exclusively for its top-level conversation (never for child subagents). Reading its open
 * descriptors through the agent side binds fresh tabs launched without `--resume`.
 */
export const findAgySessionByPid = async (
  pid: number,
  procRoot?: string,
): Promise<{ sessionId: string; ref: IAgySessionRef | null } | null> => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  for (const target of await readPidFdTargets(pid, procRoot)) {
    const match = target.match(PRESENCE_LOCK_RE);
    if (!match) continue;
    const sessionId = match[1].toLowerCase();
    const ref = await findAgySessionById(sessionId);
    return { sessionId, ref };
  }
  return null;
};
