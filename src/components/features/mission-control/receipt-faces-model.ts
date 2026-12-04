import { aedtTime } from '@/components/features/mission-control/board-model';
import { MISSION_AUTO_ANSWER_ACTOR } from '@/lib/attention-class';
import {
  RECEIPT_LATE_MS,
  RECEIPT_OVERDUE_MS,
  compareCodeUnits,
  deletedWorkspacesFold,
  isDeletedWorkspaceAnswer,
  isPinLive,
  isRedReceiptState,
  pinEndedAt,
  receiptLabel,
  receiptStateAt,
  tabText,
} from '@/lib/mission-receipts';
import type { IDeletedFoldGroup, IReceiptLabel, IReceiptLabelContext } from '@/lib/mission-receipts';
import type { IBoardReceipts } from '@/types/constraint';
import type {
  IMissionDeleteCloses,
  IMissionAnswer,
  IMissionAnswerReceipt,
  IMissionAttentionItem,
  IMissionDelivery,
  IMissionSnapshot,
} from '@/types/mission-control';

// The web receipt faces (epic mc-receipts, design §5): what the faces add around the one state rule and label map in
// `src/lib/mission-receipts.ts`, which they import and never copy. Pure: the components read every word here, so a
// served token never reaches the owner and an unknown one reads as a word.

const own = <T,>(map: Readonly<Record<string, T>>, key: string): T | null => (Object.hasOwn(map, key) ? map[key] : null);

/** A stamp not yet set. */
export const STAMP_ABSENT = '—';

const RECEIVED_VIA: Readonly<Record<string, string>> = { read: 'read', ack: 'acknowledged' };

const CLOSED_AS: Readonly<Record<string, string>> = {
  resolved: 'resolved',
  'followed-up': 'resolved by a follow-up item',
  cancelled: 'cancelled',
  record: 'closed with a record',
  'workspace-deleted': 'closed: workspace deleted',
};

export interface IReceiptStampRows {
  answered: string;
  received: string;
  done: string;
}

/** The three stamp rows under an answer (design §5): each a value, or `—` while the stamp is not set. */
export const receiptStampRows = (receipt: IMissionAnswerReceipt): IReceiptStampRows => {
  const how = receipt.receivedVia === null ? 'received' : own(RECEIVED_VIA, receipt.receivedVia) ?? 'received';
  const closed = receipt.closedAs === null ? 'closed' : own(CLOSED_AS, receipt.closedAs) ?? 'closed, how not in the label map';
  return {
    answered: aedtTime(receipt.answeredAt),
    received: receipt.receivedAt === null ? STAMP_ABSENT : `${aedtTime(receipt.receivedAt)} · ${how} by ${tabText(receipt.receivedBy)}`,
    done: receipt.resolvedAt === null ? STAMP_ABSENT : `${aedtTime(receipt.resolvedAt)} · ${closed}`,
  };
};

/** One line per receipt text, oldest first. */
export const receiptTextLines = (receipt: IMissionAnswerReceipt): string[] =>
  receipt.receipts.map((text) => `${aedtTime(text.at)} · ${text.text}`);

/** The pin line, or null when the answer was never pinned. */
export const receiptPinLine = (receipt: IMissionAnswerReceipt, now: number): string | null => {
  const pin = receipt.pin;
  if (pin === null) return null;
  if (isPinLive(pin, now)) {
    const head = `Pinned until ${aedtTime(pin.until)} for ${pin.tool}`;
    return pin.reason ? `${head}: ${pin.reason}` : head;
  }
  return `Pin for ${pin.tool} ended ${aedtTime(pinEndedAt(pin, now) as number)}`;
};

/** The instant this receipt changes state by the clock alone, or null when no clock turn is ahead. */
export const receiptNextTurnAt = (receipt: IMissionAnswerReceipt, now: number): number | null => {
  switch (receiptStateAt(receipt, now)) {
    case 'waiting': return receipt.answeredAt + RECEIPT_LATE_MS;
    case 'received': return (receipt.receivedAt as number) + RECEIPT_OVERDUE_MS;
    case 'pinned': return receipt.pin?.until ?? null;
    default: return null;
  }
};

/** The earliest clock turn of [receipts] after [now]: the face renders again then, between polls. */
export const nextReceiptTurnAt = (receipts: readonly IMissionAnswerReceipt[], now: number): number | null =>
  receipts.reduce<number | null>((next, receipt) => {
    const at = receiptNextTurnAt(receipt, now);
    return at !== null && at > now && (next === null || at < next) ? at : next;
  }, null);

// ─── an answer from a server that reports no receipt ────────────────────

const DELIVERY_WORDS: Readonly<Record<string, string>> = {
  queued: 'Waiting for the agent tab',
  dispatching: 'Sending to the agent',
  submitted: 'Delivered to the agent',
  acknowledged: 'Acknowledged by the agent',
  held: 'Not delivered',
  failed: 'Delivery failed',
};

/**
 * The label of an answer the server served without a receipt: the delivery word, neutral, never red. An older server
 * gives no stamp to judge, so nothing on the face turns red for it.
 */
export const noReceiptLabel = (delivery: Pick<IMissionDelivery, 'state'> | null): IReceiptLabel => ({
  state: 'no-receipt',
  label: `${delivery ? own(DELIVERY_WORDS, delivery.state) ?? 'Delivery state not in the label map' : 'Delivery not reported'} · this server reports no receipt`,
  tone: 'neutral',
});

// ─── "Your answers" (design §5, web) ─────────────────────────────────────

export interface IYourAnswer {
  item: IMissionAttentionItem;
  answer: IMissionAnswer | null;
  receipt: IMissionAnswerReceipt | null;
  delivery: IMissionDelivery | null;
}

export interface IYourAnswersSections {
  /** Received by no agent yet: red first, then the oldest answer first. */
  notReceived: IYourAnswer[];
  /** Received, not done, with no live pin: the newest answer first. */
  receivedNotDone: IYourAnswer[];
  /** A live pin: the pin that ends first leads. */
  pinned: IYourAnswer[];
  /** R8: answers of a deleted workspace, waiting for a close: by workspace, then the oldest answer first. */
  deleted: IYourAnswer[];
}

/** One deleted workspace of the opened fold: the served totals' count and heading, and the rows the snapshot served. */
export interface IDeletedWorkspaceGroup extends IDeletedFoldGroup {
  entries: IYourAnswer[];
}

export interface IDeletedWorkspacesFold {
  line: string | null;
  groups: IDeletedWorkspaceGroup[];
}

/**
 * A rule answered the item, not the owner: the item carries its rule's answer, or the answer's actor is the rule. The
 * marker stays beside the receipt, as on the answer card (R3 review r1, B1).
 */
export const isRuleAnswer = (item: Pick<IMissionAttentionItem, 'autoAnswer'>, answer: Pick<IMissionAnswer, 'actor'> | null): boolean =>
  item.autoAnswer !== null || answer?.actor === MISSION_AUTO_ANSWER_ACTOR;

const answeredAtOf = (entry: IYourAnswer): number => entry.receipt?.answeredAt ?? entry.answer?.createdAt ?? entry.item.updatedAt;

/** The owner's answered items with their answer, receipt and delivery. Resolved and cancelled items are done. */
export const yourAnswers = (snapshot: IMissionSnapshot): IYourAnswer[] =>
  snapshot.items.filter((item) => item.state === 'answered').map((item) => {
    const answer = snapshot.answers.find((candidate) => candidate.id === item.answerId) ?? null;
    return {
      item,
      answer,
      receipt: answer?.receipt ?? null,
      delivery: snapshot.deliveries.find((candidate) => candidate.answerId === item.answerId) ?? null,
    };
  });

/**
 * The sections at the face's clock. With a receipt its state decides, as on the phone (R8 review r1, F2): a deleted
 * workspace's answer folds, a `pinned` one is Pinned, and the rest (an unknown state token too) go by the received
 * stamp. The deleted and pinned states are disjoint, so the order of the tests carries no rule. Without a receipt (an
 * older server) the delivery decides, as before receipts.
 */
export const yourAnswersSections = (entries: readonly IYourAnswer[], now: number): IYourAnswersSections => {
  const sections: IYourAnswersSections = { notReceived: [], receivedNotDone: [], pinned: [], deleted: [] };
  for (const entry of entries) {
    const { receipt } = entry;
    if (receipt === null) {
      (entry.delivery?.state === 'acknowledged' ? sections.receivedNotDone : sections.notReceived).push(entry);
    } else if (isDeletedWorkspaceAnswer(receipt, now)) {
      sections.deleted.push(entry);
    } else if (receiptStateAt(receipt, now) === 'pinned') {
      sections.pinned.push(entry);
    } else if (receipt.receivedAt === null) {
      sections.notReceived.push(entry);
    } else {
      sections.receivedNotDone.push(entry);
    }
  }
  const red = (entry: IYourAnswer): number => (entry.receipt && isRedReceiptState(receiptStateAt(entry.receipt, now)) ? 0 : 1);
  sections.notReceived.sort((left, right) => red(left) - red(right) || answeredAtOf(left) - answeredAtOf(right) || left.item.id.localeCompare(right.item.id));
  sections.receivedNotDone.sort((left, right) => answeredAtOf(right) - answeredAtOf(left) || left.item.id.localeCompare(right.item.id));
  sections.pinned.sort((left, right) => (left.receipt?.pin?.until ?? 0) - (right.receipt?.pin?.until ?? 0) || left.item.id.localeCompare(right.item.id));
  sections.deleted.sort((left, right) => compareCodeUnits(left.item.workspaceId, right.item.workspaceId)
    || answeredAtOf(left) - answeredAtOf(right) || compareCodeUnits(left.item.id, right.item.id));
  return sections;
};

/**
 * The fold (R8 review r1, F1): the line and each workspace's count from the served totals, and under each workspace the
 * rows the snapshot served for it, in the section's order. The slim snapshot serves few orphaned rows, or none.
 */
export const deletedWorkspacesFoldOf = (
  snapshot: Pick<IMissionSnapshot, 'orphanedTotal' | 'orphanedByWorkspace'>,
  deleted: readonly IYourAnswer[],
): IDeletedWorkspacesFold => {
  const fold = deletedWorkspacesFold(snapshot, deleted.map((entry) => entry.item.workspaceId));
  return {
    line: fold.line,
    groups: fold.groups.map((group) => ({ ...group, entries: deleted.filter((entry) => entry.item.workspaceId === group.workspaceId) })),
  };
};

/**
 * Whether "Your answers" has anything to show: a served row, or a served total that the slim snapshot cut to zero rows
 * (R8 review r1, F1.3). A cut list never reads as empty.
 */
export const hasYourAnswers = (
  snapshot: Pick<IMissionSnapshot, 'orphanedTotal' | 'receivedNotDoneTotal' | 'acknowledgedUnresolvedTotal' | 'pinnedTotal'>,
  entries: readonly IYourAnswer[],
): boolean =>
  entries.length > 0
  || [snapshot.orphanedTotal, snapshot.receivedNotDoneTotal ?? snapshot.acknowledgedUnresolvedTotal, snapshot.pinnedTotal]
    .some((total) => typeof total === 'number' && total > 0);

/** The label of one answer at [now]: the label map with a receipt, the neutral delivery word without one. */
export const yourAnswerLabel = (entry: IYourAnswer, context: IReceiptLabelContext, now: number): IReceiptLabel =>
  (entry.receipt ? receiptLabel(entry.receipt, context, now) : noReceiptLabel(entry.delivery));

// ─── the owner board line (design §5; the field is R2b's `receipts`) ─────

export type TBoardAnswersLine =
  | { kind: 'absent'; text: string }
  | { kind: 'unreadable'; text: string }
  | { kind: 'counts'; text: string; receipts: IBoardReceipts };

/**
 * `Your answers: <a> not received · <b> not done over 24 h`. A server that does not serve the field reads `—`; a
 * served null is Mission Control unreadable.
 */
export const boardAnswersLine = (receipts: IBoardReceipts | null | undefined): TBoardAnswersLine => {
  if (receipts === undefined) return { kind: 'absent', text: `Your answers: ${STAMP_ABSENT}` };
  if (receipts === null) return { kind: 'unreadable', text: 'Your answers: not measured: Mission Control could not be read.' };
  return {
    kind: 'counts',
    text: `Your answers: ${receipts.counts.notReceived} not received · ${receipts.counts.overdue} not done over 24 h`,
    receipts,
  };
};

// ─── the workspace delete dialog (design §8.2: it names what the delete closes, and never blocks) ─

export type IDeleteCloses = IMissionDeleteCloses;

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The dialog's sentence, or null when the delete closes nothing. */
export const deleteClosesText = (closes: IDeleteCloses): string | null => {
  const lost = closes.answers.filter((answer) => answer.noReceipt).length;
  const parts = [
    ...(closes.questions.length ? [count(closes.questions.length, 'open question', 'open questions')] : []),
    ...(closes.answers.length
      ? [`${count(closes.answers.length, 'answer', 'answers')} not done${lost ? ` (${lost} with no receipt)` : ''}`]
      : []),
  ];
  return parts.length ? `The delete closes ${parts.join(' and ')} in Mission Control.` : null;
};
