import fs from 'fs/promises';
import path from 'path';
import { serverHome } from '@/lib/homes';

// The record of deleted workspaces (G3, review r1 #2). `tab orphans --reap` closes a session only when its workspace
// was deleted by a recorded delete: a workspace the store merely does not list may be a store that failed to read,
// and closing its sessions would end live work.

export interface IWorkspaceDeletion {
  id: string;
  name: string;
  /** Epoch ms. */
  deletedAt: number;
  /**
   * mc-receipts §8.2: who wrote the record. `delete`: the delete itself; `close-deleted`: `mission close-deleted`, for a
   * workspace deleted before G3 kept records (its name from the last bootstrap view, else `unknown`). Absent on older records.
   */
  recordedBy?: 'delete' | 'close-deleted';
  /**
   * mc-receipts R2b r2 #1: `true` only on a record the delete wrote after the owner confirmed in the delete dialog
   * (`closeMissionWork: true`). Only such a record lets the receipt watchdog finish a close that failed at the delete;
   * a record without it (an implicit delete, every record from before R2b) leaves the items to the orphaned path.
   */
  closeMissionWork?: true;
}

/** Records kept, newest last: a reap needs the deletes of the sessions still running, not every delete ever made. */
export const WORKSPACE_DELETIONS_MAX = 1_000;

export const workspaceDeletionsFile = (): string => path.join(serverHome(), '.purplemux', 'workspace-deletions.json');

const isDeletion = (v: unknown): v is IWorkspaceDeletion => {
  if (!v || typeof v !== 'object') return false;
  const d = v as Record<string, unknown>;
  return typeof d.id === 'string' && /^ws-[A-Za-z0-9_-]{1,32}$/.test(d.id) && typeof d.name === 'string' && Number.isSafeInteger(d.deletedAt)
    && (d.recordedBy === undefined || d.recordedBy === 'delete' || d.recordedBy === 'close-deleted')
    && (d.closeMissionWork === undefined || d.closeMissionWork === true);
};

/** Absent file = no recorded delete; an unreadable or malformed file throws, never reads as empty. */
export const readWorkspaceDeletionsStrict = async (): Promise<IWorkspaceDeletion[]> => {
  const file = workspaceDeletionsFile();
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`${file} unreadable: ${err instanceof Error ? err.message : err}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
  const list = (parsed as { deletions?: unknown } | null)?.deletions;
  if (!Array.isArray(list) || !list.every(isDeletion)) throw new Error(`${file} is malformed: { deletions: [{ id, name, deletedAt, recordedBy?, closeMissionWork?: true }] } expected`);
  return list;
};

/**
 * Append one record. The caller (deleteWorkspace) holds the workspace-store lock, which serialises every delete. A
 * malformed file throws: the next write would erase what it still holds.
 */
export const recordWorkspaceDeletion = async (deletion: IWorkspaceDeletion): Promise<void> => {
  const file = workspaceDeletionsFile();
  const deletions = [...(await readWorkspaceDeletionsStrict()).filter((d) => d.id !== deletion.id), deletion].slice(-WORKSPACE_DELETIONS_MAX);
  const tmp = `${file}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(tmp, JSON.stringify({ deletions }, null, 2), { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
};
