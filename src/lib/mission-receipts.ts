import { aedtClock, aedtTime } from '@/components/features/mission-control/board-model';
import type { IInboxItem } from '@/types/inbox';
import type {
  IMissionAnswerPin,
  IMissionAnswerReceipt,
  IMissionReceiptTab,
  TMissionClosedAs,
  TMissionItemState,
  TMissionReceiptState,
} from '@/types/mission-control';

// Mission Control receipts (epic mc-receipts, design §1, §5): the one state model of an answer and its words. Pure:
// the server serves `receipt.state` from it, and the faces call it again at their own clock, so `waiting` turns into
// `late` at answeredAt + 120 s between polls. The shared vectors are tests/fixtures/mission-receipt-states.json.

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Not received this long after the answer: red. */
export const RECEIPT_LATE_MS = 120_000;
/** Received this long ago and not done, with no live pin: amber. */
export const RECEIPT_OVERDUE_MS = DAY_MS;
/** A pin ends at most this far ahead (the chain-holds limit, HOLD_MAX_DAYS). */
export const PIN_MAX_MS = 14 * DAY_MS;

/**
 * How an item closed (R8): the closed mark of its current answer, else the item's own close, the rule the answer's
 * receipt reads. Null while the item is open, answered and not closed, or closed with no answer.
 */
export const itemClosedAs = (state: TMissionItemState, answerId: string | null, mark: TMissionClosedAs | null): TMissionClosedAs | null =>
  answerId === null || (state !== 'resolved' && state !== 'cancelled') ? null : mark ?? state;

export const RECEIPT_STATES: readonly TMissionReceiptState[] = [
  'done', 'closed', 'orphaned', 'pinned', 'received', 'pin-ended', 'overdue', 'waiting', 'no-receiver', 'late',
];

/** The receiver reason of an answer whose workspace a strict read of the workspace store does not list (design §8). */
export const RECEIVER_WORKSPACE_GONE = 'workspace-gone';

/**
 * What a receiver read knows at one moment (design §3): the workspaces a strict read of the store lists (null: the
 * read failed, so no workspace counts as gone), each workspace's enabled orchestrator, and whether a tab's agent is live.
 */
export interface IMissionReceiverView {
  listed: ReadonlySet<string> | null;
  orchestratorOf: (workspaceId: string) => string | null;
  isLive: (workspaceId: string, tabId: string) => boolean;
}

/**
 * The receiver (design §3): the run's bound tab when it is live; else the workspace's live orchestrator; else none.
 * A workspace the strict read does not list has none (`workspace-gone`). With no view (a read that does not look at
 * liveness), the bound tab or none, as R1 served it.
 */
export const receiverOf = (
  workspaceId: string,
  bindingTabId: string | null,
  view: IMissionReceiverView | null,
): IMissionAnswerReceipt['receiver'] => {
  if (!view) return bindingTabId ? { tabId: bindingTabId, reason: 'binding' } : { tabId: null, reason: 'no-binding' };
  if (view.listed !== null && !view.listed.has(workspaceId)) return { tabId: null, reason: RECEIVER_WORKSPACE_GONE };
  if (bindingTabId && view.isLive(workspaceId, bindingTabId)) return { tabId: bindingTabId, reason: 'binding' };
  const orchestrator = view.orchestratorOf(workspaceId);
  if (orchestrator && view.isLive(workspaceId, orchestrator)) return { tabId: orchestrator, reason: 'orchestrator' };
  return { tabId: null, reason: 'no-live-receiver' };
};

export const isReceiptState = (value: unknown): value is TMissionReceiptState =>
  typeof value === 'string' && (RECEIPT_STATES as readonly string[]).includes(value);

/** What the state rule reads: the served receipt's stamps. */
export type TReceiptStamps = Pick<IMissionAnswerReceipt,
  'answeredAt' | 'receivedAt' | 'acknowledgedAt' | 'pin' | 'closedAs' | 'receiver'>;

/** A pin is live until it is unpinned or its `until` passes. */
export const isPinLive = (pin: Pick<IMissionAnswerPin, 'until' | 'unpinnedAt'> | null, now: number): boolean =>
  pin !== null && pin.unpinnedAt === null && pin.until > now;

/** When the last pin ended: its unpin, else its `until` once passed; null while live or when never pinned. */
export const pinEndedAt = (pin: Pick<IMissionAnswerPin, 'until' | 'unpinnedAt'> | null, now: number): number | null => {
  if (pin === null || isPinLive(pin, now)) return null;
  return pin.unpinnedAt ?? pin.until;
};

/**
 * The served state (design §1): the first rule that matches wins. `orphaned` (design §8.2, R2b) is never computed from
 * the stamps: the server serves it when a strict read does not list the answer's workspace; see `receiptStateAt`.
 */
export const receiptState = (stamps: TReceiptStamps, now: number): TMissionReceiptState => {
  if (stamps.closedAs === 'resolved' || stamps.closedAs === 'followed-up') return 'done';
  // Any other close (cancelled, record, workspace-deleted, or a token a later release adds) is closed, never late.
  if (stamps.closedAs !== null) return 'closed';
  // mc-receipts §8: an open answer whose workspace a strict read does not list; amber, never late.
  if (stamps.receiver.reason === RECEIVER_WORKSPACE_GONE) return 'orphaned';
  const acknowledged = stamps.acknowledgedAt !== null;
  if (acknowledged && isPinLive(stamps.pin, now)) return 'pinned';
  if (stamps.receivedAt !== null) {
    if (now - stamps.receivedAt < RECEIPT_OVERDUE_MS) return 'received';
    if (acknowledged && pinEndedAt(stamps.pin, now) !== null) return 'pin-ended';
    return 'overdue';
  }
  if (now - stamps.answeredAt < RECEIPT_LATE_MS) return 'waiting';
  return stamps.receiver.tabId === null ? 'no-receiver' : 'late';
};

/**
 * The state a face shows at its own clock: a known served state is computed again from the stamps (the same rule, so
 * `waiting` turns `late` between polls); a token this build does not know is kept, and reads as unknown.
 */
export const receiptStateAt = (receipt: Pick<IMissionAnswerReceipt, 'state'> & TReceiptStamps, now: number): string => {
  if (!isReceiptState(receipt.state)) return String(receipt.state);
  const computed = receiptState(receipt, now);
  // A served `orphaned` stays until the answer is done or closed: the stamps cannot see a deleted workspace.
  return receipt.state === 'orphaned' && computed !== 'done' && computed !== 'closed' ? 'orphaned' : computed;
};

/**
 * The face's clock (R4 review r1, finding 4): never behind the server's read, so a device clock that runs slow never
 * hides a served red. `serverAt` is the snapshot's or the item read's `generatedAt`, when served.
 */
export const faceNow = (deviceNow: number, serverAt: number | null | undefined): number =>
  (typeof serverAt === 'number' && serverAt > deviceNow ? serverAt : deviceNow);

export type TReceiptTone = 'neutral' | 'red' | 'green' | 'amber' | 'blue' | 'dashed';

const TONES: Readonly<Record<TMissionReceiptState, TReceiptTone>> = {
  waiting: 'neutral',
  late: 'red',
  'no-receiver': 'red',
  received: 'green',
  overdue: 'amber',
  pinned: 'blue',
  'pin-ended': 'amber',
  done: 'green',
  closed: 'neutral',
  orphaned: 'amber',
};

/** Red is `late` and `no-receiver` only (design §5). */
export const isRedReceiptState = (state: string): boolean => state === 'late' || state === 'no-receiver';

/** `Thu 3 Dec`: the owner's date. */
export const aedtDate = (ms: number): string => aedtTime(ms).split(' ').slice(0, 3).join(' ');

const AEDT_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * A time in a label (R4 review r1, finding 3): `10:00 AEDT` on today's AEDT date, else `Thu 3 Dec 10:00 AEDT`, so a
 * time from another day never reads as today's.
 */
export const receiptTime = (at: number, now: number): string =>
  (AEDT_DAY.format(at) === AEDT_DAY.format(now) ? aedtClock(at) : aedtTime(at));

/**
 * mc-receipts R8: an answer of a deleted workspace waits for a close, and no agent will act on it. It leaves the other
 * sections and folds into one collapsed line: its state is `orphaned` (served, or the receiver reads the workspace gone),
 * or `closed` with `closedAs` workspace-deleted while the list still holds it. An unknown token never folds.
 */
export const isDeletedWorkspaceAnswer = (receipt: Pick<IMissionAnswerReceipt, 'state'> & TReceiptStamps, now: number): boolean => {
  const state = receiptStateAt(receipt, now);
  return state === 'orphaned' || (state === 'closed' && receipt.closedAs === 'workspace-deleted');
};

/** Who read or acknowledged: a tab, the admin token, or (an ack before this epic) a tab not recorded. */
export const tabText = (tab: IMissionReceiptTab | null): string => {
  if (tab === null) return 'a tab not recorded';
  if (tab.tabId === null) return tab.identity === 'admin' ? 'the admin token' : 'a tab not recorded';
  return tab.tabName ? `${tab.tabName} (${tab.tabId})` : tab.tabId;
};

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

/** The folded line (R8): the counts come from the data, never fixed text. */
export const deletedWorkspacesLine = (answers: number, workspaces: number): string =>
  `${plural(answers, 'answer')} in ${plural(workspaces, 'deleted workspace')}: waiting for a close`;

/**
 * The folded line when the served total is known but the per-workspace totals are not (R8 review r2, L1: a server
 * that serves `orphanedTotal` without a readable `orphanedByWorkspace`): the total, and no workspace count.
 */
export const deletedAnswersLine = (answers: number): string => `${plural(answers, 'answer')} in deleted workspaces: waiting for a close`;

/** Code-unit order, as the server sorts `orphanedByWorkspace` and the phone's `compareTo` sorts (R8 review r1, F3). */
export const compareCodeUnits = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** One deleted workspace in the opened fold: its id (deleted, so no name), its count, and how many rows were served. */
export interface IDeletedFoldGroup {
  workspaceId: string;
  count: number;
  shown: number;
  /** "<ws id>: <count> answers". */
  heading: string;
  /** "<shown> of <count> shown" when the snapshot served fewer rows than the count; else null. */
  cut: string | null;
}

export interface IDeletedFold {
  /** The folded line, or null when there is nothing to fold. */
  line: string | null;
  groups: IDeletedFoldGroup[];
}

/**
 * The deleted-workspace fold (R8 review r1, F1): n and m come from the served totals (`orphanedTotal`,
 * `orphanedByWorkspace`), never from the rows the slim snapshot happened to serve. A served row in a workspace the
 * totals do not name still counts, and a workspace never counts fewer than the rows served for it, so the line never
 * says less than the face shows. A server before R8 serves no `orphanedByWorkspace`: the served rows decide, as before.
 * `servedWorkspaceIds` holds one workspace id per folded row the snapshot served.
 */
export const deletedWorkspacesFold = (
  totals: { orphanedTotal?: number | null; orphanedByWorkspace?: ReadonlyArray<{ workspaceId: string; count: number }> | null },
  servedWorkspaceIds: readonly string[],
): IDeletedFold => {
  const shown = new Map<string, number>();
  for (const workspaceId of servedWorkspaceIds) shown.set(workspaceId, (shown.get(workspaceId) ?? 0) + 1);
  const counts = new Map<string, number>(shown);
  const served = Array.isArray(totals.orphanedByWorkspace) ? totals.orphanedByWorkspace : null;
  for (const { workspaceId, count } of served ?? []) counts.set(workspaceId, Math.max(count, shown.get(workspaceId) ?? 0));
  const summed = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const total = typeof totals.orphanedTotal === 'number' ? totals.orphanedTotal : 0;
  // R8 review r2, L1: a served total above the rows with no readable per-workspace totals. The rows are not the
  // counts, so neither the line nor a heading states a count smaller than the truth: the line takes the total, and a
  // heading says how many rows it shows.
  const unknownCounts = served === null && total > summed;
  const groups = [...counts].filter(([, count]) => count > 0).sort(([left], [right]) => compareCodeUnits(left, right))
    .map(([workspaceId, count]) => {
      const rows = shown.get(workspaceId) ?? 0;
      const heading = unknownCounts ? `${workspaceId}: ${plural(rows, 'answer')} shown` : `${workspaceId}: ${plural(count, 'answer')}`;
      return { workspaceId, count, shown: rows, heading, cut: rows < count ? `${rows} of ${count} shown` : null };
    });
  if (unknownCounts) return { line: deletedAnswersLine(total), groups };
  const answers = served ? Math.max(total, summed) : summed;
  return { line: answers > 0 && groups.length > 0 ? deletedWorkspacesLine(answers, groups.length) : null, groups };
};

/** A step ran when it typed a line or sent a push: its outcome is `queued:` or `delivered:`. */
const stepRan = (outcome: string): boolean => outcome.startsWith('queued:') || outcome.startsWith('delivered:');

/**
 * R2d: the outcome of a step whose line ended without being typed, in the vocabulary of `dropped:count-zero`:
 * `held:<cause>` (the inbox held it: after 30 refusals, at 24 h, or a paste that cannot be typed again),
 * `dropped:<cause>` (the inbox dropped it: the tab closed, or the line went stale) or `rejected:<cause>` (its
 * paste-time check refused it). The step did not run. One hold is not in this set: a `transport-uncertain` hold
 * follows a paste that may have reached the pane, so its step reads `uncertain` (R2d review r1, ruling 2), the
 * outcome of a step that may have acted, and no face says it was not sent.
 */
export const HELD_STEP_PREFIX = 'held:';
export const DROPPED_STEP_PREFIX = 'dropped:';
export const REJECTED_STEP_PREFIX = 'rejected:';
const UNSENT_PREFIXES = [HELD_STEP_PREFIX, DROPPED_STEP_PREFIX, REJECTED_STEP_PREFIX] as const;

/** The outcome of a step that may have acted: R2c's `pending` found at boot, and a `transport-uncertain` hold. */
export const UNCERTAIN_STEP_OUTCOME = 'uncertain';

const HELD_PASTE_CAUSES: ReadonlySet<string> = new Set(['stranded-in-composer', 'target-not-agent']);
// `stale`: a mission line carries no `staleAt` today, so the sweep never drops one as stale. Mapped so that a later
// mission kind with a `staleAt` reads its own words.
const DROPPED_CAUSES: ReadonlySet<string> = new Set(['target-tab-closed', 'stale']);
// `record-not-waiting`: the runtime gives a watchdog line this refusal only when no receipt check is wired
// (mission-control-runtime preflight), and the server always wires the watchdog's own check. Mapped so that a line
// refused that way reads its own words.
const REJECTED_CAUSES: ReadonlySet<string> = new Set(['answers-received', 'receipt-sent', 'answers-done', 'record-not-waiting', 'count-zero']);

/**
 * The step outcome for an inbox hold reason: the refusal count, the 24 h age, or the paste cause; `held:other` else.
 * A `transport-uncertain` hold is `uncertain`: that paste may have typed the line.
 */
export const heldStepOutcome = (heldReason: string | null): string => {
  const reason = heldReason ?? '';
  const token = reason.split(':', 1)[0];
  if (token === 'transport-uncertain') return UNCERTAIN_STEP_OUTCOME;
  const refusals = / \((\d+) refusals\)$/.exec(reason);
  if (refusals) return `${HELD_STEP_PREFIX}refusals-${refusals[1]}`;
  if (reason.endsWith(' (undelivered after 24 h)')) return `${HELD_STEP_PREFIX}undelivered-24h`;
  return `${HELD_STEP_PREFIX}${HELD_PASTE_CAUSES.has(token) ? token : 'other'}`;
};

/**
 * The step outcome for an inbox drop reason: a paste-time refusal (`preflight:mission-<cause>`) is `rejected:<cause>`;
 * a closed tab or a stale line is `dropped:<cause>`; any other reason reads `other`.
 */
export const droppedStepOutcome = (droppedReason: string | null): string => {
  const reason = droppedReason ?? '';
  if (reason.startsWith('preflight:')) {
    const cause = reason.slice('preflight:'.length).replace(/^mission-/, '');
    return `${REJECTED_STEP_PREFIX}${REJECTED_CAUSES.has(cause) ? cause : 'other'}`;
  }
  return `${DROPPED_STEP_PREFIX}${DROPPED_CAUSES.has(reason) ? reason : 'other'}`;
};

/** How a line ended without being typed, as its step's outcome; null while it waits or once it was typed. */
export const endedLineOutcome = (item: Pick<IInboxItem, 'state' | 'heldReason' | 'droppedReason'>): string | null => {
  if (item.state === 'held') return heldStepOutcome(item.heldReason);
  if (item.state === 'dropped') return droppedStepOutcome(item.droppedReason);
  return null;
};

const UNSENT_WORDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  [HELD_STEP_PREFIX]: {
    'undelivered-24h': 'it was not typed within 24 h',
    'stranded-in-composer': 'it may sit unsent in the tab',
    'target-not-agent': 'the tab is not an agent',
    other: 'the inbox held it',
  },
  [DROPPED_STEP_PREFIX]: {
    'target-tab-closed': 'the tab closed before it was typed',
    stale: 'it was out of date before it was typed',
    'count-zero': 'nothing was left to report',
    other: 'the inbox dropped it',
  },
  [REJECTED_STEP_PREFIX]: {
    'answers-received': 'it was no longer due to that tab',
    'receipt-sent': 'the receipt was sent before it was typed',
    'answers-done': 'the answers were done before it was typed',
    'record-not-waiting': 'the answer no longer waited for it',
    'count-zero': 'nothing was left to report',
    other: 'it was no longer needed when it was due',
  },
};

/**
 * The words of a step whose line was not sent (held, dropped or rejected); null for any other outcome. An unknown
 * cause reads as the kind's neutral sentence, never the token.
 */
export const unsentStepWords = (outcome: string): string | null => {
  const prefix = UNSENT_PREFIXES.find((candidate) => outcome.startsWith(candidate));
  if (!prefix) return null;
  const cause = outcome.slice(prefix.length);
  const refusals = prefix === HELD_STEP_PREFIX ? /^refusals-(\d+)$/.exec(cause) : null;
  if (refusals) return `it was refused ${refusals[1]} times`;
  const words = UNSENT_WORDS[prefix];
  return Object.hasOwn(words, cause) ? words[cause] : words.other;
};

/** The latest step that `match` names whose line was not sent, after the last one that ran; null when none. */
const unsentAfterLastRun = (receipt: IMissionAnswerReceipt, match: (step: string) => boolean, ranAt: number | null): string | null => {
  const unsent = receipt.steps.filter((step) => unsentStepWords(step.outcome) !== null && match(step.step) && (ranAt === null || step.at > ranAt))
    .reduce<IMissionAnswerReceipt['steps'][number] | null>((latest, step) => (latest === null || step.at > latest.at ? step : latest), null);
  return unsent ? unsentStepWords(unsent.outcome) : null;
};

const isReminderStep = (step: string): boolean => step === 'retype' || step.startsWith('repeat:') || step.startsWith('event:');
/** The once-per-workspace line to the owner-chat holder (design §8.2): `w:<ws>:orphaned`, when attached to the answer. */
const isOrphanedStep = (step: string): boolean => step === 'orphaned' || step.endsWith(':orphaned');

const lastRanAt = (receipt: IMissionAnswerReceipt, match: (step: string) => boolean): number | null =>
  receipt.steps.filter((step) => stepRan(step.outcome) && match(step.step))
    .reduce<number | null>((latest, step) => (latest === null || step.at > latest ? step.at : latest), null);

const lateParts = (receipt: IMissionAnswerReceipt, now: number): string => {
  const reminder = lastRanAt(receipt, isReminderStep);
  const alarm = lastRanAt(receipt, (step) => step === 'alarm');
  const reminderUnsent = unsentAfterLastRun(receipt, isReminderStep, reminder);
  return [
    `Not received after ${Math.max(0, Math.floor((now - receipt.answeredAt) / MINUTE_MS))} min`,
    ...(reminder === null ? [] : [`reminder typed ${receiptTime(reminder, now)}`]),
    ...(reminderUnsent === null ? [] : [`a reminder was not sent (${reminderUnsent})`]),
    ...(alarm === null ? [] : [`you were alerted ${receiptTime(alarm, now)}`]),
  ].join(' · ');
};

/** Orphaned (design §8.2): the Owner desk's line is claimed only when its step is attached and ran (R4 review r1, finding 2). */
const orphanedLabel = (receipt: IMissionAnswerReceipt, now: number): string => {
  const told = lastRanAt(receipt, isOrphanedStep);
  if (told !== null) return `Workspace deleted; the Owner desk was told ${receiptTime(told, now)}`;
  const unsent = unsentAfterLastRun(receipt, isOrphanedStep, null);
  return unsent === null ? 'Workspace deleted' : `Workspace deleted; the line to the Owner desk was not sent (${unsent})`;
};

/** What the owner's face says beside the answer: one text and one tone. */
export interface IReceiptLabel {
  state: string;
  label: string;
  tone: TReceiptTone;
}

/** The item fields a label names: the workspace for `no-receiver`, and the resolution or cancel reason. */
export interface IReceiptLabelContext {
  workspaceName: string | null;
  resolution: string | null;
}

/** The words of a close that is not a resolve (design §5, §8); an unknown close reads as a close without done. */
const closedLabel = (receipt: IMissionAnswerReceipt, context: IReceiptLabelContext, now: number): string => {
  const at = receipt.resolvedAt ?? now;
  const withText = (head: string, text: string | null): string => (text ? `${head}: ${text}` : head);
  switch (receipt.closedAs) {
    // R2b: the closer and the record text the close stored; an older server sends neither, and the item's resolution reads.
    case 'record': return withText(`Closed with a record ${receiptTime(at, now)} by ${receipt.closedBy ?? 'the Owner desk'}`, receipt.closeRecord ?? context.resolution);
    case 'workspace-deleted': return context.workspaceName
      ? `Closed: workspace ${context.workspaceName} deleted ${aedtDate(at)}`
      : `Closed: its workspace was deleted ${aedtDate(at)}`;
    default: return withText('Closed without done', context.resolution);
  }
};

/** The label map (design §5), at the face's own clock. An unknown served state reads as a word, never the token. */
export const receiptLabel = (receipt: IMissionAnswerReceipt, context: IReceiptLabelContext, now: number): IReceiptLabel => {
  const state = receiptStateAt(receipt, now);
  if (!isReceiptState(state)) return { state, label: 'State not in the label map', tone: 'dashed' };
  const tone = TONES[state];
  const withText = (head: string, text: string | null): string => (text ? `${head}: ${text}` : head);
  const label = ((): string => {
    switch (state) {
      case 'waiting': return 'Sent · waiting for receipt';
      case 'late': return lateParts(receipt, now);
      case 'no-receiver': return `Not received: no live orchestrator in ${context.workspaceName ?? 'this workspace'}`;
      case 'received': {
        const at = receiptTime(receipt.receivedAt as number, now);
        if (receipt.receivedVia === 'read' && receipt.acknowledgedAt === null) {
          return `Read ${at} by ${tabText(receipt.receivedBy)} · no receipt yet`;
        }
        // Received, then silence: an ack with no receipt text shows the gap (review R1 r1, finding 6).
        const silent = receipt.acknowledgedAt !== null && receipt.receipts.length === 0;
        return `Received ${at} by ${tabText(receipt.receivedBy)}${silent ? ' · no receipt yet' : ''}`;
      }
      case 'overdue': {
        const days = Math.max(1, Math.floor((now - (receipt.receivedAt as number)) / DAY_MS));
        return `Received ${aedtDate(receipt.receivedAt as number)}, not done for ${plural(days, 'day')}`;
      }
      case 'pinned': {
        const pin = receipt.pin as IMissionAnswerPin;
        return withText(`Pinned until ${aedtDate(pin.until)} for ${pin.tool}`, pin.reason);
      }
      case 'pin-ended': {
        const pin = receipt.pin as IMissionAnswerPin;
        return `Pin for ${pin.tool} ended ${aedtDate(pinEndedAt(pin, now) as number)}; not done`;
      }
      case 'done': return withText(`Done ${receiptTime(receipt.resolvedAt ?? now, now)}`, context.resolution);
      case 'closed': return closedLabel(receipt, context, now);
      case 'orphaned': return orphanedLabel(receipt, now);
      default: return 'State not in the label map';
    }
  })();
  return { state, label, tone };
};

// ─── the contract's grammar (design §2) ─────────────────────────────────

/** The text the printed ackCommand carries in place of a receipt; the server refuses it. */
export const RECEIPT_PLACEHOLDER = '<what you will do>';
export const RECEIPT_MAX = 500;
export const PIN_REASON_MAX = 200;
export const PIN_TOOL_RE = /^[A-Za-z0-9._ -]{1,40}$/;

// A control character: C0 (a line break is one), DEL and C1.
const hasControl = (text: string): boolean => [...text].some((ch) => {
  const code = ch.codePointAt(0) as number;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
});

/** One line of text, 1..max characters after trim; null when it passes, else what was measured beside what is allowed. */
const lineRefusal = (name: string, raw: string, max: number): string | null => {
  const text = raw.trim();
  if (text.length === 0) return `${name} is empty after trim; it must hold 1..${max} characters`;
  if (text.length > max) return `${name} is ${text.length} characters after trim; it must hold 1..${max}`;
  if (hasControl(text)) return `${name} holds a control character or a line break; it must be one line of plain text`;
  return null;
};

/** A receipt text (`ack --receipt`): one line, 1..500 characters after trim, never the placeholder. */
export const receiptTextRefusal = (raw: string): string | null => {
  const refusal = lineRefusal('receipt', raw, RECEIPT_MAX);
  if (refusal) return refusal;
  if (raw.trim() === RECEIPT_PLACEHOLDER) {
    return `receipt is the placeholder ${JSON.stringify(RECEIPT_PLACEHOLDER)}; replace it with what you will do`;
  }
  return null;
};

/** A pin's tool and reason (design §2); the time bounds are `pinUntilRefusal`, which needs the server's clock. */
export const pinFieldsRefusal = (tool: string, reason: string | undefined): string | null => {
  if (!PIN_TOOL_RE.test(tool)) {
    return `tool is ${JSON.stringify(tool)}; it must be 1..40 of A-Z a-z 0-9 . _ space -`;
  }
  return reason === undefined ? null : lineRefusal('reason', reason, PIN_REASON_MAX);
};

/** `now < until <= now + 14 d`. */
export const pinUntilRefusal = (until: number, now: number): string | null => {
  if (until <= now) return `until is ${new Date(until).toISOString()}, not after now (${new Date(now).toISOString()})`;
  if (until > now + PIN_MAX_MS) {
    return `until is ${new Date(until).toISOString()}, past the 14-day limit (${new Date(now + PIN_MAX_MS).toISOString()}); pin again later to renew`;
  }
  return null;
};

// ─── the receipt mode (design §2; COMMON: off | warn | block, default warn) ─

export const RECEIPT_MODE_KEY = 'mission.receipt.mode';
export const RECEIPT_MODES = ['off', 'warn', 'block'] as const;
export type TReceiptMode = (typeof RECEIPT_MODES)[number];
export const DEFAULT_RECEIPT_MODE: TReceiptMode = 'warn';

export const parseReceiptMode = (raw: string | null): { mode: TReceiptMode; problem: string | null } => {
  if (raw === null) return { mode: DEFAULT_RECEIPT_MODE, problem: null };
  const text = raw.trim();
  if ((RECEIPT_MODES as readonly string[]).includes(text)) return { mode: text as TReceiptMode, problem: null };
  return { mode: DEFAULT_RECEIPT_MODE, problem: `${RECEIPT_MODE_KEY} is ${JSON.stringify(raw)}, not ${RECEIPT_MODES.join(', ')}; receipts run at ${DEFAULT_RECEIPT_MODE}` };
};

/** The fleet-config write check: null when the value is a mode. */
export const receiptModeValueRefusal = (key: string, value: string): string | null =>
  (key === RECEIPT_MODE_KEY && !(RECEIPT_MODES as readonly string[]).includes(value.trim())
    ? `${key} must be ${RECEIPT_MODES.join(', ')}, got ${JSON.stringify(value)}`
    : null);

/** The line an ack with no receipt text gets once per answer (design §2 line 5; Owner desk ask 3). */
export const receiptOwedText = (answerId: string): string =>
  `answer ${answerId} is acknowledged with no receipt: the owner reads "no receipt yet". Send one now: the same ack with --receipt "${RECEIPT_PLACEHOLDER}" (replace the placeholder; the item does not change)`;

/**
 * Whether the reader of `mission answers` is the answer's receiver (design §3): the run's bound tab, or, when the run has
 * no bound tab or that tab is not live, the workspace's orchestrator. A worker, the admin token and a tab-less token
 * never are. The reader is live: it is reading.
 */
export const isAnswerReceiver = (input: {
  readerTabId: string;
  bindingTabId: string | null;
  orchestratorTabId: string | null;
  bindingLive: boolean;
}): boolean => input.readerTabId === input.bindingTabId
  || (input.readerTabId === input.orchestratorTabId && (input.bindingTabId === null || !input.bindingLive));
