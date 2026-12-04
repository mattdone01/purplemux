import type {
  IMissionAttachment,
  IMissionAttentionItem,
  IMissionComment,
  IMissionCommentDelivery,
  IMissionSnapshot,
  TMissionHistoryState,
} from '@/types/mission-control';

// The Answers section's words, filters and pure steps (ADR-0051 §7). Every served token reaches the owner through a
// label map here, and an unknown token reads as a neutral word.

const own = <T,>(map: Readonly<Record<string, T>>, key: string): T | null => (Object.hasOwn(map, key) ? map[key] : null);

export const RECENT_LIMIT = 20;

const ITEM_STATE_LABELS: Readonly<Record<string, string>> = {
  candidate: 'In review',
  open: 'Open',
  answered: 'Answered',
  resolved: 'Resolved',
  cancelled: 'Cancelled',
};

/**
 * An answered item that close-deleted or a workspace delete ended reads `cancelled` on the wire; the owner did answer,
 * so its words say how it closed (R8). Only these two closes change the words; any other token keeps the state label.
 */
const CLOSED_ANSWER_LABELS: Readonly<Record<string, string>> = {
  record: 'Answered · closed with a record',
  'workspace-deleted': 'Answered · workspace deleted',
};

/** The words of a cancelled item that the owner answered and a close ended; null for every other item. */
export const closedAnswerLabel = (state: string, closedAs: string | null | undefined): string | null =>
  (state === 'cancelled' && closedAs ? own(CLOSED_ANSWER_LABELS, closedAs) : null);

/** An item's state words; `closedAs` (served since R8) names how a cancelled item that the owner answered closed. */
export const itemStateLabel = (state: string, closedAs?: string | null): string =>
  closedAnswerLabel(state, closedAs) ?? own(ITEM_STATE_LABELS, state) ?? 'State not in the label map';

export const HISTORY_FILTERS: ReadonlyArray<{ value: TMissionHistoryState; label: string }> = [
  { value: 'closed', label: 'All closed' },
  { value: 'answered', label: 'Answered' },
  { value: 'resolved', label: 'Resolved' },
  // The cancelled filter also lists answered items that a close ended (R8): they read "Answered · ...".
  { value: 'cancelled', label: 'Cancelled or closed' },
  { value: 'open', label: 'Open' },
  { value: 'all', label: 'Everything' },
];

export const historyFilterOf = (value: unknown): TMissionHistoryState =>
  HISTORY_FILTERS.find((filter) => filter.value === value)?.value ?? 'closed';

const DELIVERY_LABELS: Readonly<Record<string, string>> = {
  pending: 'Sending to the agent',
  queued: 'Waiting for the agent tab',
  delivered: 'Delivered to the agent',
  held: 'Not delivered',
};

const ROUTE_LABELS: Readonly<Record<string, string>> = {
  asker: 'the tab that asked',
  orchestrator: 'the workspace orchestrator',
};

/** Keyed by the reason's leading token (before the first `:`). Each says whether anything still tries again. */
const HELD_REASONS: Readonly<Record<string, string>> = {
  'no-live-target': 'no agent tab is running in the workspace; it tries again every minute for 24 hours',
  'inbox-enqueue-failed': 'the agent inbox did not take the notice; it tries again every minute for 24 hours',
  'retry-window-ended': 'no agent tab took it within 24 hours; nothing tries again until you send it again',
  'inbox-item-missing': 'the delivery notice was lost; send it again to be sure',
  'stranded-in-composer': 'the notice may sit unsent in the agent\'s input box; send it again only if the agent did not see it',
  'transport-uncertain': 'it is not known whether the notice reached the agent; send it again only if the agent did not see it',
  'inbox-dropped': 'the agent inbox gave up on it after 24 hours',
};

/** One sentence for a comment's delivery; null on an agent reply, which is never delivered. */
export const commentDeliveryText = (delivery: IMissionCommentDelivery | null): string | null => {
  if (!delivery) return null;
  const word = own(DELIVERY_LABELS, delivery.state) ?? 'Delivery state not in the label map';
  const route = delivery.route ? own(ROUTE_LABELS, delivery.route) : null;
  if (delivery.state === 'held') {
    const reason = delivery.reason ? own(HELD_REASONS, delivery.reason.split(':')[0]) ?? 'the agent inbox held it' : 'no reason was recorded';
    return `${word}: ${reason}`;
  }
  return route ? `${word} (${route})` : word;
};

const isClosed = (item: IMissionAttentionItem): boolean => item.state === 'answered' || item.state === 'resolved' || item.state === 'cancelled';

/** The closed items the slim snapshot carries, newest first, at most 20. */
export const recentClosedItems = (snapshot: IMissionSnapshot): IMissionAttentionItem[] =>
  snapshot.items.filter(isClosed).sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id)).slice(0, RECENT_LIMIT);

/** The unread agent replies of an item; 0 from an older server that sends no thread summary. */
export const unreadRepliesOf = (item: { thread?: { unreadReplies: number } }): number => item.thread?.unreadReplies ?? 0;

export const itemPageUrl = (itemId: string): string => `/mission-control?view=answers&item=${encodeURIComponent(itemId)}`;

export const historyPageUrl = (): string => '/mission-control?view=history';

/**
 * A list count for a list the slim snapshot may cut (ADR-0051 §1): "N of M" when the server's total is larger, so a
 * cut list never reads as the whole; N alone when they agree, or from an older server that sends no total.
 */
export const cutCountText = (shown: number, total: number | undefined): string =>
  total !== undefined && total > shown ? `${shown} of ${total}` : `${shown}`;

export const isCutList = (shown: number, total: number | undefined): boolean => total !== undefined && total > shown;

export const historyRequestUrl = (params: { q: string; state: TMissionHistoryState; before: string | null }): string => {
  const search = new URLSearchParams({ state: params.state, limit: '20' });
  if (params.q.trim()) search.set('q', params.q.trim());
  if (params.before) search.set('before', params.before);
  return `/api/mission-control/history?${search.toString()}`;
};

export const formatBytes = (size: number): string => {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

export const isImageAttachment = (attachment: Pick<IMissionAttachment, 'mime'>): boolean =>
  attachment.mime === 'image/png' || attachment.mime === 'image/jpeg' || attachment.mime === 'image/webp';

/** The answer as words: chosen option labels, then the text. */
export const answerWords = (item: Pick<IMissionAttentionItem, 'options'>, answer: { optionIds: string[]; text: string; actionCompleted: boolean }): string => {
  const labels = answer.optionIds.map((id) => item.options.find((option) => option.id === id)?.label ?? 'An option no longer in the question');
  const parts = [...labels, ...(answer.text ? [answer.text] : []), ...(answer.actionCompleted && !labels.length && !answer.text ? ['Done'] : [])];
  return parts.join(' — ') || 'No answer text';
};

export const commentAuthorLabel = (comment: Pick<IMissionComment, 'author' | 'actor'>): string =>
  comment.author === 'owner' ? 'You' : comment.author === 'agent' ? `Agent (${comment.actor})` : 'Author not in the label map';

// ----- attachments on the client -----

export const CLIENT_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_ACCEPT = '.pdf,.txt,.md,.csv,.png,.jpg,.jpeg,.webp,.heic,.zip';
const ALLOWED_EXTENSIONS = new Set(['pdf', 'txt', 'md', 'csv', 'png', 'jpg', 'jpeg', 'webp', 'heic', 'zip']);

const REFUSAL_WORDS: Readonly<Record<string, string>> = {
  'too-large': 'The file is larger than 25 MB.',
  empty: 'The file is empty.',
  'type-not-allowed': 'This file type is not allowed. Use pdf, txt, md, csv, png, jpg, webp, heic or zip.',
  'content-mismatch': 'The file content does not match its extension.',
  'name-missing': 'The file has no name.',
};

export const attachmentRefusalText = (reason: string | null | undefined, fallback: string): string =>
  (reason ? own(REFUSAL_WORDS, reason) : null) ?? fallback;

/** The check the browser can make before an upload; null when the file may go. */
export const clientAttachmentRefusal = (file: { name: string; size: number }): string | null => {
  const extension = file.name.includes('.') ? file.name.split('.').pop()?.toLowerCase() ?? '' : '';
  if (!file.name) return attachmentRefusalText('name-missing', '');
  if (file.size === 0) return attachmentRefusalText('empty', '');
  if (file.size > CLIENT_ATTACHMENT_MAX_BYTES) return attachmentRefusalText('too-large', '');
  if (!ALLOWED_EXTENSIONS.has(extension)) return attachmentRefusalText('type-not-allowed', '');
  return null;
};

/** A pasted image has no useful name ("image.png"): it gets a stamped one so two pastes differ. */
export const pastedFileName = (mime: string, at: number): string => {
  const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
  return `pasted-${new Date(at).toISOString().replace(/[:.]/g, '-')}.${extension}`;
};
