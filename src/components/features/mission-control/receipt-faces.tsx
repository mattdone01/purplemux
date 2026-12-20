import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { AlertCircle, ArrowUpRight, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { answerCardUrl } from '@/components/features/mission-control/board-model';
import { cutCountText, historyPageUrl, itemPageUrl, unreadRepliesOf } from '@/components/features/mission-control/answers-model';
import { AnsweredByRuleBadge } from '@/components/features/mission-control/mission-control-answer-card';
import {
  STAMP_ABSENT,
  boardAnswersLine,
  deleteClosesText,
  deletedWorkspacesFoldOf,
  hasYourAnswers,
  isRuleAnswer,
  nextReceiptTurnAt,
  receiptPinLine,
  receiptStampRows,
  receiptTextLines,
  yourAnswerLabel,
  yourAnswers,
  yourAnswersSections,
} from '@/components/features/mission-control/receipt-faces-model';
import type { IDeleteCloses, IDeletedWorkspacesFold, IYourAnswer } from '@/components/features/mission-control/receipt-faces-model';
import { faceNow, isRedReceiptState, receiptLabel } from '@/lib/mission-receipts';
import type { IReceiptLabel, IReceiptLabelContext, TReceiptTone } from '@/lib/mission-receipts';
import type { IBoardReceipts } from '@/types/constraint';
import type { IMissionAnswerReceipt, IMissionSnapshot } from '@/types/mission-control';

// The web receipt faces (epic mc-receipts, design §5): the state chip, the stamp panel, "Your answers", the owner board
// line and the delete dialog's notice. Every word comes from `receipt-faces-model.ts` and `src/lib/mission-receipts.ts`.

/** The face reads its clock again at least this often, so "Not received after N min" counts on between polls. */
export const RECEIPT_CLOCK_MAX_MS = 60_000;

/** When the face reads its clock next: the next clock turn of [receipts], or [RECEIPT_CLOCK_MAX_MS] on, if sooner. */
export const nextClockReadAt = (receipts: readonly IMissionAnswerReceipt[], now: number): number => {
  const turn = nextReceiptTurnAt(receipts, now);
  return turn === null ? now + RECEIPT_CLOCK_MAX_MS : Math.min(turn, now + RECEIPT_CLOCK_MAX_MS);
};

/**
 * The face's clock (design §5): `waiting` turns `late` at answeredAt + 120 s between polls. The face reads the clock
 * again at the next turn of [receipts], and at least once a minute while any answer shows. It never runs behind
 * [serverAt], the read's `generatedAt` (R4 review r1, finding 4): a browser clock that runs slow never hides a served red.
 */
export const useReceiptNow = (receipts: readonly IMissionAnswerReceipt[], serverAt?: number | null): number => {
  const [deviceNow, setNow] = useState(() => Date.now());
  const now = faceNow(deviceNow, serverAt);
  const at = receipts.length === 0 ? null : nextClockReadAt(receipts, now);
  useEffect(() => {
    if (at === null) return undefined;
    // `at` is on the face's clock, which may run ahead of the device's by the server's lead: wait out that gap too.
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, at - now));
    return () => clearTimeout(timer);
  }, [at, now]);
  return now;
};

const TONE_CLASSES: Readonly<Record<TReceiptTone, string>> = {
  neutral: 'border-border bg-muted text-foreground/80',
  red: 'border-ui-red/40 bg-ui-red/5 text-ui-red',
  green: 'border-ui-green/30 bg-ui-green/5 text-ui-green',
  amber: 'border-ui-amber/30 bg-ui-amber/5 text-ui-amber',
  blue: 'border-ui-blue/30 bg-ui-blue/5 text-ui-blue',
  dashed: 'border-dashed border-foreground/25 italic text-muted-foreground',
};

/** The state chip: the label in its tone. An unknown state is a dashed word, never the token. */
export const ReceiptChip = ({ label, className }: { label: IReceiptLabel; className?: string }) => (
  <span className={cn('inline-block max-w-full break-words rounded border px-1.5 py-0.5 text-xs', TONE_CLASSES[label.tone], className)}
    data-receipt-tone={label.tone} data-receipt-red={isRedReceiptState(label.state) ? 'true' : undefined}>
    {label.label}
  </span>
);

/** The sentence an answer from a server that reports no receipt shows: absence is never a stamp. */
export const RECEIPT_NOT_AVAILABLE = 'Receipt: not available. This server does not report receipts.';

/** Under an answer on the item page: the chip, Answered / Received / Done, the receipt lines and the pin line. */
export const ReceiptStampPanel = ({
  answerId,
  receipt,
  context,
  now,
}: {
  answerId: string;
  receipt: IMissionAnswerReceipt | undefined;
  context: IReceiptLabelContext;
  now: number;
}) => {
  if (!receipt) {
    return <p className="text-xs text-muted-foreground" data-receipt-absent={answerId}>{RECEIPT_NOT_AVAILABLE}</p>;
  }
  const rows = receiptStampRows(receipt);
  const pin = receiptPinLine(receipt, now);
  return (
    <div className="space-y-1.5" data-receipt-panel={answerId}>
      <ReceiptChip label={receiptLabel(receipt, context, now)} />
      <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-xs">
        {([['Answered', rows.answered], ['Received', rows.received], ['Done', rows.done]] as const).map(([name, value]) => (
          <div key={name} className="contents" data-stamp={name.toLowerCase()}>
            <dt className="text-muted-foreground">{name}</dt>
            <dd className={cn('break-words', value === STAMP_ABSENT && 'text-muted-foreground')}>{value}</dd>
          </div>
        ))}
      </dl>
      {receiptTextLines(receipt).map((line, index) => (
        <p key={index} className="break-words text-xs" data-receipt-line>Receipt · {line}</p>
      ))}
      {pin && <p className="break-words text-xs text-muted-foreground" data-pin-line>{pin}</p>}
    </div>
  );
};

/** The item page's answers: one clock for all of them, so a waiting answer turns late on the open page. */
export const ReceiptClock = ({
  receipts,
  serverAt,
  children,
}: {
  receipts: readonly IMissionAnswerReceipt[];
  serverAt?: number;
  children: (now: number) => ReactNode;
}) => <>{children(useReceiptNow(receipts, serverAt))}</>;

const YourAnswerRow = ({ entry, workspaceName, now }: { entry: IYourAnswer; workspaceName: string; now: number }) => {
  const label = yourAnswerLabel(entry, { workspaceName, resolution: entry.item.resolution }, now);
  const red = isRedReceiptState(label.state);
  const unread = unreadRepliesOf(entry.item);
  return (
    <li data-your-answer={entry.item.id}>
      <Link href={itemPageUrl(entry.item.id)} shallow
        className={cn('block min-w-0 rounded-lg border p-3 hover:bg-muted/40', red && 'border-ui-red/50')}>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{workspaceName}</span>
          {unread > 0 && <span className="rounded bg-ui-blue/15 px-1.5 py-0.5 text-ui-blue" data-unread={unread}>{unread} new</span>}
        </div>
        <p className="mt-1 break-words text-sm font-medium">{entry.item.title}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <ReceiptChip label={label} />
          {isRuleAnswer(entry.item, entry.answer) && <AnsweredByRuleBadge />}
        </div>
      </Link>
    </li>
  );
};

const SubHeading = ({ title, count, id }: { title: string; count: string; id: string }) => (
  <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground" data-your-answers-part={id}>
    {title}
    <span className="rounded bg-muted px-1.5 py-0.5 normal-case tabular-nums">{count}</span>
  </h3>
);

/**
 * "Your answers" (design §5, web), after "Needs you": Not received (red first), Received not done, and Pinned (collapsed,
 * with its count). Nothing renders when the owner has no answered item open.
 */
export const YourAnswersSection = ({ snapshot }: { snapshot: IMissionSnapshot }) => {
  const entries = yourAnswers(snapshot);
  const now = useReceiptNow(entries.flatMap((entry) => (entry.receipt ? [entry.receipt] : [])), snapshot.generatedAt);
  if (!hasYourAnswers(snapshot, entries)) return null;
  const sections = yourAnswersSections(entries, now);
  const fold = deletedWorkspacesFoldOf(snapshot, sections.deleted);
  const name = (workspaceId: string) => snapshot.workspaces.find((workspace) => workspace.workspaceId === workspaceId)?.name ?? workspaceId;
  const row = (entry: IYourAnswer) => <YourAnswerRow key={entry.item.id} entry={entry} workspaceName={name(entry.item.workspaceId)} now={now} />;
  // A server with receipts serves the section's own total; an older one only the acknowledged total (pinned inside it).
  const receivedTotal = snapshot.receivedNotDoneTotal ?? snapshot.acknowledgedUnresolvedTotal;
  return (
    <div className="min-w-0 space-y-3" data-your-answers>
      <div>
        <h2 className="text-sm font-semibold">Your answers</h2>
        <p className="mt-1 text-xs text-muted-foreground">Each answer you gave, until an agent received it and the item is done.</p>
      </div>
      {sections.notReceived.length > 0 && (
        <div className="space-y-2">
          <SubHeading id="not-received" title="Not received" count={`${sections.notReceived.length}`} />
          <ul className="grid min-w-0 gap-2 xl:grid-cols-2">{sections.notReceived.map(row)}</ul>
        </div>
      )}
      {(sections.receivedNotDone.length > 0 || (receivedTotal ?? 0) > 0) && (
        <div className="space-y-2">
          <SubHeading id="received-not-done" title="Received, not done" count={cutCountText(sections.receivedNotDone.length, receivedTotal)} />
          <ul className="grid min-w-0 gap-2 xl:grid-cols-2">{sections.receivedNotDone.map(row)}</ul>
          {receivedTotal !== undefined && receivedTotal > sections.receivedNotDone.length && (
            <Link href={historyPageUrl()} shallow className="text-xs text-ui-blue hover:underline" data-received-more>
              See all {receivedTotal} in History
            </Link>
          )}
        </div>
      )}
      {(sections.pinned.length > 0 || (snapshot.pinnedTotal ?? 0) > 0) && (
        <details className="space-y-2" data-your-answers-pinned>
          <summary className="cursor-pointer list-none">
            <SubHeading id="pinned" title="Pinned" count={cutCountText(sections.pinned.length, snapshot.pinnedTotal)} />
          </summary>
          <ul className="mt-2 grid min-w-0 gap-2 xl:grid-cols-2">{sections.pinned.map(row)}</ul>
        </details>
      )}
      {fold.line !== null && <DeletedWorkspacesFold fold={fold} row={row} />}
    </div>
  );
};

/**
 * R8: the answers of deleted workspaces as ONE collapsed line, never red and in no other count. The line counts the
 * served totals (review r1, F1), not the rows the slim snapshot served. Opened: one row per workspace, "<ws id>: <count>
 * answers" (deleted, so no name), the rows served for it, and, when fewer than the count were served, the cut and the
 * History route. A first day that opens with hundreds of amber rows reads as hundreds of problems.
 */
const DeletedWorkspacesFold = ({ fold, row }: {
  fold: IDeletedWorkspacesFold;
  row: (entry: IYourAnswer) => ReactNode;
}) => (
  <details className="space-y-2" data-your-answers-deleted>
    <summary className="cursor-pointer list-none text-xs text-muted-foreground" data-deleted-line>{fold.line}</summary>
    {fold.groups.map((group) => (
      <div key={group.workspaceId} className="mt-2 space-y-2" data-deleted-workspace={group.workspaceId}>
        <h4 className="text-xs font-medium text-muted-foreground">{group.heading}</h4>
        {group.entries.length > 0 && <ul className="grid min-w-0 gap-2 xl:grid-cols-2">{group.entries.map(row)}</ul>}
        {group.cut !== null && (
          <p className="text-xs text-muted-foreground" data-deleted-cut={group.workspaceId}>
            {group.cut} ·{' '}
            <Link href={historyPageUrl()} shallow className="text-ui-blue hover:underline">See all {group.count} in History</Link>
          </p>
        )}
      </div>
    ))}
  </details>
);

/** Owner board, Needs you: one line, each counted item linked to its card. */
export const BoardAnswersLine = ({ receipts }: { receipts: IBoardReceipts | null | undefined }) => {
  const line = boardAnswersLine(receipts);
  if (line.kind !== 'counts') {
    return <p className="text-sm text-muted-foreground" data-board-answers={line.kind}>{line.text}</p>;
  }
  const rows = [...line.receipts.notReceived, ...line.receipts.overdue];
  return (
    <div className="space-y-1" data-board-answers="counts">
      <p className="text-sm">{line.text}</p>
      {rows.length > 0 && (
        <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
          {rows.map((row) => (
            <li key={row.answerId}>
              <Link href={answerCardUrl(row.itemId)} className="inline-flex items-center gap-0.5 text-ui-blue hover:underline" data-board-answer={row.itemId}>
                {row.title || row.itemId}<ArrowUpRight className="h-3 w-3" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export const deleteClosesUrl = (workspaceId: string): string =>
  `/api/mission-control/delete-closes?workspaceId=${encodeURIComponent(workspaceId)}`;

const readDeleteCloses = async (url: string): Promise<IDeleteCloses> => {
  const response = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error || response.statusText || `HTTP ${response.status}`);
  }
  return response.json() as Promise<IDeleteCloses>;
};

const NAMED_LIMIT = 5;

/** The notice as markup, for each read state. It never blocks the delete (design §8.2). */
export const DeleteClosesView = ({
  state,
  onRetry,
}: {
  state: { kind: 'loading' } | { kind: 'failed'; reason: string } | { kind: 'data'; closes: IDeleteCloses };
  onRetry: () => void;
}) => {
  if (state.kind === 'loading') {
    return <p role="status" className="text-xs text-muted-foreground" data-delete-closes="loading">Reading what the delete closes in Mission Control…</p>;
  }
  if (state.kind === 'failed') {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-xs text-ui-red" data-delete-closes="failed">
        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 break-words">Mission Control could not be read: {state.reason}. The delete still closes its items.</span>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}><RefreshCw className="h-3.5 w-3.5" />Retry</Button>
      </div>
    );
  }
  const text = deleteClosesText(state.closes);
  if (text === null) return <p className="text-xs text-muted-foreground" data-delete-closes="empty">No open Mission Control item or answer is in this workspace.</p>;
  const named = [
    ...state.closes.questions.map((question) => ({ ...question, note: 'question' })),
    ...state.closes.answers.map((answer) => ({ ...answer, note: answer.noReceipt ? 'answer, no receipt' : 'answer, not done' })),
  ];
  return (
    <div className="space-y-1 rounded-md border border-ui-amber/30 bg-ui-amber/5 px-3 py-2 text-xs" data-delete-closes="data">
      <p className="font-medium">{text}</p>
      <ul className="list-disc space-y-0.5 pl-4">
        {named.slice(0, NAMED_LIMIT).map((entry) => (
          <li key={entry.itemId} className="break-words" data-delete-closes-item={entry.itemId}>{entry.title || entry.itemId} ({entry.note})</li>
        ))}
      </ul>
      {named.length > NAMED_LIMIT && <p className="text-muted-foreground">and {named.length - NAMED_LIMIT} more.</p>}
    </div>
  );
};

/** The live notice: read once when the dialog opens. */
export const DeleteClosesNotice = ({ workspaceId }: { workspaceId: string }) => {
  const read = useSWR<IDeleteCloses>(deleteClosesUrl(workspaceId), readDeleteCloses, { revalidateOnFocus: false, shouldRetryOnError: false });
  const state = read.data ? { kind: 'data' as const, closes: read.data }
    : read.error ? { kind: 'failed' as const, reason: read.error instanceof Error ? read.error.message : 'the read failed' }
      : { kind: 'loading' as const };
  return <DeleteClosesView state={state} onRetry={() => void read.mutate()} />;
};
