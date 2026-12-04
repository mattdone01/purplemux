import type { ICaller } from '@/lib/caller';
import type { IMissionDeletedClose, IMissionDeletedItem, MissionControlStore } from '@/lib/mission-control-store';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IWorkspaceDeletion } from '@/lib/workspace-deletions';

// `purplemux mission close-deleted --workspace WS (--list | --record TEXT [--item ID]...)` (mc-receipts design §8.2):
// the backlog of workspaces deleted before G3 kept records. Only the owner-chat holder or the admin token: a close of
// the owner's answer is a ruling, and the Scrum Master manages flow and does not rule (SO-17). Strict: a workspace the
// store lists, or a store that cannot be read, is refused (G3: absence after a failed read is not a delete). `--list`
// writes nothing. `--record` writes the missing G3 record (`recordedBy: close-deleted`), then closes every item of the
// workspace, or only the named ones, each with the record. Pure over injected deps; the route is thin.

export interface ICloseDeletedAnswer {
  status: number;
  body: Record<string, unknown>;
}

export interface ICloseDeletedDeps {
  now: () => number;
  store: () => Pick<MissionControlStore, 'deletedWorkspaceItems' | 'closeDeletedWorkspace'>;
  ownerChat: () => Promise<TRoleResolution>;
  /** Strict: throws when the store cannot be read. */
  listedWorkspaceIds: () => Promise<string[]>;
  /** Strict: throws when the record file cannot be read. */
  deletions: () => Promise<IWorkspaceDeletion[]>;
  recordDeletion: (deletion: IWorkspaceDeletion) => Promise<void>;
  /** The workspace's name from the last bootstrap view; null when none names it. */
  lastKnownName: (workspaceId: string) => string | null;
}

export interface ICloseDeletedRequest {
  workspaceId?: unknown;
  record?: unknown;
  itemIds?: unknown;
}

const WORKSPACE_ID = /^ws-[A-Za-z0-9_-]{1,32}$/;
export const CLOSE_RECORD_MAX = 500;

// A control character: C0 (a line break is one), DEL and C1.
const hasControl = (text: string): boolean => [...text].some((ch) => {
  const code = ch.codePointAt(0) as number;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
});

const refuse = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): ICloseDeletedAnswer =>
  ({ status, body: { error, code, ...extra } });

/** Who may close: the admin token, or the tab that holds owner-chat now. Null when allowed, else the refusal. */
const authorize = async (deps: ICloseDeletedDeps, caller: ICaller): Promise<{ identity: 'admin' | 'owner-chat' } | ICloseDeletedAnswer> => {
  if (caller.admin) return { identity: 'admin' };
  const holder = await deps.ownerChat();
  if (holder.status === 'held' && caller.tabId === holder.holder.tabId && caller.workspaceId === holder.holder.workspaceId) {
    return { identity: 'owner-chat' };
  }
  const held = holder.status === 'held' ? `${holder.holder.workspaceId}/${holder.holder.tabId}` : `nobody (${holder.detail})`;
  return refuse(403, 'forbidden', `mission close-deleted needs the admin token or the owner-chat holder's tab; the caller is ${caller.workspaceId ?? 'no workspace'}/${caller.tabId ?? 'no tab'}, owner-chat is held by ${held}`);
};

/** The workspace must be absent from a strict read of the store. */
const requireDeleted = async (deps: ICloseDeletedDeps, workspaceId: string): Promise<ICloseDeletedAnswer | null> => {
  let listed: string[];
  try {
    listed = await deps.listedWorkspaceIds();
  } catch (err) {
    return refuse(503, 'storage-unavailable', `the workspace store could not be read (${err instanceof Error ? err.message : String(err)}); an absence after a failed read is not a delete, so nothing is closed`);
  }
  return listed.includes(workspaceId)
    ? refuse(409, 'workspace-listed', `${workspaceId} is a live workspace (the store lists it); close-deleted closes only a deleted workspace's items`)
    : null;
};

const workspaceOf = (raw: unknown): string | ICloseDeletedAnswer =>
  (typeof raw === 'string' && WORKSPACE_ID.test(raw) ? raw : refuse(400, 'invalid-request', `workspaceId must be a workspace id (ws-…), got ${JSON.stringify(raw)}`));

/** `GET ?workspaceId=WS`: the items the deleted workspace still holds open. Writes nothing. */
export const answerCloseDeletedList = async (deps: ICloseDeletedDeps, caller: ICaller, query: ICloseDeletedRequest): Promise<ICloseDeletedAnswer> => {
  const workspaceId = workspaceOf(query.workspaceId);
  if (typeof workspaceId !== 'string') return workspaceId;
  const who = await authorize(deps, caller);
  if ('status' in who) return who;
  const listed = await requireDeleted(deps, workspaceId);
  if (listed) return listed;
  let record: IWorkspaceDeletion | null = null;
  try {
    record = (await deps.deletions()).find((entry) => entry.id === workspaceId) ?? null;
  } catch (err) {
    return refuse(503, 'storage-unavailable', `the delete records could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const items: IMissionDeletedItem[] = deps.store().deletedWorkspaceItems(workspaceId, deps.now());
  return { status: 200, body: { workspaceId, name: record?.name ?? deps.lastKnownName(workspaceId), deleteRecord: record, items } };
};

/** `POST {workspaceId, record, itemIds?}`: write the missing G3 record, then close the items with the record. */
export const answerCloseDeleted = async (deps: ICloseDeletedDeps, caller: ICaller, body: ICloseDeletedRequest): Promise<ICloseDeletedAnswer> => {
  const workspaceId = workspaceOf(body.workspaceId);
  if (typeof workspaceId !== 'string') return workspaceId;
  const record = typeof body.record === 'string' ? body.record.trim() : '';
  if (record.length === 0 || record.length > CLOSE_RECORD_MAX || hasControl(record)) {
    return refuse(400, 'invalid-request', `record is ${record.length} characters after trim; it must be one line of 1..${CLOSE_RECORD_MAX} characters`);
  }
  const itemIds = body.itemIds === undefined ? null : body.itemIds;
  if (itemIds !== null && (!Array.isArray(itemIds) || !itemIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 200))) {
    return refuse(400, 'invalid-request', 'itemIds must be a list of item ids');
  }
  const who = await authorize(deps, caller);
  if ('status' in who) return who;
  const listed = await requireDeleted(deps, workspaceId);
  if (listed) return listed;
  const now = deps.now();
  let deletion: IWorkspaceDeletion | null;
  try {
    deletion = (await deps.deletions()).find((entry) => entry.id === workspaceId) ?? null;
  } catch (err) {
    return refuse(503, 'storage-unavailable', `the delete records could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  let recordWritten = false;
  if (!deletion) {
    deletion = { id: workspaceId, name: deps.lastKnownName(workspaceId) ?? 'unknown', deletedAt: now, recordedBy: 'close-deleted' };
    await deps.recordDeletion(deletion);
    recordWritten = true;
  }
  const close: IMissionDeletedClose = deps.store().closeDeletedWorkspace({
    workspaceId, name: deletion.name, closedAs: 'record', record,
    closer: { tabId: caller.tabId, identity: who.identity }, itemIds: itemIds as string[] | null, at: now,
  });
  return { status: 200, body: { workspaceId, deleteRecord: deletion, recordWritten, close } };
};
