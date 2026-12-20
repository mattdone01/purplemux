import type { TCliState } from '@/types/timeline';

export type TMissionRunState = 'running' | 'waiting' | 'completed' | 'cancelled';
export type TMissionActivity = 'active' | 'waiting' | 'dormant' | 'unknown';
export type TMissionItemState = 'candidate' | 'open' | 'answered' | 'resolved' | 'cancelled';
export type TMissionDeliveryState = 'queued' | 'dispatching' | 'submitted' | 'acknowledged' | 'held' | 'failed';
export type TMissionConfidence = 'confirmed' | 'provisional' | 'unknown';
export type TMissionCandidateReason = 'workspace-issue' | 'legacy-review' | 'historical-context';
export type TMissionHumanNeed = 'decision' | 'approval' | 'information' | 'external-action';
/** Producer-set attention class (ADR-0031); the server never guesses one. */
export type TAttentionClass = 'money' | 'irreversible' | 'scope' | 'bookkeeping';

export interface IMissionBinding {
  tabId: string;
  providerId: string;
  sessionId: string;
  generation: number;
  runtimeGeneration: string | null;
}

export interface IMissionEvidence {
  source: 'agent' | 'standup' | 'harness' | 'bootstrap';
  sourceId: string;
  observedAt: number;
  confidence: TMissionConfidence;
  /** Who wrote the standup this evidence came from, when a service token did: `svc:<name>`. */
  reportedBy?: string;
}

export interface IMissionEpic {
  id: string;
  title: string;
  url: string | null;
}

export interface IMissionRun {
  id: string;
  workspaceId: string;
  revision: number;
  objective: string;
  epic: IMissionEpic | null;
  phase: string | null;
  state: TMissionRunState;
  nextStep: string | null;
  binding: IMissionBinding | null;
  evidence: IMissionEvidence;
  closeoutPending: boolean;
  storyCounts: { total: number; done: number; blocked: number } | null;
  lastProgressAt: number | null;
  createdAt: number;
  updatedAt: number;
}

/** How the owner answers a format-2 question (ADR-0037 §1). A v1 item has none; see `effectiveAnswerType`. */
export type TMissionAnswerType = 'single' | 'multi' | 'confirm' | 'text' | 'action-done';

export interface IMissionOption {
  id: string;
  label: string;
  /** v1 only. */
  description?: string;
  /** v2: one line, what choosing this option does. */
  consequence?: string;
  /** v2: the asking agent's pick; at most one on `single` and `confirm`. */
  recommended?: boolean;
  /** v2: choosing this option requires text. */
  needsText?: boolean;
}

export interface IMissionEvidenceLink {
  label: string;
  url: string;
}

export interface IMissionQuestion {
  /** 2 for the ADR-0037 format; absent on a v1 question. */
  formatVersion?: 2;
  kind: 'question' | 'action';
  title: string;
  context: string;
  storyIds: string[];
  options: IMissionOption[];
  /** v1 free text; a v2 question stores null and states `recommendationWhy` instead. */
  recommendation: string | null;
  blockingScope: 'none' | 'story' | 'run';
  canContinue: boolean;
  decision?: string;
  whyNow?: string;
  answerType?: TMissionAnswerType;
  recommendationWhy?: string;
  evidence?: IMissionEvidenceLink[];
  /** The draft as the agent wrote it, kept when the curator reshaped it (ADR-0037 §3). */
  source?: Record<string, unknown>;
}

/** One rule a question breaks: the field, what was measured, and the limit (ADR-0037 §2). */
export interface IMissionQuestionDefect {
  field: string;
  measured: string;
  limit: string;
  message: string;
}

/**
 * What one `attention.updated` changed (ADR-0037 §4). `compatible` holds when the decision and the
 * answer type are unchanged and no option was removed; only then does an answer made on an older
 * revision still apply.
 */
export interface IMissionQuestionChanges {
  fromRevision: number;
  toRevision: number;
  compatible: boolean;
  decision: { from: string; to: string } | null;
  answerType: { from: TMissionAnswerType; to: TMissionAnswerType } | null;
  options: {
    added: string[];
    removed: string[];
    /** Wording changes of a kept option: its label or consequence, and `needsText` when that flipped. */
    relabelled: Array<{ id: string; from: string; to: string; needsText?: { from: boolean; to: boolean } }>;
  };
  /** The recommended option ids, when they moved. */
  recommended: { from: string[]; to: string[] } | null;
  /** `recommendationWhy` on v2, `recommendation` on v1. */
  recommendation: boolean;
  whyNow: boolean;
  /** The v2 title (on v1 the title is the decision). */
  title: boolean;
  context: boolean;
  evidence: boolean;
  /** Revisions in the range with no stored record (written before ADR-0037, or by the server); each counts as incompatible. */
  unrecorded: number[];
}

/** What waiting on this item costs, from the ledger (ADR-HFL-11 §1); absent until the ledger serves it, never 0. */
export interface IMissionBlockedCost {
  items: number;
  hours: number;
  critical: boolean;
}

/** Optional producer fields of `attention.opened` / `attention.updated` (ADR-0031); stored inside `question_json`. */
export interface IMissionAttentionClassInput {
  class?: TAttentionClass;
  /** One of `options[].id`; refused on an `action` item. */
  defaultOptionId?: string;
}

/** What the bookkeeping rule applied, under which rule version, and when (ADR-0031 §7). */
export interface IMissionAutoAnswer {
  rule: string;
  ruleVersion: number;
  appliedOptionId: string;
  at: number;
  note: string;
}

/** A fleet standing-order proposal's record (ADR-0041 §1 amendment D7). */
export const SO_PROPOSAL_STATES = ['open', 'filed', 'declined', 'expired', 'withdrawn', 'not-filed'] as const;
export type TSoProposalState = (typeof SO_PROPOSAL_STATES)[number];

export interface IMissionSoProposalRecord {
  itemId: string;
  workspaceId: string;
  proposerTabId: string;
  text: string;
  scope: string;
  checkName: string;
  cites: string | null;
  state: TSoProposalState;
  answerId: string | null;
  orderId: string | null;
  /** The sentence the owner reads; never a code. */
  reason: string | null;
  /** The code behind a `not-filed` reason (ADR-0041 D7 rule 6), recorded for the audit and never served on the item. */
  reasonCode: string | null;
  createdAt: number;
  decidedAt: number | null;
}

/** What an item serves of its proposal: the outcome the owner reads on the card. `reason` is a sentence, never a code. */
export interface IMissionSoProposalView {
  state: TSoProposalState;
  orderId: string | null;
  reason: string | null;
}

export type TMissionHumanReviewInput =
  | {
      humanNeed: 'none';
      handling: string;
      reviewerTabId: string;
    }
  | {
      humanNeed: TMissionHumanNeed;
      humanReason: string;
      handling: string;
      reviewerTabId: string;
    };

export type TMissionHumanReview = TMissionHumanReviewInput & {
  binding: IMissionBinding;
  eventId: string;
  reviewedAt: number;
};

export interface IMissionHumanInboxPolicy {
  version: 1;
  legacyReviewPending: number;
  guidance?: string;
}

/** A served item: the question with its evidence links as `evidenceLinks`, since `evidence` is the item's provenance. */
export interface IMissionAttentionItem extends Omit<IMissionQuestion, 'evidence'> {
  id: string;
  workspaceId: string;
  runId: string;
  revision: number;
  state: TMissionItemState;
  evidence: IMissionEvidence;
  answerId: string | null;
  resolution: string | null;
  /**
   * How the item closed (R8): the closed mark of its current answer, else its own close. `record` or
   * `workspace-deleted` on a `cancelled` item means the owner answered and a close ended the item, not the agent.
   * Null while the item is open or when it has no answer. Absent from an older server.
   */
  closedAs?: TMissionClosedAs | null;
  humanReview: TMissionHumanReview | null;
  candidateReason: TMissionCandidateReason | null;
  class: TAttentionClass | null;
  defaultOptionId: string | null;
  /** The bookkeeping rule's record when the rule answered this item (ADR-0031 §7); null otherwise. */
  autoAnswer: IMissionAutoAnswer | null;
  /** The question's `evidence` links (ADR-0037 §1); empty on a v1 question. */
  evidenceLinks: IMissionEvidenceLink[];
  /** Format-2 findings on a v1 question (ADR-0037 §2); empty on a v2 question. */
  lint: IMissionQuestionDefect[];
  /** The latest `attention.updated` record (ADR-0037 §4); null when the item was never updated since ADR-0037. */
  changes: IMissionQuestionChanges | null;
  blocked?: IMissionBlockedCost;
  /** Owner messages the curator read as an answer to this item (story 23): links, never answers. Absent when none. */
  suggestedAnswers?: IMissionAnswerSuggestion[];
  /**
   * The fleet standing-order proposal this item asks about (ADR-0041 §1 amendment D7); null on every other item.
   * Optional only for an item built by a release that did not serve it.
   */
  proposal?: IMissionSoProposalView | null;
  /** The answered item this item follows up (ADR-0037 amendment D2), with the owner's answer to it; null when none. */
  followsUp: IMissionFollowsUp | null;
  /** The item that follows this item up (ADR-0037 amendment D2); null when none. */
  followedBy: IMissionFollowedBy | null;
  /** The reply thread's counts (ADR-0051 §1). Absent from an older server. */
  thread?: IMissionThreadSummary;
  createdAt: number;
  updatedAt: number;
}

/** The counts of an item's reply thread (ADR-0051 §1). */
export interface IMissionThreadSummary {
  comments: number;
  attachments: number;
  /** Agent comments created after the owner's last read or human answer on the item. */
  unreadReplies: number;
  lastCommentAt: number | null;
}

/**
 * Summary of an item with at least one unread agent reply in its thread, served on the slim owner snapshot so
 * agent follow-up replies on closed (or open) items reappear directly in Needs you regardless of `closedLimit`.
 */
export interface IMissionUnreadReplyThread {
  itemId: string;
  workspaceId: string;
  title: string;
  state: TMissionItemState;
  closedAs?: TMissionClosedAs | null;
  unreadCount: number;
  totalComments: number;
  lastReplyId: string;
  lastReplyActor: string;
  lastReplyText: string;
  lastReplyAt: number;
  answerSummary: string | null;
}

/** A durable file on an answer or a comment (ADR-0051 §5). */
export interface IMissionAttachment {
  id: string;
  filename: string;
  size: number;
  mime: string;
  createdAt: number;
  url: string;
  /** CLI reads only: the absolute path on the server host. */
  path?: string;
}

export type TMissionCommentAuthor = 'owner' | 'agent';
export type TMissionCommentDeliveryState = 'pending' | 'queued' | 'delivered' | 'held';
export type TMissionCommentRoute = 'asker' | 'orchestrator';

export interface IMissionCommentDelivery {
  state: TMissionCommentDeliveryState;
  route: TMissionCommentRoute | null;
  tabId: string | null;
  reason: string | null;
  deliveredAt: number | null;
}

/** One reply on an item's thread (ADR-0051 §4). */
export interface IMissionComment {
  id: string;
  itemId: string;
  workspaceId: string;
  author: TMissionCommentAuthor;
  actor: string;
  text: string;
  attachments: IMissionAttachment[];
  createdAt: number;
  /** Null on an agent comment: it is not delivered to a tab. */
  delivery: IMissionCommentDelivery | null;
}

export interface IMissionCommentRequest {
  submissionId: string;
  text: string;
  attachmentIds: string[];
}

export interface IMissionCommentResponse {
  comment: IMissionComment;
  replayed: boolean;
}

/** `GET /api/mission-control/items/<id>` (ADR-0051 §3). */
export interface IMissionItemDetail {
  schemaVersion: 1;
  item: IMissionAttentionItem;
  answers: IMissionAnswer[];
  deliveries: IMissionDelivery[];
  comments: IMissionComment[];
  workspaceName: string | null;
  readAt: number | null;
  /** When the server read the item; the face's clock never runs behind it (mc-receipts R4 r1, finding 4). Absent from an older server. */
  generatedAt?: number;
}

/** One item a workspace delete closes (mc-receipts design §8.2). */
export interface IMissionDeleteClosesItem {
  itemId: string;
  title: string;
}

/** `GET /api/mission-control/delete-closes`: what a delete of the workspace closes; the dialog names it, never blocks. */
export interface IMissionDeleteCloses {
  workspaceId: string;
  /** Open and in-review questions, oldest first. */
  questions: IMissionDeleteClosesItem[];
  /** Answered items not yet done, oldest answer first; `noReceipt` when no agent received the answer. */
  answers: Array<IMissionDeleteClosesItem & { noReceipt: boolean }>;
}

/**
 * The body of `DELETE /api/workspace/<id>` (mc-receipts R2b r1, finding 2). Only the delete dialog sends
 * `closeMissionWork: true`, the owner's explicit confirmation that the delete closes the workspace's Mission Control
 * items and runs. Any other delete (no body, or `false`) closes nothing: the items read orphaned.
 */
export interface IWorkspaceDeleteRequest {
  closeMissionWork?: boolean;
}

export type TMissionHistoryState = 'closed' | 'all' | 'open' | 'answered' | 'resolved' | 'cancelled';

export interface IMissionHistoryQuery {
  q: string;
  state: TMissionHistoryState;
  workspaceId: string | null;
  before: string | null;
  limit: number;
}

export interface IMissionHistoryRow {
  id: string;
  title: string;
  state: TMissionItemState;
  workspaceId: string;
  workspaceName: string | null;
  askedAt: number;
  answeredAt: number | null;
  /**
   * How the item closed (R8): the closed mark of its current answer, else its own close. `record` or
   * `workspace-deleted` on a `cancelled` item means the owner answered and a close ended the item, not the agent.
   * Null while the item is open or when it has no answer. Absent from an older server.
   */
  closedAs?: TMissionClosedAs | null;
  updatedAt: number;
  answerSummary: string | null;
  replyCount: number;
  attachmentCount: number;
  unreadReplies: number;
}

/** `GET /api/mission-control/history` (ADR-0051 §2). */
export interface IMissionHistoryResponse {
  schemaVersion: 1;
  rows: IMissionHistoryRow[];
  nextCursor: string | null;
  total: number;
}

/** One step back along a follow-up chain (ADR-0037 amendment D2, rule 5). */
export interface IMissionFollowsUp {
  itemId: string;
  title: string;
  /** The owner's answer to the earlier item; null only when its answer record is absent. */
  answer: { optionIds: string[]; optionLabels: string[]; text: string; at: number } | null;
}

/** One step forward along a follow-up chain (ADR-0037 amendment D2, rule 5). */
export interface IMissionFollowedBy {
  itemId: string;
  title: string;
  state: TMissionItemState;
  /** How the newer item closed after the owner answered it (R8): the same rule as `IMissionAttentionItem.closedAs`. */
  closedAs: TMissionClosedAs | null;
}

/**
 * The answer a follow-up acknowledged, in the 200 body of the events route (ADR-0037 amendment D2, rule 4).
 * `resolved` is false when the target was already resolved and the store wrote the link only.
 */
export interface IMissionFollowedUp {
  itemId: string;
  answerId: string | null;
  optionIds: string[];
  optionLabels: string[];
  text: string;
  resolved: boolean;
}

/** Why a follow-up was refused with 409 (ADR-0037 amendment D2, edge cases). */
export type TMissionFollowUpRefusalReason = 'not-answered' | 'other-run' | 'already-followed';

export interface IMissionFollowUpRefusal {
  reason: TMissionFollowUpRefusalReason;
  /** `already-followed`: the item that follows the target up. */
  followedBy?: string;
  /** `already-followed`: the last item of the chain, which the agent follows up next. */
  tip?: string;
}

export interface IMissionAnswerSuggestion {
  /** The message-history entry id of the owner's message. */
  entryId: string;
  /** The curator's quote from it; null when it gave none or it was withheld. */
  span: string | null;
  at: number;
}

/** Where an owner answer was made (story 33, the epic's Measure). */
export type TMissionAnswerSource = 'web' | 'phone' | 'notification';

export interface IMissionAnswerRequest {
  submissionId: string;
  expectedRevision: number;
  optionIds: string[];
  text: string;
  actionCompleted: boolean;
  /** Recorded in the stored request, outside its content hash; absent from an older client. */
  source?: TMissionAnswerSource;
  /** Uploaded files this answer carries (ADR-0051 §5); absent when none. */
  attachmentIds?: string[];
}

/** The served state of one answer's receipt (mc-receipts §1); first match wins, computed by `mission-receipts.ts`. */
export type TMissionReceiptState =
  | 'done' | 'closed' | 'orphaned' | 'pinned' | 'received' | 'pin-ended' | 'overdue' | 'waiting' | 'no-receiver' | 'late';

/** How an answer was first received: a pull-read of `mission answers` by its receiver, or an ack. */
export type TMissionReceivedVia = 'read' | 'ack';

/**
 * How an answered item closed: resolved by its run, resolved by a follow-up item, cancelled, closed with a record by the
 * Owner desk, or closed by its workspace's delete (design §8). The state rule reads any close that is not a resolve as
 * `closed`, so a token a later release adds is never red.
 */
export type TMissionClosedAs = 'resolved' | 'followed-up' | 'cancelled' | 'record' | 'workspace-deleted';

/**
 * Who read or acknowledged an answer. `identity` is the request credential's kind, null when not recorded. `tabId` is
 * null only for the admin token (`identity` `admin`), which has no tab.
 */
export interface IMissionReceiptTab {
  tabId: string | null;
  tabName: string | null;
  identity: string | null;
}

/** One receipt text an ack carried (`mission ack --receipt`). */
export interface IMissionReceiptText {
  text: string;
  at: number;
  tabId: string | null;
}

/** The latest pin of an answer; `unpinnedAt` is set by an unpin, and a pin also ends at `until`. */
export interface IMissionAnswerPin {
  until: number;
  tool: string;
  reason: string | null;
  at: number;
  tabId: string | null;
  unpinnedAt: number | null;
}

/** One watchdog step (mc-receipts §3; written by R2). */
export interface IMissionReceiptStep {
  step: string;
  at: number;
  outcome: string;
  reason: string | null;
  targetTabId: string | null;
}

/**
 * Who should receive the answer (design §3): the run's bound tab when it is live (`binding`), else the workspace's live
 * orchestrator (`orchestrator`), else none (`no-live-receiver`). `workspace-gone`: a strict read of the workspace
 * store does not list the workspace (§8, the answer is `orphaned`). A read that did not look at liveness serves the
 * bound tab (`binding`) or none (`no-binding`).
 */
export interface IMissionReceiptReceiver {
  tabId: string | null;
  reason: string;
}

/** The stamps of one answer (mc-receipts §1, §2). A stamp not yet set is null. */
export interface IMissionAnswerReceipt {
  state: TMissionReceiptState;
  answeredAt: number;
  deliveredAt: number | null;
  receivedAt: number | null;
  receivedBy: IMissionReceiptTab | null;
  receivedVia: TMissionReceivedVia | null;
  acknowledgedAt: number | null;
  acknowledgedBy: IMissionReceiptTab | null;
  receipts: IMissionReceiptText[];
  pin: IMissionAnswerPin | null;
  resolvedAt: number | null;
  closedAs: TMissionClosedAs | null;
  /** closedAs `record`: the record text the close carried (design §8); absent from an older server. */
  closeRecord?: string | null;
  /** closedAs `record`: who closed it, in words ("the Owner desk", "the admin token"); absent from an older server. */
  closedBy?: string | null;
  receiver: IMissionReceiptReceiver;
  steps: IMissionReceiptStep[];
}

export interface IMissionAnswer extends Omit<IMissionAnswerRequest, 'source'> {
  /** Null: not recorded (an older client, an auto-answer, or a row from before story 33). */
  source: TMissionAnswerSource | null;
  /** The answer's stamps and served state (mc-receipts); absent from an older server. */
  receipt?: IMissionAnswerReceipt;
  /** The item revision the answer applied to; above `expectedRevision` when compatible revisions came between (ADR-0037 §4). */
  appliedRevision: number;
  id: string;
  workspaceId: string;
  runId: string;
  itemId: string;
  actor: string;
  createdAt: number;
  /** The files linked to this answer (ADR-0051 §5); absent from an older server. */
  attachments?: IMissionAttachment[];
}

export interface IMissionDelivery {
  id: string;
  answerId: string;
  workspaceId: string;
  runId: string;
  binding: IMissionBinding | null;
  state: TMissionDeliveryState;
  attempts: number;
  nextAttemptAt: number | null;
  lastError: string | null;
  submittedAt: number | null;
  acknowledgedAt: number | null;
  updatedAt: number;
}

export interface IMissionAgentObservation {
  tabId: string;
  name: string;
  providerId: string;
  sessionId: string | null;
  cliState: TCliState | null;
  /** null: a local pane this scan could not read (S5d), so the agent's liveness is unknown, never "offline". */
  alive: boolean | null;
  lastActivityAt: number | null;
}

export interface IMissionWorkspaceView {
  workspaceId: string;
  name: string;
  orphaned: boolean;
  activity: TMissionActivity;
  agents: IMissionAgentObservation[];
  runIds: string[];
  openItems: number;
  awaitingAcknowledgement: number;
  lastActivityAt: number | null;
  lastProgressAt: number | null;
  stale: boolean;
  evidence: IMissionEvidence;
}

export interface IMissionEvent {
  seq: number;
  id: string;
  schemaVersion: 1;
  workspaceId: string;
  runId: string | null;
  entityId: string;
  revision: number;
  type: string;
  payload: Record<string, unknown>;
  producerAt: number;
  committedAt: number;
}

export type TMissionRebindCause = 'handoff' | 'recover' | 'replace' | 'heal';

/**
 * Payload of the server-authored `run.rebound` event: a change of the workspace orchestrator moved the
 * run binding. Producers cannot send this type.
 */
export interface IMissionRunReboundPayload {
  cause: TMissionRebindCause;
  previousBinding: IMissionBinding;
  binding: IMissionBinding;
  actor: 'system:orchestration';
}

/**
 * Payload of the server-authored `attention.reviewer-moved` event (fault c, 3 Dec): a rebind moved an open item's
 * reviewer to the new orchestrator. Producers cannot send this type.
 */
export interface IMissionReviewerMovedPayload {
  itemId: string;
  /** A rebind's cause, or `resume`: a `run.resumed` moved the binding (review r1, finding 6). */
  cause: TMissionRebindCause | 'resume';
  fromTabId: string;
  toTabId: string;
  generation: number;
  actor: 'system:orchestration';
}

export interface IMissionEventBase {
  eventId: string;
  schemaVersion: 1;
  workspaceId: string;
  runId: string;
  expectedRevision: number;
  producerAt: number;
  bindingGeneration: number;
}

export type TMissionProducerEvent = IMissionEventBase & (
  | { type: 'run.started'; payload: { objective: string; epic?: IMissionEpic | null; tabId: string } }
  | { type: 'run.resumed'; payload: { tabId: string; transferPendingAnswers: boolean } }
  | { type: 'progress.updated'; payload: { objective?: string; epic?: IMissionEpic | null; phase?: string | null; state?: 'running' | 'waiting'; nextStep?: string | null; storyCounts?: IMissionRun['storyCounts']; closeoutPending?: boolean } }
  | { type: 'run.finished'; payload: { state: 'completed' | 'cancelled'; summary: string; closeoutPending: boolean } }
  | { type: 'attention.opened'; payload: IMissionQuestion & IMissionAttentionClassInput & { itemId: string; humanReview?: TMissionHumanReviewInput; followsUp?: string; ownerItem?: unknown } }
  | { type: 'attention.updated'; payload: IMissionQuestion & IMissionAttentionClassInput & { itemId: string; humanReview?: TMissionHumanReviewInput; ownerItem?: unknown } }
  | { type: 'attention.resolved'; payload: { itemId: string; resolution: string } }
  | { type: 'attention.cancelled'; payload: { itemId: string; reason: string } }
  | { type: 'answer.acknowledged'; payload: { answerId: string; receipt?: string } }
  | { type: 'answer.pinned'; payload: { answerId: string; until: number; tool: string; reason?: string } }
  | { type: 'answer.unpinned'; payload: { answerId: string } }
);

export interface IMissionBootstrapEntry {
  workspaceId: string;
  runId: string;
  binding: IMissionBinding | null;
  state: 'provisional' | 'queued' | 'dispatching' | 'submitted' | 'confirmed' | 'held';
  reason: string | null;
  updatedAt: number;
}

export interface IMissionBootstrap {
  id: string;
  boundarySeq: number;
  createdAt: number;
  entries: IMissionBootstrapEntry[];
}

/** One `answersByClass` row: answers recorded on one UTC day for one class, by a human or by a rule (ADR-0031 §3). */
export interface IMissionAnswerClassCount {
  day: string;
  class: TAttentionClass | 'unclassified';
  by: 'human' | 'rule';
  count: number;
}

/** The most `autoAnswered` rows a snapshot carries (ADR-0031 §7); a list this long may hold more. */
export const AUTO_ANSWERED_LIMIT = 100;

/** One `autoAnswered` row: an item the bookkeeping rule answered in the last 7 days (ADR-0031 §7). */
export interface IMissionAutoAnsweredItem {
  itemId: string;
  workspaceId: string;
  runId: string;
  title: string;
  class: TAttentionClass | null;
  appliedOptionId: string;
  appliedOptionLabel: string;
  at: number;
  note: string;
  itemState: TMissionItemState;
  /** How the item closed after its answer (R8): the same rule as `IMissionAttentionItem.closedAs`. */
  itemClosedAs: TMissionClosedAs | null;
}

export interface IMissionSnapshot {
  schemaVersion: 1;
  cursor: number;
  generatedAt: number;
  workspaces: IMissionWorkspaceView[];
  runs: IMissionRun[];
  items: IMissionAttentionItem[];
  answers: IMissionAnswer[];
  deliveries: IMissionDelivery[];
  recentEvents: IMissionEvent[];
  bootstrap: IMissionBootstrap | null;
  /**
   * Story 12: every bootstrap entry still asking its orchestrator to reconcile (queued, dispatching or
   * submitted), from ANY bootstrap — a notice typed late belongs to its own bootstrap, not the latest.
   */
  pendingBootstrapEntries?: Array<{ bootstrapId: string; entry: IMissionBootstrapEntry }>;
  /** ADR-0031: answers per UTC day, class and actor kind over the last 7 days; absent from an older server. */
  answersByClass?: IMissionAnswerClassCount[];
  /** ADR-0031: the rule's answers of the last 7 days, newest first, at most 100; absent from an older server. */
  autoAnswered?: IMissionAutoAnsweredItem[];
  /** ADR-0051 §1, the human route only: every closed item in the store; the snapshot returns at most 20 of them. */
  historyTotal?: number;
  /** ADR-0051 §1, the human route only: items, returned or not, with an agent reply the owner did not read. */
  unreadReplyItems?: number;
  /**
   * The human route only: every item (open or closed, returned in `items` or past `closedLimit`) with an unread agent
   * reply, newest reply first, so agent replies on answered/resolved questions reappear in Needs you.
   */
  unreadReplyThreads?: IMissionUnreadReplyThread[];
  /**
   * ADR-0051 §1, the human route only: every item in state `answered`, returned or not. The slim snapshot returns the
   * answered items in motion and only some of the rest, so a client shows "N of answeredTotal", never N as the whole.
   */
  answeredTotal?: number;
  /**
   * ADR-0051 §1, the human route only: every answered item whose delivery the agent acknowledged ("Acknowledged,
   * awaiting resolution"), returned or not, pinned answers included (mc-receipts keeps this meaning; the faces' pinned-
   * excluded count is `receivedNotDoneTotal`). The slim snapshot cuts this list too (review r1, finding 2).
   */
  acknowledgedUnresolvedTotal?: number;
  /** mc-receipts: current owner-visible answers not received after 2 min (states late and no-receiver); absent from an older server. */
  notReceivedTotal?: number;
  /** mc-receipts: answers received over 24 h ago, not done, with no live pin (states overdue and pin-ended). */
  overdueTotal?: number;
  /** mc-receipts: answers with a live pin. */
  pinnedTotal?: number;
  /**
   * mc-receipts: current answers received (read or acknowledged) with no live pin, the faces' "Received, not done".
   * `acknowledgedUnresolvedTotal` keeps its ADR-0051 meaning and counts pinned answers too.
   */
  receivedNotDoneTotal?: number;
  /** mc-receipts §8: answers not closed whose workspace a strict read does not list (state orphaned); amber, in no other total. */
  orphanedTotal?: number;
  /**
   * mc-receipts R8: the orphaned answers per deleted workspace, every one in the store (not only the rows the slim
   * snapshot serves), sorted by workspace id in code-unit order. Its length is the deleted-workspace count of the fold
   * line; absent from an older server.
   */
  orphanedByWorkspace?: IMissionOrphanedWorkspaceCount[];
  /**
   * mc-receipts R8c, the CLI snapshot only: which answers `orphanedTotal` and `orphanedByWorkspace` count. `fleet`:
   * every orphaned answer in the store, served to the tab that holds owner-chat; `workspace`: the named workspace's
   * own, served to every other caller (a live workspace has none). Absent from the owner's GET /api/mission-control,
   * whose totals are always the fleet's.
   */
  orphanedScope?: TMissionOrphanedScope;
}

export type TMissionOrphanedScope = 'fleet' | 'workspace';

/** mc-receipts R8: one deleted workspace's orphaned answers. */
export interface IMissionOrphanedWorkspaceCount {
  workspaceId: string;
  count: number;
}

export interface IMissionEventsResponse {
  schemaVersion: 1;
  events: IMissionEvent[];
  cursor: number;
  hasMore: boolean;
}

export interface IMissionAnswerResponse {
  answer: IMissionAnswer;
  item: IMissionAttentionItem;
  delivery: IMissionDelivery;
  cursor: number;
  replayed: boolean;
}

export interface IMissionError {
  error: string;
  code: 'invalid-request' | 'question-invalid' | 'unauthorized' | 'forbidden' | 'not-found' | 'conflict' | 'already-open' | 'storage-unavailable';
  current?: IMissionAttentionItem | IMissionRun;
  /** On 400 question-invalid: every defect of every refused event. */
  defects?: IMissionEventDefect[];
  /** On a 409 answer conflict: what changed between the answered revision and the current one. */
  changes?: IMissionQuestionChanges;
}

export interface IMissionEventDefect extends IMissionQuestionDefect {
  eventId: string;
  itemId: string;
}

/** The format-2 findings of one accepted attention event (ADR-0037 §2). */
export interface IMissionEventLint {
  eventId: string;
  itemId: string;
  findings: IMissionQuestionDefect[];
}
