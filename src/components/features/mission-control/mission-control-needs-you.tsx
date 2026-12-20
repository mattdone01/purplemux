import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { AlertCircle, Check, History, MessageSquare, RefreshCw, Send, TriangleAlert } from 'lucide-react';
import { aedtClock, aedtTime } from '@/components/features/mission-control/board-model';
import {
  closedAnswerLabel,
  historyPageUrl,
  itemPageUrl,
  itemStateLabel,
  recentClosedItems,
  unreadRepliesOf,
} from '@/components/features/mission-control/answers-model';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import MissionControlAnswerCard, {
  AnsweredByRuleBadge,
  FollowedByNote,
  MissionControlAutoAnswerCard,
} from '@/components/features/mission-control/mission-control-answer-card';
import QuestionMarkdown from '@/components/features/mission-control/question-markdown';
import { Textarea } from '@/components/ui/textarea';
import { readMarkRequest } from '@/components/features/mission-control/mission-thread';
import { AnswersByClassStrip } from '@/components/features/mission-control/attention-class-view';
import { ReceiptChip, YourAnswersSection, useReceiptNow } from '@/components/features/mission-control/receipt-faces';
import { isRuleAnswer, yourAnswerLabel } from '@/components/features/mission-control/receipt-faces-model';
import { ATTENTION_CLASS_KEYS, ATTENTION_CLASS_LABELS, attentionClassKey } from '@/lib/attention-class';
import type { TAttentionClassKey } from '@/lib/attention-class';
import { createMissionDraft, createMissionSubmissionId, isMissionHumanInboxItem } from '@/components/features/mission-control/mission-control-utils';
import type { IMissionDraft, IMissionDraftPatch } from '@/components/features/mission-control/mission-control-utils';
import type {
  IMissionAttentionItem,
  IMissionAutoAnsweredItem,
  IMissionSnapshot,
  IMissionUnreadReplyThread,
  IMissionWorkspaceView,
} from '@/types/mission-control';
import { AUTO_ANSWERED_LIMIT } from '@/types/mission-control';

export const SectionHeading = ({
  title,
  count,
  description,
  action,
}: {
  title: string;
  count?: number | string;
  description: string;
  action?: ReactNode;
}) => (
  <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
    <div>
      <div className="flex items-center gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {count !== undefined && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
            {count}
          </span>
        )}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{description}</p>
    </div>
    {action && <div className="flex items-center gap-2">{action}</div>}
  </div>
);

export const EmptyPanel = ({ children }: { children: ReactNode }) => (
  <div className="rounded-lg border border-dashed border-foreground/15 px-4 py-8 text-center text-sm text-muted-foreground">
    {children}
  </div>
);

interface INeedsYouGroup {
  workspaceId: string;
  workspace: IMissionWorkspaceView | undefined;
  items: IMissionAttentionItem[];
}

/** Oldest question first inside a workspace; the workspace holding the oldest question leads. */
export const needsYouGroups = (
  items: IMissionAttentionItem[],
  workspaces: IMissionWorkspaceView[],
): INeedsYouGroup[] => {
  const grouped = new Map<string, IMissionAttentionItem[]>();
  for (const item of items) {
    grouped.set(item.workspaceId, [...(grouped.get(item.workspaceId) ?? []), item]);
  }
  return [...grouped.entries()]
    .map(([workspaceId, groupedItems]) => ({
      workspaceId,
      workspace: workspaces.find((workspace) => workspace.workspaceId === workspaceId),
      items: [...groupedItems].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)),
    }))
    .sort((left, right) => left.items[0].createdAt - right.items[0].createdAt
      || left.workspaceId.localeCompare(right.workspaceId));
};

interface INeedsYouClassGroup {
  attentionClass: TAttentionClassKey;
  workspaces: INeedsYouGroup[];
}

/** Classes in ADR-0031 order (money first, unclassified last); the workspace grouping holds inside each class. */
export const needsYouClassGroups = (
  items: IMissionAttentionItem[],
  workspaces: IMissionWorkspaceView[],
): INeedsYouClassGroup[] => ATTENTION_CLASS_KEYS
  .map((attentionClass) => ({
    attentionClass,
    workspaces: needsYouGroups(items.filter((item) => attentionClassKey(item.class) === attentionClass), workspaces),
  }))
  .filter((group) => group.workspaces.length > 0);

/**
 * ADR-0031: what the bookkeeping rule answered in the last 7 days, newest first. Nothing renders
 * when there is none, or when an older server does not send the list.
 */
export const AutoAnsweredSection = ({
  entries,
  workspaces,
}: {
  entries: IMissionAutoAnsweredItem[] | undefined;
  workspaces: IMissionWorkspaceView[];
}) => {
  if (!entries?.length) return null;
  const sorted = [...entries].sort((left, right) => right.at - left.at || left.itemId.localeCompare(right.itemId));
  return (
    <div className="min-w-0 space-y-3" data-auto-answered-section>
      <SectionHeading
        title="Auto-answered"
        count={sorted.length >= AUTO_ANSWERED_LIMIT ? `${AUTO_ANSWERED_LIMIT}+` : sorted.length}
        description="Bookkeeping items the fleet rule answered with their stated default in the last 7 days."
      />
      <div className="grid min-w-0 gap-3 xl:grid-cols-2">
        {sorted.map((entry) => (
          <MissionControlAutoAnswerCard
            key={entry.itemId}
            entry={entry}
            workspaceName={workspaces.find((workspace) => workspace.workspaceId === entry.workspaceId)?.name ?? entry.workspaceId}
          />
        ))}
      </div>
    </div>
  );
};

/** A thread link with its reply count and the unread badge; nothing for an item with no reply yet. */
export const ThreadLink = ({ item }: { item: IMissionAttentionItem }) => {
  const comments = item.thread?.comments ?? 0;
  const unread = unreadRepliesOf(item);
  return (
    <Link href={itemPageUrl(item.id)} shallow className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      data-thread-link={item.id}>
      <MessageSquare className="h-3.5 w-3.5" />
      {comments > 0 ? `Thread (${comments})` : 'Open the thread'}
      {unread > 0 && <span className="rounded bg-ui-blue/15 px-1.5 py-0.5 text-ui-blue" data-unread={unread}>{unread} new</span>}
    </Link>
  );
};

/**
 * ADR-0051 §7: the closed items the slim snapshot carries (at most 20), newest first, each opening its item page, then
 * the link to History. An older server sends every item and no `historyTotal`: the link shows no count.
 */
export const RecentSection = ({ snapshot }: { snapshot: IMissionSnapshot }) => {
  const recent = recentClosedItems(snapshot);
  const name = (workspaceId: string) => snapshot.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.name ?? workspaceId;
  // A row carries its answer's state chip (design §5); an item with no answer, or a server with no receipt, has none.
  const answerOf = (item: IMissionAttentionItem) => snapshot.answers.find((answer) => answer.id === item.answerId) ?? null;
  const now = useReceiptNow(recent.flatMap((item) => answerOf(item)?.receipt ?? []), snapshot.generatedAt);
  return (
    <div className="min-w-0 space-y-3" data-recent-section>
      <SectionHeading title="Recent" count={recent.length} description="The last answered, resolved or cancelled items. Open one to read or add to its thread." />
      {recent.length === 0 ? (
        <EmptyPanel>No closed items yet.</EmptyPanel>
      ) : (
        <ul className="space-y-2">
          {recent.map((item) => (
            <li key={item.id} data-recent-item={item.id}>
              <Link href={itemPageUrl(item.id)} shallow className="block min-w-0 rounded-lg border p-3 hover:bg-muted/40">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span className="rounded bg-muted px-1.5 py-0.5">{itemStateLabel(item.state, item.closedAs)}</span>
                  {answerOf(item)?.receipt && (
                    <ReceiptChip label={yourAnswerLabel(
                      { item, answer: answerOf(item), receipt: answerOf(item)?.receipt ?? null, delivery: null },
                      { workspaceName: name(item.workspaceId), resolution: item.resolution },
                      now,
                    )} />
                  )}
                  {isRuleAnswer(item, answerOf(item)) && <AnsweredByRuleBadge />}
                  <span>{name(item.workspaceId)}</span>
                  <span>{aedtTime(item.updatedAt)}</span>
                  {(item.thread?.comments ?? 0) > 0 && <span className="inline-flex items-center gap-1"><MessageSquare className="h-3 w-3" />{item.thread?.comments}</span>}
                  {unreadRepliesOf(item) > 0 && <span className="rounded bg-ui-blue/15 px-1.5 py-0.5 text-ui-blue" data-unread={unreadRepliesOf(item)}>{unreadRepliesOf(item)} new</span>}
                </div>
                <p className="mt-1 break-words text-sm font-medium">{item.title}</p>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <Link href={historyPageUrl()} shallow className="inline-flex items-center gap-1.5 text-sm text-ui-blue hover:underline" data-history-link>
        <History className="h-4 w-4" />
        {snapshot.historyTotal === undefined ? 'History' : `History (${snapshot.historyTotal})`}
      </Link>
    </div>
  );
};

interface INeedsYouHandlers {
  drafts: Record<string, IMissionDraft>;
  onDraftChange: (item: IMissionAttentionItem, patch: IMissionDraftPatch) => void;
  onAdoptCurrent: (itemId: string) => void;
  onSubmit: (item: IMissionAttentionItem) => void;
  onComment?: (item: IMissionAttentionItem) => void;
  commentingItemId?: string | null;
  commentNotices?: Record<string, string>;
}

/**
 * Interactive card surfaced inside Needs you when an agent replies on an answered/resolved/cancelled item's thread.
 * Shows the agent's latest reply inline, an inline reply box (delivering straight back to the agent and marking read),
 * and a one-click "Mark read" button to dismiss FYI replies.
 */
export const UnreadReplyCard = ({
  entry,
  workspaceName,
  onMutated,
}: {
  entry: IMissionUnreadReplyThread;
  workspaceName: string;
  onMutated: () => void;
}) => {
  const [replyText, setReplyText] = useState('');
  const [submissionId, setSubmissionId] = useState(() => createMissionSubmissionId());
  const [busy, setBusy] = useState<'reply' | 'read' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleTextChange = (next: string) => {
    if (error) setSubmissionId(createMissionSubmissionId());
    setReplyText(next);
    setError(null);
  };

  const handleSendReply = async () => {
    const trimmed = replyText.trim();
    if (!trimmed || busy) return;
    setBusy('reply');
    setError(null);
    try {
      const response = await fetch(`/api/mission-control/items/${encodeURIComponent(entry.itemId)}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ submissionId, text: trimmed, attachmentIds: [] }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      setReplyText('');
      setSubmissionId(createMissionSubmissionId());
      onMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reply could not be sent');
    } finally {
      setBusy(null);
    }
  };

  const handleMarkRead = async () => {
    if (busy) return;
    setBusy('read');
    setError(null);
    try {
      const request = readMarkRequest(entry.itemId, entry.lastReplyAt);
      const response = await fetch(request.url, request.init);
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || `HTTP ${response.status}`);
      }
      onMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not mark reply read');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="min-w-0 space-y-3 rounded-lg border border-ui-blue/40 bg-ui-blue/5 p-4"
      data-unread-reply-card={entry.itemId}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded bg-ui-blue/15 px-1.5 py-0.5 font-medium text-ui-blue" data-unread={entry.unreadCount}>
            {entry.unreadCount === 1 ? 'New agent reply' : `${entry.unreadCount} new agent replies`}
          </span>
          <span className="rounded bg-muted px-1.5 py-0.5">{itemStateLabel(entry.state, entry.closedAs)}</span>
          <span className="font-medium text-foreground">{workspaceName}</span>
          <span>{aedtTime(entry.lastReplyAt)}</span>
        </div>
        <Link href={itemPageUrl(entry.itemId)} shallow className="inline-flex items-center gap-1 text-ui-blue hover:underline" data-thread-link={entry.itemId}>
          <MessageSquare className="h-3.5 w-3.5" />
          Open full thread ({entry.totalComments})
        </Link>
      </div>

      <div>
        <Link href={itemPageUrl(entry.itemId)} shallow className="break-words text-sm font-semibold hover:underline">
          {entry.title || entry.itemId}
        </Link>
        {entry.answerSummary && (
          <p className="mt-1 break-words text-xs text-muted-foreground">
            <span className="font-medium">You previously answered:</span> {entry.answerSummary}
          </p>
        )}
      </div>

      <div className="rounded-md border border-foreground/10 bg-background/80 p-3 text-sm" data-unread-reply-body>
        {entry.lastReplyText ? (
          <QuestionMarkdown text={entry.lastReplyText} />
        ) : (
          <p className="text-muted-foreground">The agent replied with an attachment. Open the full thread to view it.</p>
        )}
      </div>

      <div className="space-y-2">
        <Textarea
          value={replyText}
          maxLength={8000}
          disabled={busy !== null}
          onChange={(event) => handleTextChange(event.target.value)}
          placeholder="Reply to the agent on this thread…"
          className="min-h-16 resize-y bg-background text-sm"
          data-unread-reply-input={entry.itemId}
        />
        {error && <p role="alert" className="text-xs text-ui-red">{error}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onClick={() => void handleMarkRead()}
            data-unread-reply-mark-read={entry.itemId}
          >
            <Check className="h-3.5 w-3.5" />
            {busy === 'read' ? 'Marking…' : 'Mark read'}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy !== null || !replyText.trim()}
            onClick={() => void handleSendReply()}
            data-unread-reply-send={entry.itemId}
          >
            <Send className="h-3.5 w-3.5" />
            {busy === 'reply' ? 'Sending…' : 'Send reply'}
          </Button>
        </div>
      </div>
    </div>
  );
};

const HEADING_ID = 'needs-you-heading';
const TITLE = 'Needs you';
const DESCRIPTION = 'Decisions and actions explicitly escalated for you.';

export const missionItemAnchor = (itemId: string): string => `mission-item-${itemId}`;

const ITEM_STATE_WORDS: Readonly<Record<string, string>> = {
  candidate: 'waiting for review before it reaches you',
  open: 'open, not for you',
  answered: 'answered',
  resolved: 'resolved',
  cancelled: 'cancelled',
};

const itemStateWords = (state: string, closedAs?: string | null): string => closedAnswerLabel(state, closedAs)?.toLowerCase()
  ?? (Object.hasOwn(ITEM_STATE_WORDS, state) ? ITEM_STATE_WORDS[state] : 'in a state not in the label map');

/** `?item=<id>` from the board: the card scrolls into view and is ringed; an item no longer open says so. */
const FocusNotice = ({ snapshot, focusItemId, open }: { snapshot: IMissionSnapshot; focusItemId: string; open: boolean }) => {
  useEffect(() => {
    if (open) document.getElementById(missionItemAnchor(focusItemId))?.scrollIntoView({ block: 'start' });
  }, [focusItemId, open]);
  if (open) return null;
  const item = snapshot.items.find((candidate) => candidate.id === focusItemId);
  return (
    <div role="status" className="space-y-1 rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground" data-focus-missing={focusItemId}>
      <p>{item ? `"${item.title}" no longer needs an answer here (${itemStateWords(item.state, item.closedAs)}).` : `Item ${focusItemId} is not in this Mission Control snapshot.`}</p>
      {/* An earlier item that a follow-up resolved links to the item that asks again (ADR-0037 amendment D2). */}
      {item && <FollowedByNote item={item} />}
    </div>
  );
};

const NeedsYouList = ({
  snapshot,
  drafts,
  focusItemId,
  refreshing,
  lastSyncedAt,
  onRetry,
  onDraftChange,
  onAdoptCurrent,
  onSubmit,
  onComment,
  commentingItemId = null,
  commentNotices = {},
}: INeedsYouHandlers & {
  snapshot: IMissionSnapshot;
  focusItemId: string | null;
  refreshing: boolean;
  lastSyncedAt: number | null;
  onRetry: () => void;
}) => {
  const [markingAllRead, setMarkingAllRead] = useState(false);
  const items = snapshot.items.filter(isMissionHumanInboxItem);
  const openItemIds = new Set(items.map((item) => item.id));
  const unreadThreads = snapshot.unreadReplyThreads ?? [];
  const unreadByItemId = new Map(unreadThreads.map((entry) => [entry.itemId, entry]));
  const closedUnreadReplies = unreadThreads.filter((entry) => !openItemIds.has(entry.itemId));
  const totalNeedsYou = items.length + closedUnreadReplies.length;
  const workspaceNameOf = (workspaceId: string) =>
    snapshot.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.name ?? workspaceId;
  const syncedAt = lastSyncedAt ?? snapshot.generatedAt;
  const handleMarkAllRepliesRead = async () => {
    if (markingAllRead || closedUnreadReplies.length === 0) return;
    setMarkingAllRead(true);
    try {
      await Promise.all(closedUnreadReplies.map((entry) => {
        const request = readMarkRequest(entry.itemId, entry.lastReplyAt);
        return fetch(request.url, request.init).catch(() => undefined);
      }));
      onRetry();
    } finally {
      setMarkingAllRead(false);
    }
  };
  return (
    <>
      {focusItemId && <FocusNotice snapshot={snapshot} focusItemId={focusItemId} open={items.some((item) => item.id === focusItemId)} />}
      <div id={HEADING_ID}>
        <SectionHeading
          title={TITLE}
          count={totalNeedsYou}
          description={DESCRIPTION}
          action={(
            <>
              <span className="text-xs text-muted-foreground" data-mission-synced-at>
                {refreshing ? 'Refreshing…' : `Updated ${aedtClock(syncedAt)}`}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRetry}
                disabled={refreshing}
                aria-label="Refresh questions"
                data-mission-refresh
              >
                <RefreshCw className={`h-3.5 w-3.5${refreshing ? ' animate-spin' : ''}`} />
                Refresh
              </Button>
            </>
          )}
        />
      </div>
      <AnswersByClassStrip rows={snapshot.answersByClass} generatedAt={snapshot.generatedAt} />
      {totalNeedsYou === 0 ? (
        <EmptyPanel>No confirmed questions need an answer.</EmptyPanel>
      ) : (
        <>
          {needsYouClassGroups(items, snapshot.workspaces).map(({ attentionClass, workspaces }) => (
            <div key={attentionClass} className="min-w-0 space-y-3" data-attention-class-group={attentionClass}>
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {ATTENTION_CLASS_LABELS[attentionClass]}
              </h3>
              {workspaces.map(({ workspaceId, workspace, items: groupItems }) => (
                <div key={workspaceId} className="min-w-0 space-y-3">
                  <p className="break-words text-xs font-medium text-muted-foreground">{workspace?.name ?? workspaceId}</p>
                  <div className="grid min-w-0 gap-3 xl:grid-cols-2">
                    {groupItems.map((item) => {
                      // Every open owner item shows, whatever its kind (vel-MC-ACT): one the page holds no draft for yet
                      // (the first render of a new snapshot, or a draft the page dropped) renders from a fresh one,
                      // never as a count with no card.
                      const draft = drafts[item.id] ?? createMissionDraft(item);
                      const openReply = unreadByItemId.get(item.id);
                      return (
                        <div key={item.id} id={missionItemAnchor(item.id)} data-mission-item={item.id}
                          className={item.id === focusItemId ? 'min-w-0 scroll-mt-4 rounded-lg ring-2 ring-ui-blue/60' : 'min-w-0'}>
                          {openReply && (
                            <div className="mb-2 space-y-1.5 rounded-lg border border-ui-blue/40 bg-ui-blue/5 p-3 text-sm" data-open-unread-reply={item.id}>
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                                <span className="font-medium text-ui-blue">
                                  New agent note in thread ({aedtTime(openReply.lastReplyAt)})
                                </span>
                                <Link href={itemPageUrl(item.id)} shallow className="text-ui-blue hover:underline">
                                  Open thread ({openReply.totalComments})
                                </Link>
                              </div>
                              {openReply.lastReplyText ? (
                                <QuestionMarkdown text={openReply.lastReplyText} />
                              ) : (
                                <p className="text-xs text-muted-foreground">The agent added an attachment in the thread.</p>
                              )}
                            </div>
                          )}
                          <MissionControlAnswerCard
                            draft={draft}
                            workspaceName={workspace?.name ?? item.workspaceId}
                            onChange={(patch) => onDraftChange(item, patch)}
                            onAdoptCurrent={() => onAdoptCurrent(item.id)}
                            onSubmit={() => onSubmit(item)}
                            onComment={onComment ? () => onComment(item) : undefined}
                            commenting={commentingItemId === item.id}
                            commentNotice={commentNotices[item.id] ?? null}
                          />
                          <div className="mt-1.5"><ThreadLink item={item} /></div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          ))}
          {closedUnreadReplies.length > 0 && (
            <div className="min-w-0 space-y-3" data-unread-replies-section>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-ui-blue">
                  Agent replies on previous questions ({closedUnreadReplies.length})
                </h3>
                {closedUnreadReplies.length > 1 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={markingAllRead}
                    onClick={() => void handleMarkAllRepliesRead()}
                    data-unread-replies-mark-all
                  >
                    <Check className="h-3.5 w-3.5" />
                    {markingAllRead ? 'Marking all…' : 'Mark all read'}
                  </Button>
                )}
              </div>
              <div className="grid min-w-0 gap-3 xl:grid-cols-2">
                {closedUnreadReplies.map((entry) => (
                  <UnreadReplyCard
                    key={entry.itemId}
                    entry={entry}
                    workspaceName={workspaceNameOf(entry.workspaceId)}
                    onMutated={onRetry}
                  />
                ))}
              </div>
            </div>
          )}
        </>
      )}
      <YourAnswersSection snapshot={snapshot} />
      <AutoAnsweredSection entries={snapshot.autoAnswered} workspaces={snapshot.workspaces} />
      <RecentSection snapshot={snapshot} />
    </>
  );
};

interface IMissionControlNeedsYouProps extends INeedsYouHandlers {
  snapshot: IMissionSnapshot | null;
  /** The item `?item=<id>` names: its card is scrolled to and ringed. */
  focusItemId?: string | null;
  loading: boolean;
  unsupported: boolean;
  error: string | null;
  refreshing: boolean;
  lastSyncedAt?: number | null;
  onRetry: () => void;
}

const MissionControlNeedsYou = ({
  snapshot,
  loading,
  unsupported,
  error,
  refreshing,
  lastSyncedAt = null,
  onRetry,
  focusItemId = null,
  ...handlers
}: IMissionControlNeedsYouProps) => {
  let body: ReactNode;
  if (snapshot) {
    body = (
      <>
        {error && (
          <div role="status" className="flex items-start gap-2 rounded-md border border-ui-red/20 bg-ui-red/5 px-3 py-2 text-sm text-ui-red">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words">Live refresh failed: {error}. Showing the last confirmed snapshot.</span>
          </div>
        )}
        <NeedsYouList
          snapshot={snapshot}
          focusItemId={focusItemId}
          refreshing={refreshing}
          lastSyncedAt={lastSyncedAt}
          onRetry={onRetry}
          {...handlers}
        />
      </>
    );
  } else {
    const retry = (
      <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={refreshing} className="w-full shrink-0 sm:w-auto">
        <RefreshCw className="h-4 w-4" />Retry
      </Button>
    );
    let state: ReactNode;
    if (loading) {
      state = (
        <div role="status" aria-live="polite" className="space-y-3">
          <span className="sr-only">Loading the questions that need you…</span>
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </div>
      );
    } else if (unsupported) {
      state = (
        <div role="status" className="flex flex-col gap-3 rounded-lg border border-ui-amber/30 bg-ui-amber/5 px-4 py-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <span className="flex min-w-0 items-start gap-2">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-ui-amber" />
            <span className="min-w-0 break-words">This PurpleMux server does not expose the Mission Control API, so open questions cannot be shown.</span>
          </span>
          {retry}
        </div>
      );
    } else {
      state = (
        <div role="alert" className="flex flex-col gap-3 rounded-lg border border-ui-red/20 bg-ui-red/5 px-4 py-3 text-sm text-ui-red sm:flex-row sm:items-center sm:justify-between">
          <span className="flex min-w-0 items-start gap-2">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span className="min-w-0 break-words">Questions could not load: {error || 'the server did not return a snapshot'}.</span>
          </span>
          {retry}
        </div>
      );
    }
    body = (
      <>
        <div id={HEADING_ID}>
          <SectionHeading title={TITLE} description={DESCRIPTION} />
        </div>
        {state}
      </>
    );
  }

  return (
    <section className="min-w-0 space-y-3" aria-labelledby={HEADING_ID}>
      {body}
    </section>
  );
};

export default MissionControlNeedsYou;
