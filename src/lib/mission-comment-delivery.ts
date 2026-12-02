import type { IEnqueueRequest } from '@/lib/inbox-store';
import type { TInboxPreflight } from '@/lib/inbox-dispatcher';
import {
  COMMENT_RETRY_MS,
  COMMENT_RETRY_WINDOW_MS,
  NO_LIVE_TARGET,
  type MissionThreadStore,
} from '@/lib/mission-thread-store';
import type { IInboxItem } from '@/types/inbox';
import type { TMissionCommentRoute } from '@/types/mission-control';

/**
 * Delivery of an owner comment (ADR-0051 §4). The comment goes to the item's asking tab when it is a live agent, else
 * to the workspace's orchestrator when it is a live agent, else it is held `no-live-target` and tried again every
 * 60 s for 24 h. The notice is a pointer: the agent pulls the thread with `purplemux mission thread <commentId>`.
 *
 * A notice the inbox drops (any reason: the tab closed, the notice went stale) or holds for a reason a later look may
 * clear (the refusal budget, 24 h undelivered, a tab that is not an agent) sends the comment back to routing inside its
 * window, avoiding the tab that failed (review r1, finding 1). A hold whose paste may have run (`stranded-in-composer`,
 * `transport-uncertain:`) or a lost notice stays held: a second notice could type twice. The owner's "Send again"
 * re-routes any held comment.
 */

export const COMMENT_DEDUPE_PREFIX = 'mission:comment:';
const COMMENT_HANDOFF_LIMIT = 20;

export type TCommentTargetState = 'live' | 'not-live' | { unknown: string };

export type TCommentThread = Pick<MissionThreadStore, 'commentsToDeliver' | 'queuedComments' | 'setCommentDelivery' | 'endExpiredRetries'>;

export interface IMissionCommentDeliveryDeps {
  thread: () => TCommentThread;
  now: () => number;
  observe: (workspaceId: string, tabId: string) => Promise<TCommentTargetState>;
  orchestratorTabId: (workspaceId: string) => Promise<string | null>;
  enqueue: (request: IEnqueueRequest<'mission'>) => Promise<{ item: IInboxItem; created: boolean }>;
  /** Drop a notice the comment no longer waits on (a held one, after a re-route). */
  withdraw: (inboxItemId: string, reason: string) => Promise<boolean>;
}

type TPreflightVerdict = Awaited<ReturnType<TInboxPreflight>>;

const heldReasonOf = (item: IInboxItem | undefined): string | null => {
  if (!item) return 'inbox-item-missing';
  if (item.state === 'held') return item.heldReason ?? 'inbox-held';
  if (item.state === 'dropped') return `inbox-dropped:${item.droppedReason ?? 'unknown'}`;
  return null;
};

export const isCommentNotice = (item: IInboxItem): boolean => item.dedupeKey.startsWith(COMMENT_DEDUPE_PREFIX);

/** The inbox's holds that a later look may clear: the refusal budget, 24 h undelivered (inbox-store `refuseInState`). */
const REFUSAL_HOLD = / \((\d+ refusals|undelivered after 24 h)\)$/;

/**
 * Whether a failed notice sends its comment back to routing: any drop, a refusal hold, or `target-not-agent`. A paste
 * that may have run and a lost notice never re-route by themselves.
 */
export const reroutesAfter = (item: IInboxItem | undefined): boolean => {
  if (!item) return false;
  if (item.state === 'dropped') return true;
  if (item.state !== 'held') return false;
  const reason = item.heldReason ?? '';
  return reason === 'target-not-agent' || REFUSAL_HOLD.test(reason);
};

export class MissionCommentDelivery {
  constructor(private readonly deps: IMissionCommentDeliveryDeps) {}

  /** Hand off every due comment: pick the live target, queue its notice, or hold it for want of one. */
  async handOff(): Promise<void> {
    const thread = this.deps.thread();
    const now = this.deps.now();
    thread.endExpiredRetries(now);
    for (const { comment, askerTabId, avoidTabId } of thread.commentsToDeliver(now, COMMENT_HANDOFF_LIMIT)) {
      const previous = comment.delivery?.state;
      if (previous !== 'pending' && previous !== 'held') continue;
      const target = await this.target(comment.workspaceId, askerTabId, avoidTabId);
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
          reason: `inbox-enqueue-failed:${error instanceof Error ? error.message : String(error)}`, inboxItemId: null,
          nextAttemptAt: now + COMMENT_RETRY_MS,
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

  /**
   * Map each waiting comment onto its notice's outcome: delivered; back to routing, avoiding the failed tab, when the
   * notice dropped or held for a reason a later look may clear and the window is open; else held with the reason.
   */
  async sync(items: ReadonlyMap<string, IInboxItem>): Promise<void> {
    const thread = this.deps.thread();
    const now = this.deps.now();
    for (const waiting of thread.queuedComments()) {
      const item = items.get(waiting.inboxItemId);
      if (item?.state === 'queued') continue;
      if (item?.state === 'delivered') {
        thread.setCommentDelivery(waiting.id, { state: 'delivered', deliveredAt: item.deliveredAt ?? this.deps.now(), reason: null }, 'queued');
        continue;
      }
      const reason = heldReasonOf(item);
      if (reroutesAfter(item) && now - waiting.retrySince < COMMENT_RETRY_WINDOW_MS) {
        const moved = thread.setCommentDelivery(waiting.id, {
          state: 'pending', route: null, tabId: null, reason: `rerouted:${reason}`, inboxItemId: null, nextAttemptAt: null,
          avoidTabId: waiting.tabId,
        }, 'queued');
        // A held notice would sit at the head of the failed tab's queue: withdraw it. The preflight refuses it anyway.
        if (moved && item?.state === 'held') await this.deps.withdraw(item.id, 'mission-comment-rerouted');
        continue;
      }
      thread.setCommentDelivery(waiting.id, { state: 'held', reason, nextAttemptAt: null }, 'queued');
    }
  }

  /**
   * The asker, else the orchestrator, each when it is a live agent. The tab whose notice last failed goes last: it is
   * chosen again only when no other target is live (a busy asker in a workspace with no orchestrator).
   */
  private async target(
    workspaceId: string,
    askerTabId: string | null,
    avoidTabId: string | null,
  ): Promise<{ route: TMissionCommentRoute; tabId: string } | null> {
    const orchestrator = await this.deps.orchestratorTabId(workspaceId);
    const candidates: Array<{ route: TMissionCommentRoute; tabId: string }> = [];
    if (askerTabId) candidates.push({ route: 'asker', tabId: askerTabId });
    if (orchestrator && orchestrator !== askerTabId) candidates.push({ route: 'orchestrator', tabId: orchestrator });
    const ordered = [...candidates.filter((c) => c.tabId !== avoidTabId), ...candidates.filter((c) => c.tabId === avoidTabId)];
    for (const candidate of ordered) {
      if (await this.deps.observe(workspaceId, candidate.tabId) === 'live') return candidate;
    }
    return null;
  }
}
