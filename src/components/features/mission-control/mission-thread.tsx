import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, ReactNode } from 'react';
import Link from 'next/link';
import useSWR from 'swr';
import { AlertCircle, ArrowLeft, FileText, Paperclip, RefreshCw, Send, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import QuestionMarkdown from '@/components/features/mission-control/question-markdown';
import { ReceiptClock, ReceiptStampPanel } from '@/components/features/mission-control/receipt-faces';
import { aedtTime } from '@/components/features/mission-control/board-model';
import {
  ATTACHMENT_ACCEPT,
  answerWords,
  commentAuthorLabel,
  commentDeliveryText,
  formatBytes,
  isImageAttachment,
  itemStateLabel,
  pastedFileName,
  unreadRepliesOf,
} from '@/components/features/mission-control/answers-model';
import {
  addDraftFiles,
  canSendDraft,
  removeDraftFile,
  retryDraftFile,
  sendThreadDraft,
  setThreadDraftText,
  useThreadDraft,
} from '@/components/features/mission-control/thread-draft-store';
import type { IThreadDraft } from '@/components/features/mission-control/thread-draft-store';
import { subscribeMissionUpdates } from '@/lib/mission-control-cache';
import type { IMissionAttachment, IMissionComment, IMissionItemDetail } from '@/types/mission-control';

// The item page of the Answers section (ADR-0051 §7): question, answer, the reply thread and a composer, for an item
// in any state. Every state of the read renders: loading, not found, refused, failed with Retry, and the item.

export class MissionReadError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'MissionReadError';
  }
}

export const readMissionJson = async <T,>(url: string): Promise<T> => {
  let response: Response;
  try {
    response = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } });
  } catch (error) {
    throw new MissionReadError(0, error instanceof Error ? error.message : 'network error');
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new MissionReadError(response.status, body.error || response.statusText || `HTTP ${response.status}`);
  }
  return response.json() as Promise<T>;
};

export type TReadState<T> =
  | { kind: 'loading' }
  | { kind: 'not-found'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'data'; data: T; refreshError: string | null };

/** One read state from SWR's answer: the data wins, and a later failure shows beside it. */
export const readStateOf = <T,>(data: T | undefined, error: unknown): TReadState<T> => {
  const reason = error instanceof Error ? error.message : error ? 'the read failed' : '';
  if (data !== undefined) return { kind: 'data', data, refreshError: error ? reason : null };
  if (!error) return { kind: 'loading' };
  const status = error instanceof MissionReadError ? error.status : 0;
  if (status === 404) return { kind: 'not-found', reason };
  if (status === 401 || status === 403) return { kind: 'refused', reason };
  return { kind: 'failed', reason };
};

export const ReadFailure = ({ text, onRetry }: { text: string; onRetry: () => void }) => (
  <div role="alert" className="flex flex-col gap-3 rounded-lg border border-ui-red/20 bg-ui-red/5 px-4 py-3 text-sm text-ui-red sm:flex-row sm:items-center sm:justify-between">
    <span className="flex min-w-0 items-start gap-2">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="min-w-0 break-words">{text}</span>
    </span>
    <Button type="button" variant="outline" size="sm" onClick={onRetry} className="w-full shrink-0 sm:w-auto">
      <RefreshCw className="h-4 w-4" />Retry
    </Button>
  </div>
);

export const AttachmentList = ({ attachments }: { attachments: IMissionAttachment[] | undefined }) => {
  if (!attachments?.length) return null;
  return (
    <ul className="flex flex-wrap gap-2" data-attachments>
      {attachments.map((attachment) => (
        <li key={attachment.id} className="min-w-0">
          {isImageAttachment(attachment) ? (
            <a href={attachment.url} target="_blank" rel="noreferrer" className="block" data-attachment-image={attachment.id}>
              <img src={attachment.url} alt={attachment.filename} className="h-24 max-w-[12rem] rounded border object-cover" />
            </a>
          ) : (
            <a href={attachment.url} className="flex max-w-[16rem] items-center gap-1.5 rounded border px-2 py-1 text-xs hover:bg-muted" data-attachment-file={attachment.id}>
              <FileText className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{attachment.filename}</span>
              <span className="shrink-0 text-muted-foreground">{formatBytes(attachment.size)}</span>
            </a>
          )}
        </li>
      ))}
    </ul>
  );
};

/** Per held comment: a "Send again" in flight, or the reason it failed. */
export type TResendState = Readonly<Record<string, { pending: boolean; error: string | null }>>;

export const ThreadComments = ({
  comments,
  onResend,
  resend = {},
}: {
  comments: IMissionComment[];
  onResend?: (commentId: string) => void;
  resend?: TResendState;
}) => {
  if (!comments.length) return <p className="text-sm text-muted-foreground" data-thread-empty>No replies yet.</p>;
  return (
    <ol className="space-y-3" data-thread>
      {comments.map((comment) => {
        const delivery = commentDeliveryText(comment.delivery);
        return (
          <li key={comment.id} data-comment={comment.id} data-comment-author={comment.author}
            className={comment.author === 'owner' ? 'rounded-lg border bg-muted/30 p-3' : 'rounded-lg border border-ui-blue/30 bg-ui-blue/5 p-3'}>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{commentAuthorLabel(comment)}</span>
              <time dateTime={new Date(comment.createdAt).toISOString()}>{aedtTime(comment.createdAt)}</time>
            </div>
            {comment.text && <p className="mt-1.5 whitespace-pre-wrap break-words text-sm">{comment.text}</p>}
            <div className="mt-2"><AttachmentList attachments={comment.attachments} /></div>
            {delivery && <p className="mt-1.5 text-xs text-muted-foreground" data-comment-delivery={comment.delivery?.state}>{delivery}</p>}
            {comment.delivery?.state === 'held' && onResend && (
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={resend[comment.id]?.pending}
                  onClick={() => onResend(comment.id)} data-comment-resend={comment.id}>
                  <RefreshCw className="h-3.5 w-3.5" />{resend[comment.id]?.pending ? 'Sending…' : 'Send again'}
                </Button>
                {resend[comment.id]?.error && <span role="alert" className="text-xs text-ui-red">{resend[comment.id]?.error}</span>}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
};

const FILE_STATE_WORDS: Readonly<Record<string, string>> = {
  uploading: 'Uploading…',
  ready: 'Ready',
  refused: 'Refused',
  failed: 'Upload failed',
};

/** The composer as markup: the text and the chips come from the draft store, never from the polled item. */
export const ThreadComposerView = ({
  itemId,
  draft,
  onText,
  onPick,
  onDropFiles,
  onPasteFiles,
  onRemove,
  onRetryFile,
  onSend,
}: {
  itemId: string;
  draft: IThreadDraft;
  onText: (text: string) => void;
  onPick: () => void;
  onDropFiles: (files: File[]) => void;
  onPasteFiles: (files: File[]) => void;
  onRemove: (key: string) => void;
  onRetryFile: (key: string) => void;
  onSend: () => void;
}) => {
  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length) onDropFiles(files);
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const images = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'));
    if (!images.length) return;
    event.preventDefault();
    const at = Date.now();
    onPasteFiles(images.map((file, index) => new File([file], pastedFileName(file.type, at + index), { type: file.type })));
  };
  return (
    <div className="space-y-2 rounded-lg border p-3" data-thread-composer={itemId}
      onDragOver={(event) => event.preventDefault()} onDrop={onDrop}>
      <label htmlFor={`thread-reply-${itemId}`} className="text-xs font-medium text-muted-foreground">
        Reply on this item. The agent that asked gets it, with the whole thread.
      </label>
      <textarea id={`thread-reply-${itemId}`} value={draft.text} rows={4} maxLength={8000}
        onChange={(event) => onText(event.target.value)} onPaste={onPaste}
        placeholder="Add a reply, or paste or drop a file here"
        className="block w-full resize-y rounded-md border bg-background px-3 py-2 text-sm" data-thread-text />
      {draft.files.length > 0 && (
        <ul className="flex flex-wrap gap-2" data-draft-files>
          {draft.files.map((file) => (
            <li key={file.key} data-draft-file={file.state}
              className={file.state === 'refused' || file.state === 'failed' ? 'max-w-full rounded border border-ui-red/30 px-2 py-1 text-xs text-ui-red' : 'max-w-full rounded border px-2 py-1 text-xs'}>
              <span className="flex items-center gap-1.5">
                <Paperclip className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{file.name}</span>
                <span className="shrink-0 text-muted-foreground">{formatBytes(file.size)} · {FILE_STATE_WORDS[file.state] ?? 'State not in the label map'}</span>
                {file.state === 'failed' && (
                  <button type="button" className="underline" onClick={() => onRetryFile(file.key)}>Retry</button>
                )}
                <button type="button" aria-label={`Remove ${file.name}`} onClick={() => onRemove(file.key)}><X className="h-3.5 w-3.5" /></button>
              </span>
              {file.error && <span className="mt-0.5 block">{file.error}</span>}
            </li>
          ))}
        </ul>
      )}
      {draft.error && <p role="alert" className="text-xs text-ui-red" data-thread-error>{draft.error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onPick}>
          <Paperclip className="h-4 w-4" />Attach
        </Button>
        <Button type="button" size="sm" onClick={onSend} disabled={!canSendDraft(draft)} data-thread-send>
          <Send className="h-4 w-4" />{draft.status === 'sending' ? 'Sending…' : 'Send reply'}
        </Button>
      </div>
    </div>
  );
};

/** The live composer: one draft per item in the store, so the 5 s poll never clears it. */
export const ThreadComposer = ({ itemId, onSent }: { itemId: string; onSent: () => void }) => {
  const draft = useThreadDraft(itemId);
  const input = useRef<HTMLInputElement>(null);
  const add = (files: File[]) => void addDraftFiles(itemId, files);
  return (
    <>
      <input ref={input} type="file" multiple accept={ATTACHMENT_ACCEPT} className="hidden"
        onChange={(event) => {
          add(Array.from(event.target.files ?? []));
          event.target.value = '';
        }} />
      <ThreadComposerView itemId={itemId} draft={draft}
        onText={(text) => setThreadDraftText(itemId, text)}
        onPick={() => input.current?.click()}
        onDropFiles={add}
        onPasteFiles={add}
        onRemove={(key) => removeDraftFile(itemId, key)}
        onRetryFile={(key) => void retryDraftFile(itemId, key)}
        onSend={() => void sendThreadDraft(itemId).then((sent) => { if (sent) onSent(); })} />
    </>
  );
};

const Section = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="min-w-0 space-y-2">
    <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</h2>
    {children}
  </section>
);

/** The item page as markup, for each read state. `answerSlot` is the answer card of an open item. */
export const MissionItemView = ({
  itemId,
  state,
  answerSlot,
  composer,
  onRetry,
  onResend,
  resend,
}: {
  itemId: string;
  state: TReadState<IMissionItemDetail>;
  answerSlot?: ReactNode;
  composer: ReactNode;
  onRetry: () => void;
  onResend?: (commentId: string) => void;
  resend?: TResendState;
}) => {
  const back = (
    <Link href="/mission-control?view=answers" shallow className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-3.5 w-3.5" />Answers
    </Link>
  );
  if (state.kind !== 'data') {
    let body: ReactNode;
    if (state.kind === 'loading') {
      body = (
        <div role="status" aria-live="polite" className="space-y-3">
          <span className="sr-only">Loading the item…</span>
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      );
    } else if (state.kind === 'not-found') {
      body = <p role="status" className="rounded-md border border-dashed px-3 py-2 text-sm text-muted-foreground" data-item-missing={itemId}>
        Item {itemId} is not in Mission Control: {state.reason}.
      </p>;
    } else if (state.kind === 'refused') {
      body = <p role="alert" className="rounded-md border border-ui-amber/30 bg-ui-amber/5 px-3 py-2 text-sm" data-item-refused>
        The server refused this read: {state.reason}. Sign in again to see the item.
      </p>;
    } else {
      body = <ReadFailure text={`The item could not load: ${state.reason}.`} onRetry={onRetry} />;
    }
    return <div className="space-y-3" data-item-page={itemId}>{back}{body}</div>;
  }
  const { item, answers, comments, workspaceName, generatedAt } = state.data;
  return (
    <article className="min-w-0 space-y-5" data-item-page={itemId}>
      {back}
      {state.refreshError && (
        <p role="status" className="text-xs text-ui-red">Live refresh failed: {state.refreshError}. Showing the last read.</p>
      )}
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="rounded bg-muted px-1.5 py-0.5" data-item-state={item.state}>{itemStateLabel(item.state, item.closedAs)}</span>
          <span>{workspaceName ?? `workspace ${item.workspaceId} (no longer in the layout)`}</span>
          <span>Asked {aedtTime(item.createdAt)}</span>
          {unreadRepliesOf(item) > 0 && <span className="rounded bg-ui-blue/15 px-1.5 py-0.5 text-ui-blue">{unreadRepliesOf(item)} new</span>}
        </div>
        <h1 className="break-words text-lg font-semibold">{item.title}</h1>
      </header>
      <Section title="Question">
        {item.decision && <p className="text-sm font-medium">{item.decision}</p>}
        {item.context ? <QuestionMarkdown text={item.context} /> : <p className="text-sm text-muted-foreground">No context was given.</p>}
      </Section>
      {answerSlot ?? (
        <Section title="Answer">
          {answers.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-no-answer>Not answered{item.state === 'cancelled' ? '; the agent cancelled the question' : ''}.</p>
          ) : (
            <ReceiptClock receipts={answers.flatMap((answer) => answer.receipt ?? [])} serverAt={generatedAt}>
              {(now) => answers.map((answer) => (
                <div key={answer.id} className="space-y-2 rounded-lg border p-3" data-answer={answer.id}>
                  <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
                    <span>{answer.actor.startsWith('system:') ? 'The bookkeeping rule' : 'You'}</span>
                    <time dateTime={new Date(answer.createdAt).toISOString()}>{aedtTime(answer.createdAt)}</time>
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm">{answerWords(item, answer)}</p>
                  <AttachmentList attachments={answer.attachments} />
                  {/* Only the item's current answer is closed by the item's close; an earlier one reads its own stamps. */}
                  <ReceiptStampPanel answerId={answer.id} receipt={answer.receipt}
                    context={{ workspaceName, resolution: answer.id === item.answerId ? item.resolution : null }} now={now} />
                </div>
              ))}
            </ReceiptClock>
          )}
          {item.resolution && <p className="text-sm text-muted-foreground">Resolution: {item.resolution}</p>}
        </Section>
      )}
      <Section title={`Thread${comments.length ? ` (${comments.length})` : ''}`}>
        <ThreadComments comments={comments} onResend={onResend} resend={resend} />
      </Section>
      {composer}
    </article>
  );
};

const DETAIL_POLL_MS = 5_000;

/**
 * The read mark for what the page shows: the newest agent reply's time, so a reply that arrives between the poll and
 * the read call stays unread (review r1, finding 8). Null when the page shows no agent reply.
 */
export const readMarkOf = (comments: ReadonlyArray<Pick<IMissionComment, 'author' | 'createdAt'>>): number | null =>
  comments.reduce<number | null>((newest, comment) => (comment.author === 'agent' && (newest === null || comment.createdAt > newest) ? comment.createdAt : newest), null);

/**
 * The read call the item page makes while an agent reply is unread: `{ at }` is the newest agent reply it shows, so a
 * reply that arrives after the poll stays unread. Null when nothing is unread or no agent reply is shown.
 */
export const pendingReadMark = (detail: Pick<IMissionItemDetail, 'item' | 'comments'> | undefined): number | null =>
  (!detail || unreadRepliesOf(detail.item) === 0 ? null : readMarkOf(detail.comments));

export const readMarkRequest = (itemId: string, at: number): { url: string; init: RequestInit } => ({
  url: `/api/mission-control/items/${encodeURIComponent(itemId)}/read`,
  init: { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ at }) },
});

/** The owner's "Send again" on a held comment; the server's reason on a failure. */
export const resendComment = async (itemId: string, commentId: string, fetcher: typeof fetch = fetch): Promise<string | null> => {
  try {
    const response = await fetcher(
      `/api/mission-control/items/${encodeURIComponent(itemId)}/comments/${encodeURIComponent(commentId)}/resend`,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: '{}' },
    );
    if (response.ok) return null;
    const body = await response.json().catch(() => ({})) as { error?: string };
    return `Not sent again: ${body.error || `HTTP ${response.status}`}.`;
  } catch (error) {
    return `Not sent again: ${error instanceof Error ? error.message : 'network error'}.`;
  }
};

/** The item page: polls the detail every 5 s, and marks the thread read while an agent reply is unread. */
export const MissionItemPage = ({ itemId, answerSlot }: { itemId: string; answerSlot?: ReactNode }) => {
  const url = `/api/mission-control/items/${encodeURIComponent(itemId)}`;
  const detail = useSWR<IMissionItemDetail>(url, readMissionJson, {
    refreshInterval: DETAIL_POLL_MS, refreshWhenHidden: false, revalidateOnFocus: true, keepPreviousData: true, dedupingInterval: 2_000,
  });
  // A poll that brings no new reply keeps the same mark, so the effect sends nothing again.
  const readMark = pendingReadMark(detail.data);
  useEffect(() => {
    if (readMark === null) return;
    const request = readMarkRequest(itemId, readMark);
    void fetch(request.url, request.init).catch(() => undefined);
  }, [itemId, readMark]);
  const [resend, setResend] = useState<TResendState>({});
  const { mutate } = detail;
  useEffect(() => subscribeMissionUpdates((signal) => {
    if (document.hidden) return;
    if (signal.itemId && signal.itemId !== itemId) return;
    void mutate();
  }), [itemId, mutate]);
  const onResend = useCallback((commentId: string) => {
    setResend((current) => ({ ...current, [commentId]: { pending: true, error: null } }));
    void resendComment(itemId, commentId).then(async (error) => {
      if (!error) await mutate();
      setResend((current) => ({ ...current, [commentId]: { pending: false, error } }));
    });
  }, [itemId, mutate]);
  return (
    <MissionItemView itemId={itemId} state={readStateOf(detail.data, detail.error)} answerSlot={answerSlot}
      composer={<ThreadComposer itemId={itemId} onSent={() => void detail.mutate()} />}
      onRetry={() => void detail.mutate()} onResend={onResend} resend={resend} />
  );
};
