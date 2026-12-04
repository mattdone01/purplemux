import fs from 'fs/promises';
import path from 'path';
import { existsSync } from 'fs';
import { createLogger } from '@/lib/logger';
import { listClaudeProjectsDirs } from '@/lib/workspace-home';
import type { ISessionStats } from '@/types/timeline';
import { segment } from '@/lib/confine';
import { serverHome } from '@/lib/homes';

const log = createLogger('session-stats');

const SESSION_STATS_DIR = path.join(serverHome(), '.purplemux', 'session-stats');

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isValidSessionId = (id: string): boolean => SESSION_ID_RE.test(id);

export const statsFilePath = (sessionId: string): string =>
  path.join(SESSION_STATS_DIR, segment(`${sessionId}.json`));

export const extractSessionIdFromJsonlPath = (jsonlPath: string): string | null => {
  const base = path.basename(jsonlPath, '.jsonl');
  return isValidSessionId(base) ? base : null;
};

export const readSessionStats = async (sessionId: string): Promise<ISessionStats | null> => {
  if (!isValidSessionId(sessionId)) return null;
  try {
    const raw = await fs.readFile(statsFilePath(sessionId), 'utf-8');
    return JSON.parse(raw) as ISessionStats;
  } catch {
    return null;
  }
};

const writeRaw = async (stats: ISessionStats): Promise<void> => {
  await fs.mkdir(SESSION_STATS_DIR, { recursive: true });
  const target = statsFilePath(stats.sessionId);
  const tmp = `${target}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(stats), { mode: 0o600 });
    await fs.rename(tmp, target);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    log.debug({ err }, 'failed to write session stats');
  }
};

export const updateSessionStats = async (
  sessionId: string,
  patch: Partial<ISessionStats>,
): Promise<void> => {
  if (!isValidSessionId(sessionId)) return;
  const existing = (await readSessionStats(sessionId)) ?? { sessionId };
  await writeRaw({ ...existing, ...patch, sessionId });
};

export const writeSessionStats = (stats: ISessionStats): Promise<void> =>
  updateSessionStats(stats.sessionId, stats);

export const deleteSessionStats = async (sessionId: string): Promise<void> => {
  if (!isValidSessionId(sessionId)) return;
  await fs.unlink(statsFilePath(sessionId)).catch(() => {});
};

const listStatsSessionIds = async (): Promise<string[]> => {
  try {
    const files = await fs.readdir(SESSION_STATS_DIR);
    return files
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5))
      .filter(isValidSessionId);
  } catch {
    return [];
  }
};

/** ENOENT is absence; any other failure is a read error, rethrown (S5b2-2c r1 (2)). */
const absentAs = <T>(value: T) => (error: unknown): T => {
  if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return value;
  throw error;
};

/**
 * Every transcript's session id. A listing that fails for any reason but absence rejects, and the cleanup then removes
 * nothing: a failed listing never reads as "no transcripts", which would remove every session's stats.
 */
const listJsonlSessionIds = async (): Promise<Set<string>> => {
  const ids = new Set<string>();
  for (const projectsRoot of await listClaudeProjectsDirs()) {
    const projectDirs = await fs.readdir(projectsRoot).catch(absentAs([] as string[]));
    for (const dir of projectDirs) {
      const projectPath = path.join(projectsRoot, dir);
      const stat = await fs.stat(projectPath).catch(absentAs(null));
      if (!stat?.isDirectory()) continue;

      const files = await fs.readdir(projectPath).catch(absentAs([] as string[]));
      for (const file of files) {
        if (!file.endsWith('.jsonl')) continue;
        const id = file.slice(0, -6);
        if (isValidSessionId(id)) ids.add(id);
      }
    }
  }
  return ids;
};

export const cleanupOrphanSessionStats = async (): Promise<void> => {
  if (!existsSync(SESSION_STATS_DIR)) return;
  try {
    const [statsIds, jsonlIds] = await Promise.all([listStatsSessionIds(), listJsonlSessionIds()]);
    const orphans = statsIds.filter((id) => !jsonlIds.has(id));
    if (orphans.length === 0) return;

    await Promise.all(orphans.map((id) => deleteSessionStats(id)));
    log.debug({ count: orphans.length }, 'removed orphan session stats');
  } catch (err) {
    log.debug({ err }, 'orphan cleanup failed');
  }
};
