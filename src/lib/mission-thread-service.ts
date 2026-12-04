import { randomUUID } from 'crypto';
import fs from 'fs';
import { pipeline } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import {
  MISSION_ATTACHMENT_MAX_BYTES,
  MissionAttachmentRefusal,
  checkMissionAttachment,
  defaultAttachmentRoot,
  isInlineMime,
  removeAttachmentFile,
  writeAttachmentFile,
} from '@/lib/mission-attachment-files';
import { MissionControlError } from '@/lib/mission-control-errors';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { attachmentView, type IStoredAttachment } from '@/lib/mission-thread-store';
import { getWorkspaces } from '@/lib/workspace-store';
import { createLogger } from '@/lib/logger';
import type { IMissionAttachment, IMissionHistoryQuery, IMissionHistoryResponse, IMissionItemDetail } from '@/types/mission-control';

/** The routes' shared steps for the answers thread, history and attachments (ADR-0051). */

const log = createLogger('mission-thread');

const g = globalThis as unknown as { __ptMissionAttachmentRoot?: string };
/** Tests point the store at a scratch directory. */
export const setMissionAttachmentRoot = (root: string | undefined): void => {
  g.__ptMissionAttachmentRoot = root;
};
const attachmentRoot = (): string => g.__ptMissionAttachmentRoot ?? defaultAttachmentRoot();

/** Workspace id to its layout name; null when the workspace is gone or the layout cannot be read. */
export const workspaceNames = async (): Promise<(workspaceId: string) => string | null> => {
  try {
    const { workspaces } = await getWorkspaces();
    const names = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
    return (workspaceId) => names.get(workspaceId) ?? null;
  } catch (error) {
    log.warn(`workspace names unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return () => null;
  }
};

export const readMissionHistory = async (query: IMissionHistoryQuery): Promise<IMissionHistoryResponse> =>
  getMissionControlStore().thread.history(query, await workspaceNames());

export const readMissionItemDetail = async (itemId: string, withPath: boolean): Promise<IMissionItemDetail> => {
  const detail = getMissionControlStore().itemDetail(itemId, withPath);
  if (!detail) throw new MissionControlError(404, 'not-found', `attention item ${itemId} not found`);
  return { ...detail, workspaceName: (await workspaceNames())(detail.item.workspaceId), generatedAt: Date.now() };
};

/** The item a CLI argument names: an item id, or a comment id resolved to its item. Null when neither exists. */
export const resolveMissionItemId = (itemOrCommentId: string): string | null => {
  const store = getMissionControlStore();
  if (store.attentionItem(itemOrCommentId)) return itemOrCommentId;
  return store.thread.itemOfComment(itemOrCommentId);
};

export const queryString = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/** Past the cap, the rest of a body is read and thrown away up to this many bytes, so the 413 reaches the client. */
const DISCARD_LIMIT_BYTES = 4 * MISSION_ATTACHMENT_MAX_BYTES;

/**
 * Read a raw body up to the attachment cap. Past it (a chunked body with no `content-length`), refuse `too-large` at
 * once and throw the rest away without keeping it, so the client gets the 413 and its reason, not a reset socket. Only
 * a body far past the cap closes the connection.
 */
export const readAttachmentBody = (req: NextApiRequest): Promise<Buffer> => new Promise((resolve, reject) => {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MISSION_ATTACHMENT_MAX_BYTES) {
    reject(new MissionAttachmentRefusal('too-large', 413));
    return;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let refused = false;
  req.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (refused) {
      if (total > DISCARD_LIMIT_BYTES) req.destroy();
      return;
    }
    if (total > MISSION_ATTACHMENT_MAX_BYTES) {
      refused = true;
      chunks.length = 0;
      reject(new MissionAttachmentRefusal('too-large', 413));
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (!refused) resolve(Buffer.concat(chunks));
  });
  req.on('error', (error) => {
    if (!refused) reject(error);
  });
});

const decodeName = (raw: string | undefined): string | undefined => {
  if (raw === undefined) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/**
 * Check, write and record one upload; prune unlinked uploads older than 7 days on the way. An owner upload has no
 * workspace until an answer or a comment links it; an agent upload belongs to the agent's workspace.
 */
export const saveMissionAttachment = (
  data: Buffer,
  rawName: string | undefined,
  uploader: { kind: 'owner'; actor: string } | { kind: 'agent'; actor: string; workspaceId: string },
  now = Date.now(),
): IStoredAttachment => {
  const checked = checkMissionAttachment(decodeName(rawName), data);
  const store = getMissionControlStore();
  const id = randomUUID();
  const file = writeAttachmentFile(attachmentRoot(), id, checked.filename, data, now);
  try {
    const stored = store.thread.createAttachment({
      id, filename: checked.filename, mime: checked.mime, size: data.length, path: file, uploader: uploader.kind,
      actor: uploader.actor, workspaceId: uploader.kind === 'agent' ? uploader.workspaceId : null, createdAt: now,
    });
    for (const orphan of store.thread.pruneOrphanAttachments(now)) removeAttachmentFile(orphan);
    return stored;
  } catch (error) {
    removeAttachmentFile(file);
    throw error;
  }
};

/** Answer an attachment refusal with its reason; every other error goes to the caller. */
export const sendAttachmentRefusal = (res: NextApiResponse, error: unknown): boolean => {
  if (!(error instanceof MissionAttachmentRefusal)) return false;
  // A refused body may still be arriving: the connection closes after this answer instead of serving another request.
  if (error.status === 413) res.setHeader('Connection', 'close');
  res.status(error.status).json({ error: error.message, code: 'invalid-request', reason: error.reason });
  return true;
};

export const attachmentCreated = (stored: IStoredAttachment, withPath: boolean): IMissionAttachment => attachmentView(stored, withPath);

/** Stream a stored file: its own mime, nosniff, inline only for an image the browser shows. */
export const serveMissionAttachment = (res: NextApiResponse, stored: IStoredAttachment): void => {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(stored.path);
  } catch {
    throw new MissionControlError(404, 'not-found', `attachment ${stored.id} file is missing`);
  }
  const disposition = isInlineMime(stored.mime) ? 'inline' : 'attachment';
  res.setHeader('Content-Type', stored.mime);
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox");
  res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(stored.filename)}`);
  res.status(200);
  // A read that fails mid-stream (the file went away after the stat) ends this response only, never the process.
  pipeline(fs.createReadStream(stored.path), res, (error) => {
    if (error) log.warn({ err: error, attachmentId: stored.id }, 'mission attachment stream failed');
  });
};
