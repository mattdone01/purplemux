import { createHash } from 'crypto';
import { aedtTime } from '@/components/features/mission-control/board-model';
import type { IEnqueueRequest } from '@/lib/inbox-store';
import { createLogger } from '@/lib/logger';
import type { IMissionDeletedClose, IMissionDeletedItem, MissionControlStore } from '@/lib/mission-control-store';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IInboxItem } from '@/types/inbox';

// Items of a deleted workspace (mc-receipts design §8.2, option A). The delete is the owner's own act on a human-only
// route, and the workspace's tokens die with it, so no seat can close its items later: the delete closes them in one
// Mission Control transaction, and tells the owner-chat holder once when an open question or an answer with no receipt
// closed. A close that fails is logged; the receipt watchdog finishes it, because G3's record of a confirmed delete
// (`closeMissionWork: true`) proves the owner asked for it. Only a delete the owner confirmed in the dialog calls this.

const log = createLogger('mission-deleted-workspaces');

/** The record a delete writes on each item it closes: `Workspace <name> deleted <AEDT> by <actor>`. */
export const deleteRecordText = (name: string, deletedAt: number, actor: string): string =>
  `Workspace ${name} deleted ${aedtTime(deletedAt)} by ${actor}`;

/** A server-made id for the delete line when no answer was lost (`wsdel-<32 hex>`, the inbox mission-id grammar). */
export const deleteLineId = (workspaceId: string, at: number): string =>
  `wsdel-${createHash('sha256').update(`${workspaceId}:${at}`).digest('hex').slice(0, 32)}`;

/** Whether a close lost something the owner should hear of: an open question, or an owner answer with no receipt. */
export const closeLostWork = (close: Pick<IMissionDeletedClose, 'openQuestions' | 'answersNoReceipt'>): boolean =>
  close.openQuestions + close.answersNoReceipt > 0;

/** The outcome of a delete line that waits for an owner-chat holder; the watchdog takes it again (R2b r1 #1). */
export const DELETE_LINE_WAITING = 'skipped:owner-chat-unheld';

export interface IOwnerChatLineDeps {
  store: () => Pick<MissionControlStore, 'beginReceiptStep' | 'finishReceiptStep' | 'receiptStepOutcome' | 'retakeReceiptStep'>;
  role: (role: 'owner-chat') => Promise<TRoleResolution>;
  enqueue: (request: IEnqueueRequest<'mission'>) => Promise<{ item: IInboxItem; created: boolean }>;
}

/**
 * The delete line to the owner-chat holder (design §8.2), once per workspace (step `w:<ws>:deleted`). An unheld role,
 * or a holder that is not live, leaves the step waiting (`skipped:owner-chat-unheld`); a later call with a live
 * holder takes it again and types the line, as the orphaned step does (R2b r1 #1). `mission close-deleted --list`
 * shows what the delete closed.
 */
export const tellOwnerChatOfDelete = async (
  deps: IOwnerChatLineDeps,
  close: Pick<IMissionDeletedClose, 'workspaceId' | 'openQuestions' | 'answersNoReceipt' | 'oldestAnswerId'>,
  at: number,
): Promise<string> => {
  if (!closeLostWork(close)) return 'skipped:nothing-lost';
  const store = deps.store();
  const key = `w:${close.workspaceId}:deleted`;
  const holder = await deps.role('owner-chat');
  const target = holder.status === 'held' && holder.holder.live !== false ? holder.holder : null;
  const outcome = store.receiptStepOutcome(key);
  if (outcome === null) {
    if (!store.beginReceiptStep({ key, answerId: null, workspaceId: close.workspaceId, step: 'deleted', targetTabId: target?.tabId ?? null, at })) {
      return 'skipped:already-told';
    }
  } else if (outcome !== DELETE_LINE_WAITING) {
    return 'skipped:already-told';
  } else if (!target || !store.retakeReceiptStep(key, DELETE_LINE_WAITING, at)) {
    return DELETE_LINE_WAITING;
  }
  if (!target) {
    store.finishReceiptStep(key, DELETE_LINE_WAITING, holder.status === 'unheld' ? holder.reason : 'holder-not-live');
    return DELETE_LINE_WAITING;
  }
  try {
    const { item } = await deps.enqueue({
      kind: 'mission',
      targetWorkspaceId: target.workspaceId,
      targetTabId: target.tabId,
      dedupeKey: `mission:ws-deleted:${close.workspaceId}`,
      fields: {
        event: 'workspace-deleted',
        recordId: close.oldestAnswerId ?? deleteLineId(close.workspaceId, at),
        workspaceId: close.workspaceId,
        openQuestions: close.openQuestions,
        answersNoReceipt: close.answersNoReceipt,
      },
    });
    store.finishReceiptStep(key, `queued:${item.id}`);
    return `queued:${item.id}`;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    store.finishReceiptStep(key, `failed:${reason}`);
    log.warn({ workspaceId: close.workspaceId }, `the delete line to the owner-chat holder failed: ${reason}`);
    return `failed:${reason}`;
  }
};

/**
 * What a delete closed, read again from the store for a delete line that waited (R2b r1 #1): the items the delete
 * closed (closedAs `workspace-deleted`), as `mission close-deleted --list` shows them.
 */
export const closeOfDeletedItems = (
  workspaceId: string,
  items: readonly IMissionDeletedItem[],
): Pick<IMissionDeletedClose, 'workspaceId' | 'openQuestions' | 'answersNoReceipt' | 'oldestAnswerId'> => {
  const closed = items.filter((item) => item.closedByDelete?.closedAs === 'workspace-deleted');
  const answers = closed.filter((item) => item.answerId !== null && item.receipt !== null);
  const noReceipt = answers.filter((item) => item.receipt?.receivedAt === null)
    .sort((a, b) => (a.receipt?.answeredAt ?? 0) - (b.receipt?.answeredAt ?? 0));
  const oldest = noReceipt[0] ?? [...answers].sort((a, b) => (a.receipt?.answeredAt ?? 0) - (b.receipt?.answeredAt ?? 0))[0];
  return {
    workspaceId,
    openQuestions: closed.filter((item) => item.answerId === null).length,
    answersNoReceipt: noReceipt.length,
    oldestAnswerId: oldest?.answerId ?? null,
  };
};

export interface IDeleteCloseDeps extends IOwnerChatLineDeps {
  store: () => Pick<MissionControlStore, 'beginReceiptStep' | 'finishReceiptStep' | 'receiptStepOutcome' | 'retakeReceiptStep' | 'closeDeletedWorkspace'>;
  now: () => number;
}

/**
 * Called by `deleteWorkspace` after its store write. Never throws: the delete is done, and a failed close is the
 * watchdog's to finish from G3's record.
 */
export const closeAtDelete = async (
  deps: IDeleteCloseDeps,
  input: { workspaceId: string; name: string; deletedAt: number; actor: string },
): Promise<IMissionDeletedClose | null> => {
  try {
    const close = deps.store().closeDeletedWorkspace({
      workspaceId: input.workspaceId,
      name: input.name,
      closedAs: 'workspace-deleted',
      record: deleteRecordText(input.name, input.deletedAt, input.actor),
      closer: null,
      at: deps.now(),
    });
    log.info({ workspaceId: input.workspaceId, items: close.closedItemIds.length, runs: close.runs, deliveries: close.deliveries },
      'workspace delete: Mission Control items closed');
    await tellOwnerChatOfDelete(deps, close, deps.now()).catch((err: unknown) => {
      log.warn({ workspaceId: input.workspaceId }, `the delete line failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return close;
  } catch (err) {
    log.error({ workspaceId: input.workspaceId },
      `workspace delete: the Mission Control close failed (${err instanceof Error ? err.message : String(err)}); the receipt watchdog finishes it from the confirmed delete record`);
    return null;
  }
};

/** The default deps, read late so the workspace store does not load Mission Control at import. */
export const defaultDeleteCloseDeps = async (): Promise<IDeleteCloseDeps> => {
  // One import at a time: a test's module mock replaces each one (a destructured Promise.all of imports bypassed it).
  const { getMissionControlStore } = await import('@/lib/mission-control-store');
  const { enqueueNotice } = await import('@/lib/inbox-store');
  const { resolveRole, defaultRoleHolderDeps } = await import('@/lib/role-holders');
  const roleDeps = await defaultRoleHolderDeps();
  return {
    store: getMissionControlStore,
    now: () => Date.now(),
    role: (role) => resolveRole(roleDeps, role),
    enqueue: enqueueNotice,
  };
};
