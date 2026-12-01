import type { IEnqueueRequest } from '@/lib/inbox-store';
import type { TInboxPreflight } from '@/lib/inbox-dispatcher';
import {
  COMMENT_RETRY_MS,
  NO_LIVE_TARGET,
  type MissionThreadStore,
} from '@/lib/mission-thread-store';
import type { IInboxItem } from '@/types/inbox';
import type { TMissionCommentRoute } from '@/types/mission-control';

/**
 * Delivery of an owner comment (ADR-0051 §4). The comment goes to the item's asking tab when it is a live agent, else
 * to the workspace's orchestrator when it is a live agent, else it is held `no-live-target` and tried again every
 * 60 s for 24 h. The notice is a pointer: the agent pulls the thread with `purplemux mission thread <commentId>`.
 */

export const COMMENT_DEDUPE_PREFIX = 'mission:comment:';
const COMMENT_HANDOFF_LIMIT = 20;

export type TCommentTargetState = 'live' | 'not-live' | { unknown: string };

export type TCommentThread = Pick<MissionThreadStore, 'commentsToDeliver' | 'queuedComments' | 'setCommentDelivery'>;

export interface IMissionCommentDeliveryDeps {
  thread: () => TCommentThread;
  now: () => number;
  observe: (workspaceId: string, tabId: string) => Promise<TCommentTargetState>;
  orchestratorTabId: (workspaceId: string) => Promise<string | null>;
  enqueue: (request: IEnqueueRequest<'mission'>) => Promise<{ item: IInboxItem; created: boolean }>;
}

type TPreflightVerdict = Awaited<ReturnType<TInboxPreflight>>;

const heldReasonOf = (item: IInboxItem | undefined): string | null => {
  if (!item) return 'inbox-item-missing';
  if (item.state === 'held') return item.heldReason ?? 'inbox-held';
  if (item.state === 'dropped') return `inbox-dropped:${item.droppedReason ?? 'unknown'}`;
  return null;
};

export const isCommentNotice = (item: IInboxItem): boolean => item.dedupeKey.startsWith(COMMENT_DEDUPE_PREFIX);

export class MissionCommentDelivery {
  constructor(private readonly deps: IMissionCommentDeliveryDeps) {}

  /** Hand off every due comment: pick the live target, queue its notice, or hold it for want of one. */
  async handOff(): Promise<void> {
    const thread = this.deps.thread();
    const now = this.deps.now();
    for (const { comment, askerTabId } of thread.commentsToDeliver(now, COMMENT_HANDOFF_LIMIT)) {
      const previous = comment.delivery?.state;
      if (previous !== 'pending' && previous !== 'held') continue;
      const target = await this.target(comment.workspaceId, askerTabId);
      if (!target) {
        thread.setCommentDelivery(comment.id, {
          state: 'held', route: null, tabId: null, reason: NO_LIVE_TARGET, inboxItemId: null, nextAttemptAt: now + COMMENT_RETRY_MS,
        }, previous);
        continue;
      }
      let item: IInboxItem;
      try {
        ({ item } = await this.deps.enqueue({
          kind: 'mission',
          targetWorkspaceId: comment.workspaceId,
          targetTabId: target.tabId,
          dedupeKey: `${COMMENT_DEDUPE_PREFIX}${comment.id}`,
          fields: { event: 'comment', commentId: comment.id, workspaceId: comment.workspaceId, repliedAt: comment.createdAt },
        }));
      } catch (error) {
        thread.setCommentDelivery(comment.id, {
          state: 'held', route: target.route, tabId: target.tabId,
          reason: `inbox-enqueue-failed:${error instanceof Error ? error.message : String(error)}`, inboxItemId: null, nextAttemptAt: null,
        }, previous);
        continue;
      }
      thread.setCommentDelivery(comment.id, {
        state: 'queued', route: target.route, tabId: target.tabId, reason: null, inboxItemId: item.id, nextAttemptAt: null,
      }, previous);
    }
  }

  /**
   * The paste-time check: the comment still waits on this notice and its tab is live. A tab that went away sends the
   * comment back to `pending`, so the next pass picks a live target again (the orchestrator, say); the notice drops.
   */
  async preflight(item: IInboxItem): Promise<TPreflightVerdict> {
    const thread = this.deps.thread();
    const waiting = thread.queuedComments().find((entry) => entry.inboxItemId === item.id);
    if (!waiting || waiting.tabId !== item.targetTabId || waiting.workspaceId !== item.targetWorkspaceId) {
      return { ok: false, reason: 'mission-record-not-waiting' };
    }
    const state = await this.deps.observe(item.targetWorkspaceId, item.targetTabId);
    if (typeof state === 'object') return { ok: false, retry: true, reason: `comment-target-unknown:${state.unknown}` };
    if (state === 'not-live') {
      thread.setCommentDelivery(waiting.id, { state: 'pending', route: null, tabId: null, reason: null, inboxItemId: null }, 'queued');
      return { ok: false, reason: 'comment-target-not-live' };
    }
    return { ok: true };
  }

  /** Map each waiting comment onto its notice's outcome: delivered, or held with the inbox's reason. */
  sync(items: ReadonlyMap<string, IInboxItem>): void {
    const thread = this.deps.thread();
    for (const waiting of thread.queuedComments()) {
      const item = items.get(waiting.inboxItemId);
      if (item?.state === 'queued') continue;
      if (item?.state === 'delivered') {
        thread.setCommentDelivery(waiting.id, { state: 'delivered', deliveredAt: item.deliveredAt ?? this.deps.now(), reason: null }, 'queued');
        continue;
      }
      thread.setCommentDelivery(waiting.id, { state: 'held', reason: heldReasonOf(item), nextAttemptAt: null }, 'queued');
    }
  }

  private async target(workspaceId: string, askerTabId: string | null): Promise<{ route: TMissionCommentRoute; tabId: string } | null> {
    if (askerTabId && await this.deps.observe(workspaceId, askerTabId) === 'live') return { route: 'asker', tabId: askerTabId };
    const orchestrator = await this.deps.orchestratorTabId(workspaceId);
    if (orchestrator && orchestrator !== askerTabId && await this.deps.observe(workspaceId, orchestrator) === 'live') {
      return { route: 'orchestrator', tabId: orchestrator };
    }
    return null;
  }
}
