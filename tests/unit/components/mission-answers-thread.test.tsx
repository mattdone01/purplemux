import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import type { NextRouter } from 'next/router';
import {
  answerWords,
  clientAttachmentRefusal,
  commentDeliveryText,
  historyRequestUrl,
  itemStateLabel,
  pastedFileName,
  recentClosedItems,
} from '@/components/features/mission-control/answers-model';
import {
  MissionItemView,
  MissionReadError,
  ThreadComposer,
  readStateOf,
} from '@/components/features/mission-control/mission-thread';
import { MissionHistoryView, historyStateOf } from '@/components/features/mission-control/mission-history';
import { RecentSection, ThreadLink } from '@/components/features/mission-control/mission-control-needs-you';
import MissionViewNav from '@/components/features/mission-control/mission-view-nav';
import {
  addDraftFiles,
  canSendDraft,
  getThreadDraft,
  removeDraftFile,
  resetThreadDrafts,
  retryDraftFile,
  sendThreadDraft,
  setThreadDraftText,
  uploadMissionAttachment,
} from '@/components/features/mission-control/thread-draft-store';
import type {
  IMissionAttachment,
  IMissionAttentionItem,
  IMissionComment,
  IMissionHistoryRow,
  IMissionItemDetail,
  IMissionSnapshot,
} from '@/types/mission-control';

const AT = Date.UTC(2026, 10, 3, 6, 30); // Tue 3 Nov 17:30 AEDT

const router = { pathname: '/mission-control', route: '/mission-control', query: {}, asPath: '/mission-control', isReady: true,
  push: async () => true, replace: async () => true, prefetch: async () => undefined, back: () => undefined, beforePopState: () => undefined,
  events: { on: () => undefined, off: () => undefined, emit: () => undefined }, isFallback: false, isLocaleDomain: false, isPreview: false,
  basePath: '', reload: () => undefined, forward: () => undefined } as unknown as NextRouter;
const render = (element: ReactElement): string =>
  renderToStaticMarkup(<RouterContext.Provider value={router}>{element}</RouterContext.Provider>);

const item = (over: Partial<IMissionAttentionItem> = {}): IMissionAttentionItem => ({
  id: 'item-a', workspaceId: 'ws-pay', runId: 'run-1', revision: 2, state: 'answered', kind: 'question',
  title: 'Send the note to Priya', context: 'Priya is at the **bank**.', storyIds: [],
  options: [{ id: 'yes', label: 'Yes, send it' }], recommendation: null, blockingScope: 'story', canContinue: true,
  evidence: { source: 'agent', sourceId: 'e-1', observedAt: AT, confidence: 'confirmed' }, answerId: 'answer-1', resolution: null,
  humanReview: null, candidateReason: null, class: null, defaultOptionId: null, autoAnswer: null, evidenceLinks: [], lint: [],
  changes: null, followsUp: null, followedBy: null, createdAt: AT - 3_600_000, updatedAt: AT,
  thread: { comments: 0, attachments: 0, unreadReplies: 0, lastCommentAt: null },
  ...over,
});

const png: IMissionAttachment = { id: 'f-png', filename: 'reply.png', size: 2048, mime: 'image/png', createdAt: AT, url: '/api/mission-control/attachments/f-png' };
const pdf: IMissionAttachment = { id: 'f-pdf', filename: 'statement.pdf', size: 3 * 1024 * 1024, mime: 'application/pdf', createdAt: AT, url: '/api/mission-control/attachments/f-pdf' };

const comment = (over: Partial<IMissionComment> = {}): IMissionComment => ({
  id: 'c-1', itemId: 'item-a', workspaceId: 'ws-pay', author: 'owner', actor: 'owner', text: 'Priya replied: approved',
  attachments: [], createdAt: AT, delivery: { state: 'delivered', route: 'asker', tabId: 'tab-1', reason: null, deliveredAt: AT }, ...over,
});

const detail = (over: Partial<IMissionItemDetail> = {}): IMissionItemDetail => ({
  schemaVersion: 1,
  item: item(),
  answers: [{
    id: 'answer-1', workspaceId: 'ws-pay', runId: 'run-1', itemId: 'item-a', actor: 'owner', submissionId: 's', expectedRevision: 1,
    appliedRevision: 1, optionIds: ['yes'], text: 'cc the bank', actionCompleted: false, source: 'web', createdAt: AT - 1_800_000, attachments: [pdf],
  }],
  deliveries: [],
  comments: [],
  workspaceName: 'Payments',
  readAt: null,
  ...over,
});

const snapshotOf = (items: IMissionAttentionItem[], over: Partial<IMissionSnapshot> = {}): IMissionSnapshot => ({
  schemaVersion: 1, cursor: 1, generatedAt: AT, workspaces: [], runs: [], items, answers: [], deliveries: [], recentEvents: [], bootstrap: null, ...over,
});

const response = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => resetThreadDrafts());
afterEach(() => vi.restoreAllMocks());

describe('answers model', () => {
  it('labels every state and delivery through a map with a neutral fallback', () => {
    expect(itemStateLabel('cancelled')).toBe('Cancelled');
    expect(itemStateLabel('toString')).toBe('State not in the label map');
    expect(commentDeliveryText(null)).toBeNull();
    expect(commentDeliveryText({ state: 'queued', route: 'orchestrator', tabId: 't', reason: null, deliveredAt: null }))
      .toBe('Waiting for the agent tab (the workspace orchestrator)');
    expect(commentDeliveryText({ state: 'held', route: null, tabId: null, reason: 'no-live-target', deliveredAt: null }))
      .toBe('Not delivered: no agent tab is running in the workspace; it tries again every minute for 24 hours');
    expect(commentDeliveryText({ state: 'held', route: null, tabId: null, reason: 'inbox-dropped:x', deliveredAt: null }))
      .toBe('Not delivered: the agent inbox held it');
    expect(commentDeliveryText({ state: 'weird' as never, route: null, tabId: null, reason: null, deliveredAt: null }))
      .toBe('Delivery state not in the label map');
  });

  it('keeps the 20 newest closed items for Recent', () => {
    const items = Array.from({ length: 25 }, (_, index) => item({ id: `c-${index}`, updatedAt: AT + index }));
    const recent = recentClosedItems(snapshotOf([...items, item({ id: 'open', state: 'open', updatedAt: AT + 99 })]));
    expect(recent).toHaveLength(20);
    expect(recent[0].id).toBe('c-24');
    expect(recent.map((entry) => entry.id)).not.toContain('open');
  });

  it('writes an answer as words, and an option no longer in the question as a neutral phrase', () => {
    expect(answerWords(item(), { optionIds: ['yes'], text: 'now', actionCompleted: false })).toBe('Yes, send it — now');
    expect(answerWords(item(), { optionIds: ['gone'], text: '', actionCompleted: false })).toBe('An option no longer in the question');
    expect(answerWords(item(), { optionIds: [], text: '', actionCompleted: true })).toBe('Done');
  });

  it('checks a file in the browser before an upload, and names a pasted image', () => {
    expect(clientAttachmentRefusal({ name: 'a.png', size: 10 })).toBeNull();
    expect(clientAttachmentRefusal({ name: 'a.exe', size: 10 })).toMatch(/not allowed/);
    expect(clientAttachmentRefusal({ name: 'a.pdf', size: 26 * 1024 * 1024 })).toMatch(/25 MB/);
    expect(clientAttachmentRefusal({ name: 'a.txt', size: 0 })).toMatch(/empty/);
    expect(pastedFileName('image/jpeg', AT)).toBe('pasted-2026-11-03T06-30-00-000Z.jpg');
  });

  it('builds the history request', () => {
    expect(historyRequestUrl({ q: '  bank ', state: 'resolved', before: 'cur' }))
      .toBe('/api/mission-control/history?state=resolved&limit=20&q=bank&before=cur');
    expect(historyRequestUrl({ q: '', state: 'closed', before: null })).toBe('/api/mission-control/history?state=closed&limit=20');
  });
});

describe('the item page states', () => {
  it('reads loading, not found, refused, failed, and data with a refresh failure', () => {
    expect(readStateOf(undefined, undefined)).toEqual({ kind: 'loading' });
    expect(readStateOf(undefined, new MissionReadError(404, 'attention item x not found'))).toEqual({ kind: 'not-found', reason: 'attention item x not found' });
    expect(readStateOf(undefined, new MissionReadError(401, 'Authentication required'))).toEqual({ kind: 'refused', reason: 'Authentication required' });
    expect(readStateOf(undefined, new MissionReadError(503, 'storage unavailable'))).toEqual({ kind: 'failed', reason: 'storage unavailable' });
    expect(readStateOf(detail(), new MissionReadError(0, 'network error'))).toMatchObject({ kind: 'data', refreshError: 'network error' });
  });

  const view = (state: Parameters<typeof MissionItemView>[0]['state'], answerSlot?: ReactElement) =>
    render(<MissionItemView itemId="item-a" state={state} answerSlot={answerSlot} composer={<div data-composer-slot />} onRetry={() => undefined} />);

  it('renders loading, not found, refused and failed with Retry, and no composer', () => {
    expect(view({ kind: 'loading' })).toContain('Loading the item…');
    expect(view({ kind: 'not-found', reason: 'attention item item-a not found' })).toContain('Item item-a is not in Mission Control: attention item item-a not found.');
    expect(view({ kind: 'refused', reason: 'Authentication required' })).toContain('The server refused this read: Authentication required.');
    const failed = view({ kind: 'failed', reason: 'storage unavailable' });
    expect(failed).toContain('The item could not load: storage unavailable.');
    expect(failed).toContain('Retry');
    expect(failed).not.toContain('data-composer-slot');
  });

  it('renders a closed item: question, answer with its file, the thread with delivery, AEDT times, and the composer', () => {
    const html = view({
      kind: 'data', refreshError: null, data: detail({
        item: item({ thread: { comments: 2, attachments: 2, unreadReplies: 1, lastCommentAt: AT } }),
        comments: [
          comment({ attachments: [png] }),
          comment({ id: 'c-2', author: 'agent', actor: 'ws-pay/tab-1', text: 'Applied.', delivery: null, createdAt: AT + 60_000 }),
        ],
      }),
    });
    expect(html).toContain('data-item-state="answered"');
    expect(html).toContain('>Answered<');
    expect(html).toContain('Payments');
    expect(html).toContain('<strong>bank</strong>');
    expect(html).toContain('Yes, send it — cc the bank');
    expect(html).toContain('data-attachment-file="f-pdf"');
    expect(html).toContain('3.0 MB');
    expect(html).toContain('data-attachment-image="f-png"');
    expect(html).toContain('src="/api/mission-control/attachments/f-png"');
    expect(html).toContain('Thread (2)');
    expect(html).toContain('>You<');
    expect(html).toContain('Agent (ws-pay/tab-1)');
    expect(html).toContain('Delivered to the agent (the tab that asked)');
    expect(html).toContain('Tue 3 Nov 17:30 AEDT');
    expect(html).toContain('1 new');
    expect(html).toContain('data-composer-slot');
  });

  it('says a cancelled item was not answered, and a gone workspace in words', () => {
    const html = view({ kind: 'data', refreshError: null, data: detail({ item: item({ state: 'cancelled', answerId: null }), answers: [], workspaceName: null }) });
    expect(html).toContain('Not answered; the agent cancelled the question.');
    expect(html).toContain('workspace ws-pay (no longer in the layout)');
    expect(html).toContain('No replies yet.');
  });

  it('puts the answer card of an open item in place of the answer', () => {
    const html = view({ kind: 'data', refreshError: null, data: detail({ item: item({ state: 'open', answerId: null }), answers: [] }) }, <div data-answer-card-slot />);
    expect(html).toContain('data-answer-card-slot');
    expect(html).not.toContain('data-no-answer');
  });
});

describe('the reply composer keeps its draft', () => {
  it('keeps the text across a poll that brings new comments, and across a remount', () => {
    setThreadDraftText('item-a', 'Half-written reply');
    const page = (comments: IMissionComment[]) => render(
      <MissionItemView itemId="item-a" state={{ kind: 'data', refreshError: null, data: detail({ comments }) }}
        composer={<ThreadComposer itemId="item-a" onSent={() => undefined} />} onRetry={() => undefined} />,
    );
    const first = page([]);
    const polled = page([comment({ id: 'c-new', author: 'agent', actor: 'ws-pay/tab-1', delivery: null, text: 'A new agent reply' })]);
    expect(first).toContain('Half-written reply</textarea>');
    expect(polled).toContain('A new agent reply');
    expect(polled).toContain('Half-written reply</textarea>');
    // Another item has its own empty draft.
    expect(render(<ThreadComposer itemId="item-b" onSent={() => undefined} />)).toContain('></textarea>');
  });

  it('sends text and ready files once, then empties the draft and takes a new submission id', async () => {
    await addDraftFiles('item-a', [new File(['x'], 'a.png', { type: 'image/png' })], async () => ({ ok: true, attachment: png }));
    setThreadDraftText('item-a', '  done  ');
    const before = getThreadDraft('item-a');
    const post = vi.fn(async () => response(201, { comment: comment(), replayed: false }));
    expect(await sendThreadDraft('item-a', post)).toMatchObject({ replayed: false });
    expect(post).toHaveBeenCalledWith('item-a', { submissionId: before.submissionId, text: 'done', attachmentIds: ['f-png'] });
    const after = getThreadDraft('item-a');
    expect(after).toMatchObject({ text: '', files: [], status: 'idle' });
    expect(after.submissionId).not.toBe(before.submissionId);
  });

  it('keeps the text after a failed send; a resend keeps the id, an edit takes a new one', async () => {
    setThreadDraftText('item-a', 'reply');
    const id = getThreadDraft('item-a').submissionId;
    await sendThreadDraft('item-a', async () => response(503, { error: 'Mission Control storage unavailable' }));
    expect(getThreadDraft('item-a')).toMatchObject({ text: 'reply', status: 'error', submissionId: id });
    expect(getThreadDraft('item-a').error).toContain('Mission Control storage unavailable');
    await sendThreadDraft('item-a', async () => { throw new Error('offline'); });
    expect(getThreadDraft('item-a').submissionId).toBe(id);
    setThreadDraftText('item-a', 'reply, edited');
    expect(getThreadDraft('item-a').submissionId).not.toBe(id);
    expect(getThreadDraft('item-a').status).toBe('idle');
  });

  it('shows each file chip state and allows Send only when every file is ready', async () => {
    let finish: (value: { ok: true; attachment: IMissionAttachment }) => void = () => undefined;
    const pending = addDraftFiles('item-a', [new File(['x'], 'slow.png', { type: 'image/png' })],
      () => new Promise((resolve) => { finish = resolve; }));
    expect(getThreadDraft('item-a').files[0].state).toBe('uploading');
    expect(canSendDraft(getThreadDraft('item-a'))).toBe(false);
    finish({ ok: true, attachment: png });
    await pending;
    expect(canSendDraft(getThreadDraft('item-a'))).toBe(true);

    await addDraftFiles('item-a', [new File(['x'], 'tool.exe')]);
    const refused = getThreadDraft('item-a').files[1];
    expect(refused).toMatchObject({ state: 'refused', error: expect.stringContaining('not allowed') });
    expect(canSendDraft(getThreadDraft('item-a'))).toBe(false);
    removeDraftFile('item-a', refused.key);
    expect(canSendDraft(getThreadDraft('item-a'))).toBe(true);

    await addDraftFiles('item-a', [new File(['x'], 'flaky.pdf')], async () => ({ ok: false, refused: false, message: 'The upload failed (HTTP 503).' }));
    const failed = getThreadDraft('item-a').files[1];
    expect(failed.state).toBe('failed');
    const html = render(<ThreadComposer itemId="item-a" onSent={() => undefined} />);
    expect(html).toContain('Upload failed');
    expect(html).toContain('>Retry</button>');
    expect(html).toContain('The upload failed (HTTP 503).');
    await retryDraftFile('item-a', failed.key, async () => ({ ok: true, attachment: pdf }));
    expect(getThreadDraft('item-a').files[1].state).toBe('ready');
  });

  it('uploads the raw file and maps the server refusal reason to words', async () => {
    const file = new File(['%PDF'], 'statement 1.pdf', { type: 'application/pdf' });
    const ok = vi.fn(async () => response(201, pdf));
    expect(await uploadMissionAttachment(file, ok as unknown as typeof fetch)).toEqual({ ok: true, attachment: pdf });
    const [url, init] = ok.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/mission-control/attachments');
    expect((init.headers as Record<string, string>)['x-pmux-filename']).toBe('statement%201.pdf');
    expect(init.body).toBe(file);
    const refused = await uploadMissionAttachment(file, (async () => response(400, { reason: 'content-mismatch', error: 'x' })) as unknown as typeof fetch);
    expect(refused).toEqual({ ok: false, refused: true, message: 'The file content does not match its extension.' });
    const failed = await uploadMissionAttachment(file, (async () => response(500, {})) as unknown as typeof fetch);
    expect(failed).toEqual({ ok: false, refused: false, message: 'The upload failed (HTTP 500).' });
    const offline = await uploadMissionAttachment(file, (async () => { throw new Error('offline'); }) as unknown as typeof fetch);
    expect(offline).toMatchObject({ ok: false, refused: false });
  });
});

describe('History', () => {
  const row = (over: Partial<IMissionHistoryRow> = {}): IMissionHistoryRow => ({
    id: 'item-a', title: 'Send the note', state: 'resolved', workspaceId: 'ws-pay', workspaceName: 'Payments', askedAt: AT - 60_000,
    answeredAt: AT, updatedAt: AT, answerSummary: 'Yes — cc the bank', replyCount: 2, attachmentCount: 1, unreadReplies: 1, ...over,
  });
  const historyView = (state: Parameters<typeof MissionHistoryView>[0]['state'], query = '') => render(
    <MissionHistoryView query={query} filter="closed" state={state} onQuery={() => undefined} onFilter={() => undefined}
      onOlder={() => undefined} onRetry={() => undefined} />,
  );

  it('renders loading, refused, failed with Retry, and empty with the search words', () => {
    expect(historyView({ kind: 'loading' })).toContain('Loading history…');
    expect(historyView({ kind: 'refused', reason: 'Authentication required' })).toContain('The server refused this read: Authentication required.');
    expect(historyView({ kind: 'failed', reason: 'storage unavailable' })).toContain('History could not load: storage unavailable.');
    const empty = { kind: 'data' as const, rows: [], total: 0, nextCursor: null, olderLoading: false, olderError: null };
    expect(historyView(empty, 'priya')).toContain('Nothing matches &quot;priya&quot;.');
    expect(historyView(empty)).toContain('No items in this state.');
  });

  it('renders rows with words, AEDT times, counts and an Older button while more pages wait', () => {
    const html = historyView({ kind: 'data', rows: [row(), row({ id: 'item-b', answeredAt: null, answerSummary: null, workspaceName: null })],
      total: 30, nextCursor: 'cur', olderLoading: false, olderError: null });
    expect(html).toContain('Showing 2 of 30');
    expect(html).toContain('>Resolved<');
    expect(html).toContain('Answered Tue 3 Nov 17:30 AEDT');
    expect(html).toContain('Not answered');
    expect(html).toContain('workspace ws-pay (no longer in the layout)');
    expect(html).toContain('data-unread="1"');
    expect(html).toContain('href="/mission-control?view=answers&amp;item=item-a"');
    expect(html).toContain('data-history-older');
    const failedOlder = historyView({ kind: 'data', rows: [row()], total: 30, nextCursor: 'cur', olderLoading: false, olderError: 'timeout' });
    expect(failedOlder).toContain('Older items could not load: timeout.');
    expect(failedOlder).not.toContain('data-history-older');
  });

  it('merges older pages after the first, and reads a refused first page as refused', () => {
    const first = { data: { schemaVersion: 1 as const, rows: [row()], total: 2, nextCursor: 'c1' }, error: undefined };
    expect(historyStateOf(first, null)).toMatchObject({ kind: 'data', rows: [row()], nextCursor: 'c1' });
    const merged = historyStateOf(first, { key: 'k', rows: [row({ id: 'item-b' })], nextCursor: null, loading: false, error: null });
    expect(merged).toMatchObject({ kind: 'data', nextCursor: null, total: 2 });
    expect((merged as { rows: IMissionHistoryRow[] }).rows.map((entry) => entry.id)).toEqual(['item-a', 'item-b']);
    expect(historyStateOf({ data: undefined, error: new MissionReadError(403, 'forbidden') }, null)).toEqual({ kind: 'refused', reason: 'forbidden' });
    expect(historyStateOf({ data: undefined, error: undefined }, null)).toEqual({ kind: 'loading' });
  });
});

describe('Recent, thread links and the nav badge', () => {
  it('shows Recent with unread badges, then History with the total', () => {
    const html = render(<RecentSection snapshot={snapshotOf([
      item({ thread: { comments: 3, attachments: 0, unreadReplies: 2, lastCommentAt: AT } }),
      item({ id: 'open', state: 'open' }),
    ], { historyTotal: 57 })} />);
    expect(html).toContain('data-recent-item="item-a"');
    expect(html).not.toContain('data-recent-item="open"');
    expect(html).toContain('data-unread="2"');
    expect(html).toContain('History (57)');
    expect(html).toContain('href="/mission-control?view=history"');
  });

  it('shows the empty Recent state, and History with no count from an older server', () => {
    const html = render(<RecentSection snapshot={snapshotOf([])} />);
    expect(html).toContain('No closed items yet.');
    expect(html).toContain('>History</a>');
  });

  it('links an open card to its thread with the unread count', () => {
    expect(render(<ThreadLink item={item({ state: 'open' })} />)).toContain('Open the thread');
    const html = render(<ThreadLink item={item({ state: 'open', thread: { comments: 4, attachments: 0, unreadReplies: 1, lastCommentAt: AT } })} />);
    expect(html).toContain('Thread (4)');
    expect(html).toContain('1 new');
  });

  it('badges Answers in the nav with the unread item count, and nothing at 0 or from an older server', () => {
    const nav = (unread: number | undefined) => render(<MissionViewNav view="history" legacyOpen={false} unreadReplyItems={unread} onSelect={() => undefined} />);
    expect(nav(3)).toContain('data-nav-unread="3"');
    expect(nav(3)).toMatch(/aria-current="page"[^>]*data-view-link="answers"/);
    expect(nav(0)).not.toContain('data-nav-unread');
    expect(nav(undefined)).not.toContain('data-nav-unread');
  });
});
