import fs from 'fs/promises';
import path from 'path';
import { createLogger } from '@/lib/logger';
import type { IMissionCloseFile, IMissionCloseRowOutcome, MissionControlStore } from '@/lib/mission-control-store';
import { serverHome } from '@/lib/homes';

// Close files (mc-receipts design §8.1): records of owner answers no live seat can receive, each closed `cancelled`
// with its record at the runtime's start, before its first tick and before the receipt watchdog, so no snapshot and no
// baseline sees them as red. The files live in a private repository; the lead links them into
// ~/.purplemux/mission-closes/. A file that does not parse is refused whole and logged with what it measured.

const log = createLogger('mission-close-files');

export const missionClosesDir = (): string => path.join(serverHome(), '.purplemux', 'mission-closes');

const FILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WORKSPACE_ID = /^ws-[A-Za-z0-9_-]{1,32}$/;
const TAB_ID = /^tab-[A-Za-z0-9_-]{1,32}$/;
const RECORD_MAX = 1_000;

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The file, or an error that names each field that is wrong and what it must be. */
export const parseCloseFile = (raw: unknown): IMissionCloseFile => {
  const faults: string[] = [];
  if (!isRecord(raw)) throw new Error('the file is not a JSON object');
  if (raw.schema !== 1) faults.push(`schema is ${JSON.stringify(raw.schema)}, expected 1`);
  if (typeof raw.id !== 'string' || !FILE_ID.test(raw.id)) faults.push(`id is ${JSON.stringify(raw.id)}, expected ${FILE_ID}`);
  const by = raw.closedBy;
  if (!isRecord(by) || by.role !== 'owner-chat' || typeof by.workspaceId !== 'string' || !WORKSPACE_ID.test(by.workspaceId)
    || typeof by.tabId !== 'string' || !TAB_ID.test(by.tabId) || typeof by.name !== 'string') {
    faults.push('closedBy must be { role: "owner-chat", workspaceId: ws-…, tabId: tab-…, name }');
  }
  if (typeof raw.source !== 'string' || raw.source.trim() === '') faults.push('source must be a non-empty string');
  if (!Array.isArray(raw.closes) || raw.closes.length === 0) faults.push('closes must be a non-empty array');
  else {
    raw.closes.forEach((row: unknown, index: number) => {
      if (!isRecord(row) || !Number.isSafeInteger(row.row) || typeof row.itemId !== 'string' || row.itemId === ''
        || typeof row.workspaceId !== 'string' || !WORKSPACE_ID.test(row.workspaceId) || typeof row.answerId !== 'string' || row.answerId === ''
        || typeof row.record !== 'string' || row.record.trim() === '' || row.record.length > RECORD_MAX) {
        faults.push(`closes[${index}] must be { row: integer, itemId, workspaceId: ws-…, answerId, record: 1..${RECORD_MAX} characters }`);
      }
    });
  }
  if (faults.length) throw new Error(faults.join('; '));
  return raw as unknown as IMissionCloseFile;
};

export interface ICloseFileDeps {
  dir: () => string;
  store: () => Pick<MissionControlStore, 'applyCloseRow'>;
  /** A strict read of the workspace store's ids; it throws when the store cannot be read (R2b r1 #3). */
  listedWorkspaces: () => Promise<readonly string[]>;
  now: () => number;
  readDir: (dir: string) => Promise<string[]>;
  readFile: (file: string) => Promise<string>;
}

export interface ICloseFileResult {
  file: string;
  id: string | null;
  error: string | null;
  rows: IMissionCloseRowOutcome[];
}

/**
 * Apply every `*.json` in the directory, in name order; a missing directory is no files. Never throws. The store is
 * read strictly once: a row of a workspace it lists is refused, and an unreadable store refuses every row (R2b r1 #3).
 */
export const applyCloseFiles = async (deps: ICloseFileDeps): Promise<ICloseFileResult[]> => {
  let names: string[];
  try {
    names = (await deps.readDir(deps.dir())).filter((name) => name.endsWith('.json')).sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`close files unreadable in ${deps.dir()}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  const results: ICloseFileResult[] = [];
  if (names.length === 0) return results;
  let listed: ReadonlySet<string> | null;
  try {
    listed = new Set(await deps.listedWorkspaces());
  } catch (err) {
    listed = null;
    log.error(`the workspace store is unreadable (${err instanceof Error ? err.message : String(err)}): every close row is refused this start`);
  }
  for (const name of names) {
    const file = path.join(deps.dir(), name);
    let parsed: IMissionCloseFile;
    try {
      parsed = parseCloseFile(JSON.parse(await deps.readFile(file)));
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.error({ file }, `close file refused, no row applied: ${error}`);
      results.push({ file, id: null, error, rows: [] });
      continue;
    }
    const rows: IMissionCloseRowOutcome[] = [];
    for (const row of parsed.closes) {
      try {
        rows.push(deps.store().applyCloseRow(parsed, row, deps.now(), listed));
      } catch (err) {
        rows.push({ row: row.row, itemId: row.itemId, outcome: 'skipped', detail: `store error: ${err instanceof Error ? err.message : String(err)}` });
      }
    }
    for (const row of rows.filter((entry) => entry.outcome === 'skipped')) {
      log.warn({ file: parsed.id, row: row.row, itemId: row.itemId }, `close row skipped: ${row.detail}`);
    }
    log.info({ file: parsed.id, closed: rows.filter((r) => r.outcome === 'closed').length,
      alreadyClosed: rows.filter((r) => r.outcome === 'already-closed').length, skipped: rows.filter((r) => r.outcome === 'skipped').length },
    'close file applied');
    results.push({ file, id: parsed.id, error: null, rows });
  }
  return results;
};

export const defaultCloseFileDeps = (store: () => Pick<MissionControlStore, 'applyCloseRow'>): ICloseFileDeps => ({
  dir: missionClosesDir,
  store,
  listedWorkspaces: async () => (await import('@/lib/mission-receivers')).readListedWorkspaceIds(),
  now: () => Date.now(),
  readDir: (dir) => fs.readdir(dir),
  readFile: (file) => fs.readFile(file, 'utf-8'),
});
