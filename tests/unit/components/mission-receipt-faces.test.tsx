import fs from 'fs';
import path from 'path';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { RouterContext } from 'next/dist/shared/lib/router-context.shared-runtime';
import type { NextRouter } from 'next/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BoardAnswersLine,
  DeleteClosesView,
  RECEIPT_CLOCK_MAX_MS,
  RECEIPT_NOT_AVAILABLE,
  ReceiptChip,
  ReceiptStampPanel,
  YourAnswersSection,
  nextClockReadAt,
} from '@/components/features/mission-control/receipt-faces';
import {
  STAMP_ABSENT,
  boardAnswersLine,
  deleteClosesText,
  nextReceiptTurnAt,
  noReceiptLabel,
  receiptNextTurnAt,
  receiptPinLine,
  receiptStampRows,
  isRuleAnswer,
  receiptTextLines,
  yourAnswers,
  yourAnswersSections,
} from '@/components/features/mission-control/receipt-faces-model';
import { RecentSection } from '@/components/features/mission-control/mission-control-needs-you';
import { MissionItemView } from '@/components/features/mission-control/mission-thread';
import { MISSION_AUTO_ANSWER_ACTOR } from '@/lib/attention-class';
import { receiptLabel, tabText } from '@/lib/mission-receipts';
import type { IReceiptLabelContext, TReceiptTone } from '@/lib/mission-receipts';
import type { IBoardReceipts } from '@/types/constraint';
import type {
  IMissionAnswer,
  IMissionAnswerReceipt,
  IMissionAttentionItem,
  IMissionDelivery,
  IMissionItemDetail,
  IMissionSnapshot,
} from '@/types/mission-control';

// mc-receipts R3: the web receipt faces (design §5, §8.2). Static markup at a set clock: the face reads Date.now(), so
// each test sets the system time.

const MIN = 60_000;
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 3, 23, 0); // Fri 4 Dec 10:00 AEDT

const router = { pathname: '/mission-control', route: '/mission-control', query: {}, asPath: '/mission-control', isReady: true,
  push: async () => true, replace: async () => true, prefetch: async () => undefined, back: () => undefined, beforePopState: () => undefined,
  events: { on: () => undefined, off: () => undefined, emit: () => undefined }, isFallback: false, isLocaleDomain: false, isPreview: false,
  basePath: '', reload: () => undefined, forward: () => undefined } as unknown as NextRouter;
const render = (element: ReactElement): string =>
  renderToStaticMarkup(<RouterContext.Provider value={router}>{element}</RouterContext.Provider>);
const text = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const receipt = (over: Partial<IMissionAnswerReceipt> = {}): IMissionAnswerReceipt => ({
  state: 'waiting', answeredAt: NOW - 30_000, deliveredAt: null, receivedAt: null, receivedBy: null, receivedVia: null,
  acknowledgedAt: null, acknowledgedBy: null, receipts: [], pin: null, resolvedAt: null, closedAs: null,
  receiver: { tabId: 'tab-orch', reason: 'binding' }, steps: [], ...over,
});
const orch = { tabId: 'tab-orch', tabName: 'Orchestrator', identity: 'launch' };

const item = (id: string, over: Partial<IMissionAttentionItem> = {}): IMissionAttentionItem => ({
  id, workspaceId: 'ws-pay', runId: 'run-1', revision: 2, state: 'answered', kind: 'question', title: `Question ${id}`, context: '',
  storyIds: [], options: [{ id: 'yes', label: 'Yes' }], recommendation: null, blockingScope: 'story', canContinue: true,
  evidence: { source: 'agent', sourceId: 'e-1', observedAt: NOW, confidence: 'confirmed' }, answerId: `a-${id}`, resolution: null,
  humanReview: null, candidateReason: null, class: null, defaultOptionId: null, autoAnswer: null, evidenceLinks: [], lint: [],
  changes: null, followsUp: null, followedBy: null, createdAt: NOW - DAY, updatedAt: NOW - MIN, ...over,
});

const answer = (id: string, served: IMissionAnswerReceipt | undefined): IMissionAnswer => ({
  id: `a-${id}`, workspaceId: 'ws-pay', runId: 'run-1', itemId: id, actor: 'owner', source: 'web', submissionId: `s-${id}`,
  expectedRevision: 1, appliedRevision: 1, optionIds: ['yes'], text: '', actionCompleted: false,
  createdAt: served?.answeredAt ?? NOW - 10 * MIN, ...(served ? { receipt: served } : {}),
});

const delivery = (id: string, state: IMissionDelivery['state']): IMissionDelivery => ({
  id: `d-${id}`, answerId: `a-${id}`, workspaceId: 'ws-pay', runId: 'run-1', binding: null, state, attempts: 1, nextAttemptAt: null,
  lastError: null, submittedAt: null, acknowledgedAt: null, updatedAt: NOW - 10 * MIN,
});

const snapshotOf = (rows: Array<[string, IMissionAnswerReceipt | undefined, IMissionDelivery['state']?]>, over: Partial<IMissionSnapshot> = {}): IMissionSnapshot => ({
  schemaVersion: 1, cursor: 1, generatedAt: NOW, runs: [], recentEvents: [], bootstrap: null,
  workspaces: [{ workspaceId: 'ws-pay', name: 'Payments', orphaned: false, activity: 'active', agents: [], runIds: [], openItems: 0,
    awaitingAcknowledgement: 0, lastActivityAt: NOW, lastProgressAt: NOW, stale: false,
    evidence: { source: 'harness', sourceId: 'ws-pay', observedAt: NOW, confidence: 'confirmed' } }],
  items: rows.map(([id], index) => item(id, { updatedAt: NOW - index * MIN })),
  answers: rows.map(([id, served]) => answer(id, served)),
  deliveries: rows.flatMap(([id, , state]) => (state ? [delivery(id, state)] : [])),
  ...over,
});

const context: IReceiptLabelContext = { workspaceName: 'Payments', resolution: null };

describe('the shared vectors on the web chip (design §5)', () => {
  const file = JSON.parse(fs.readFileSync(path.resolve('tests/fixtures/mission-receipt-states.json'), 'utf8')) as {
    vectors: Array<{ name: string; now: number; receipt: IMissionAnswerReceipt; context: IReceiptLabelContext; label: string; tone: TReceiptTone }>;
  };

  it.each(file.vectors.map((vector) => [vector.name, vector] as const))('%s', (_name, vector) => {
    const html = render(<ReceiptChip label={receiptLabel(vector.receipt, vector.context, vector.now)} />);
    expect(text(html)).toBe(vector.label);
    expect(html).toContain(`data-receipt-tone="${vector.tone}"`);
    // Red is late and no-receiver only.
    expect(html.includes('data-receipt-red="true"')).toBe(vector.tone === 'red');
  });

  it('an unknown state token is a dashed word and the token never reaches the face', () => {
    const html = render(<ReceiptChip label={receiptLabel(receipt({ state: 'teleported' as never }), context, NOW)} />);
    expect(text(html)).toBe('State not in the label map');
    expect(html).toContain('data-receipt-tone="dashed"');
    expect(html).toContain('border-dashed');
    expect(html).not.toContain('teleported');
  });
});

describe('the stamp panel (design §5)', () => {
  it('three rows, a stamp not set reads —, then the receipt lines and the pin line', () => {
    const served = receipt({
      state: 'pinned', receivedAt: NOW - 2 * DAY, receivedVia: 'ack', receivedBy: orch, acknowledgedAt: NOW - 2 * DAY, acknowledgedBy: orch,
      receipts: [{ text: 'Holding for release-tool', at: NOW - 2 * DAY, tabId: 'tab-orch' }],
      pin: { until: NOW + 2 * DAY, tool: 'release-tool', reason: 'holds until payment 1', at: NOW - DAY, tabId: 'tab-orch', unpinnedAt: null },
    });
    expect(receiptStampRows(served)).toEqual({
      answered: 'Fri 4 Dec 09:59 AEDT',
      received: 'Wed 2 Dec 10:00 AEDT · acknowledged by Orchestrator (tab-orch)',
      done: STAMP_ABSENT,
    });
    expect(receiptTextLines(served)).toEqual(['Wed 2 Dec 10:00 AEDT · Holding for release-tool']);
    expect(receiptPinLine(served, NOW)).toBe('Pinned until Sun 6 Dec 10:00 AEDT for release-tool: holds until payment 1');
    const html = text(render(<ReceiptStampPanel answerId="a-1" receipt={served} context={context} now={NOW} />));
    expect(html).toContain('Pinned until Sun 6 Dec for release-tool: holds until payment 1');
    expect(html).toContain('Answered Fri 4 Dec 09:59 AEDT Received Wed 2 Dec 10:00 AEDT · acknowledged by Orchestrator (tab-orch) Done —');
    expect(html).toContain('Receipt · Wed 2 Dec 10:00 AEDT · Holding for release-tool');
  });

  it('the admin token, an ack before this epic, and an unknown close are words', () => {
    expect(receiptStampRows(receipt({ receivedAt: NOW, receivedVia: 'ack', receivedBy: { tabId: null, tabName: null, identity: 'admin' } })).received)
      .toBe('Fri 4 Dec 10:00 AEDT · acknowledged by the admin token');
    expect(receiptStampRows(receipt({ receivedAt: NOW, receivedVia: 'ack', receivedBy: null })).received)
      .toBe('Fri 4 Dec 10:00 AEDT · acknowledged by a tab not recorded');
    expect(receiptStampRows(receipt({ resolvedAt: NOW, closedAs: 'merged-elsewhere' as never })).done)
      .toBe('Fri 4 Dec 10:00 AEDT · closed, how not in the label map');
    expect(receiptStampRows(receipt({ receivedAt: NOW, receivedVia: 'carrier-pigeon' as never, receivedBy: orch })).received)
      .toBe('Fri 4 Dec 10:00 AEDT · received by Orchestrator (tab-orch)');
  });

  it('an ended pin says when', () => {
    expect(receiptPinLine(receipt({ pin: { until: NOW + DAY, tool: 'release-tool', reason: null, at: NOW - DAY, tabId: null, unpinnedAt: NOW - MIN } }), NOW))
      .toBe('Pin for release-tool ended Fri 4 Dec 09:59 AEDT');
    expect(receiptPinLine(receipt(), NOW)).toBeNull();
  });

  it('a server that reports no receipt says so; absence is never a stamp', () => {
    const html = render(<ReceiptStampPanel answerId="a-1" receipt={undefined} context={context} now={NOW} />);
    expect(text(html)).toBe(RECEIPT_NOT_AVAILABLE);
    expect(html).not.toContain('data-stamp');
  });
});

describe('the face clock (design §5: waiting turns late at 120 s between polls)', () => {
  it('the next turn of each state', () => {
    expect(receiptNextTurnAt(receipt({ answeredAt: NOW - 30_000 }), NOW)).toBe(NOW - 30_000 + 120_000);
    expect(receiptNextTurnAt(receipt({ answeredAt: NOW - 3 * MIN }), NOW)).toBeNull();
    expect(receiptNextTurnAt(receipt({ receivedAt: NOW - MIN, receivedVia: 'read', receivedBy: orch }), NOW)).toBe(NOW - MIN + DAY);
    const pin = { until: NOW + DAY, tool: 't', reason: null, at: NOW, tabId: null, unpinnedAt: null };
    expect(receiptNextTurnAt(receipt({ receivedAt: NOW, acknowledgedAt: NOW, pin }), NOW)).toBe(NOW + DAY);
    expect(nextReceiptTurnAt([receipt({ answeredAt: NOW - 30_000 }), receipt({ answeredAt: NOW - 100_000 })], NOW)).toBe(NOW + 20_000);
    expect(nextReceiptTurnAt([], NOW)).toBeNull();
  });

  it('the face reads its clock at the next turn, and at least once a minute', () => {
    expect(nextClockReadAt([receipt({ answeredAt: NOW - 100_000 })], NOW)).toBe(NOW + 20_000);
    expect(nextClockReadAt([receipt({ answeredAt: NOW - 10 * MIN })], NOW)).toBe(NOW + RECEIPT_CLOCK_MAX_MS);
  });

  it('the same answer renders neutral 1 ms before the line and red on it, with no new snapshot', () => {
    const snapshot = snapshotOf([['wait', receipt({ answeredAt: NOW - 120_000 + 1 })]]);
    const before = render(<YourAnswersSection snapshot={snapshot} />);
    expect(text(before)).toContain('Sent · waiting for receipt');
    expect(before).not.toContain('data-receipt-red');
    vi.setSystemTime(NOW + 1);
    const after = render(<YourAnswersSection snapshot={snapshot} />);
    expect(text(after)).toContain('Not received after 2 min');
    expect(after).toContain('data-receipt-red="true"');
    expect(after).toContain('border-ui-red/50');
  });
});

// mc-receipts R8: the first day showed 205 amber "Workspace deleted" rows; they fold into one collapsed line.
describe('"Your answers": answers of deleted workspaces fold into one line (R8)', () => {
  const gone = ['ws-a', 'ws-b', 'ws-c', 'ws-d', 'ws-e', 'ws-f', 'ws-g', 'ws-h', 'ws-i'];
  const many = (): IMissionSnapshot => {
    const ids = Array.from({ length: 205 }, (_, index) => `gone-${index}`);
    const snapshot = snapshotOf([
      ...ids.map((id, index): [string, IMissionAnswerReceipt] => [id, receipt({ state: 'orphaned', answeredAt: NOW - (index + 1) * MIN })]),
      ['late', receipt({ state: 'late', answeredAt: NOW - 10 * MIN })],
      ['read', receipt({ state: 'received', answeredAt: NOW - 40 * MIN, receivedAt: NOW - 30 * MIN, receivedVia: 'read', receivedBy: orch })],
    ]);
    snapshot.items = snapshot.items.map((entry, index) => (index < 205 ? { ...entry, workspaceId: gone[index % gone.length] } : entry));
    return snapshot;
  };

  it('205 orphaned answers in 9 workspaces: one collapsed line with the counts, out of every other section', () => {
    const snapshot = many();
    const sections = yourAnswersSections(yourAnswers(snapshot), NOW);
    expect(sections.deleted).toHaveLength(205);
    expect(sections.notReceived.map((entry) => entry.item.id)).toEqual(['late']);
    expect(sections.receivedNotDone.map((entry) => entry.item.id)).toEqual(['read']);
    expect(sections.pinned).toEqual([]);
    const html = render(<YourAnswersSection snapshot={snapshot} />);
    expect(html.match(/data-deleted-line/g)).toHaveLength(1);
    expect(text(html)).toContain('205 answers in 9 deleted workspaces: waiting for a close');
    // Collapsed: a <details> with no open attribute; never red; the other sections count only their own rows.
    expect(html).toMatch(/<details[^>]*data-your-answers-deleted/);
    expect(html).not.toMatch(/<details[^>]*data-your-answers-deleted[^>]*open/);
    expect(text(html)).toContain('Not received 1');
    expect(text(html)).toContain('Received, not done 1');
    const fold = html.slice(html.indexOf('data-your-answers-deleted'));
    expect(fold).not.toContain('data-receipt-red');
    expect(fold).not.toContain('border-ui-red');
  });

  it('opened, it holds every row, grouped by workspace', () => {
    const html = render(<YourAnswersSection snapshot={many()} />);
    const fold = html.slice(html.indexOf('data-your-answers-deleted'));
    expect(fold.match(/data-deleted-workspace=/g)).toHaveLength(9);
    expect(fold.match(/data-your-answer=/g)).toHaveLength(205);
    expect(fold.match(/data-deleted-workspace="ws-a"[\s\S]*?<\/ul>/)?.[0].match(/data-your-answer=/g)).toHaveLength(23);
    expect(text(fold)).toContain('Workspace deleted');
  });

  it('a closed workspace-deleted answer still in the list folds; a live late answer never does', () => {
    const snapshot = snapshotOf([
      ['closed', receipt({ state: 'closed', resolvedAt: NOW - MIN, closedAs: 'workspace-deleted' })],
      ['late', receipt({ state: 'late', answeredAt: NOW - 10 * MIN })],
    ]);
    const sections = yourAnswersSections(yourAnswers(snapshot), NOW);
    expect(sections.deleted.map((entry) => entry.item.id)).toEqual(['closed']);
    expect(text(render(<YourAnswersSection snapshot={snapshot} />))).toContain('1 answer in 1 deleted workspace: waiting for a close');
  });

  it('zero: no line', () => {
    const snapshot = snapshotOf([['late', receipt({ state: 'late', answeredAt: NOW - 10 * MIN })]]);
    expect(yourAnswersSections(yourAnswers(snapshot), NOW).deleted).toEqual([]);
    expect(render(<YourAnswersSection snapshot={snapshot} />)).not.toContain('data-deleted-line');
  });
});

// R8 review r1: the fold counts the served totals (F1), a pinned orphan folds (F2), workspaces sort by code unit (F3).
describe('"Your answers": the fold from the served totals (R8 review r1)', () => {
  const GONE: Array<[string, number]> = [['ws-2x5at2', 4], ['ws-L7eUOX', 37], ['ws-ldhziO', 46], ['ws-lxdAlh', 38], ['ws-o9gb_Q', 1], ['ws-zOfVyu', 79]];
  const totals = { orphanedTotal: 205, orphanedByWorkspace: GONE.map(([workspaceId, count]) => ({ workspaceId, count })) };
  const orphanIn = (snapshot: IMissionSnapshot, ids: string[], workspaceId: string): IMissionSnapshot => ({
    ...snapshot, items: snapshot.items.map((entry) => (ids.includes(entry.id) ? { ...entry, workspaceId } : entry)),
  });

  it('a slimmed snapshot that serves none of 205: the section shows, the line says 205 in 6, each workspace its count', () => {
    const snapshot = snapshotOf([], totals);
    const html = render(<YourAnswersSection snapshot={snapshot} />);
    expect(text(html)).toContain('205 answers in 6 deleted workspaces: waiting for a close');
    const fold = html.slice(html.indexOf('data-your-answers-deleted'));
    expect(fold.match(/data-deleted-workspace="([^"]+)"/g)?.map((attr) => attr.slice(24, -1))).toEqual(GONE.map(([workspaceId]) => workspaceId));
    expect(text(fold)).toContain('ws-zOfVyu: 79 answers');
    expect(text(fold)).toContain('ws-o9gb_Q: 1 answer');
    expect(text(fold)).toContain('0 of 79 shown · See all 79 in History');
    expect(fold).not.toContain('data-your-answer=');
  });

  it('2 of 205 served: the line still says 205 in 6, the 2 rows show, and the cut says so', () => {
    const rows: Array<[string, IMissionAnswerReceipt]> = [
      ['gone-1', receipt({ state: 'orphaned', answeredAt: NOW - 2 * MIN })],
      ['gone-2', receipt({ state: 'orphaned', answeredAt: NOW - MIN })],
    ];
    const html = render(<YourAnswersSection snapshot={orphanIn(snapshotOf(rows, totals), ['gone-1', 'gone-2'], 'ws-zOfVyu')} />);
    expect(text(html)).toContain('205 answers in 6 deleted workspaces: waiting for a close');
    const group = html.match(/data-deleted-workspace="ws-zOfVyu"[\s\S]*?data-deleted-cut="ws-zOfVyu"[\s\S]*?<\/p>/)?.[0] ?? '';
    expect(group.match(/data-your-answer=/g)).toHaveLength(2);
    expect(text(group)).toContain('2 of 79 shown · See all 79 in History');
  });

  it('zero orphaned and no row: no section, no line', () => {
    expect(render(<YourAnswersSection snapshot={snapshotOf([], { orphanedTotal: 0, orphanedByWorkspace: [] })} />)).toBe('');
  });

  it('a cut list never reads as empty: a received total with no served row still shows its heading and route', () => {
    const html = render(<YourAnswersSection snapshot={snapshotOf([], { receivedNotDoneTotal: 3, orphanedTotal: 0, orphanedByWorkspace: [] })} />);
    expect(text(html)).toContain('Received, not done 0 of 3');
    expect(text(html)).toContain('See all 3 in History');
  });

  it('a pinned orphan (acknowledged, live pin) folds and is not in Pinned; the Pinned count agrees with pinnedTotal', () => {
    const pin = { until: NOW + 2 * DAY, tool: 'release-tool', reason: null, at: NOW - DAY, tabId: 'tab-orch', unpinnedAt: null };
    const acknowledged = { answeredAt: NOW - 2 * DAY, receivedAt: NOW - 2 * DAY, receivedVia: 'ack' as const, receivedBy: orch, acknowledgedAt: NOW - 2 * DAY, acknowledgedBy: orch, pin };
    const snapshot = orphanIn(snapshotOf([
      ['orphan-pinned', receipt({ state: 'orphaned', ...acknowledged })],
      ['live-pinned', receipt({ state: 'pinned', ...acknowledged })],
    ], { pinnedTotal: 1, orphanedTotal: 1, orphanedByWorkspace: [{ workspaceId: 'ws-gone', count: 1 }] }), ['orphan-pinned'], 'ws-gone');
    const sections = yourAnswersSections(yourAnswers(snapshot), NOW);
    expect(sections.deleted.map((entry) => entry.item.id)).toEqual(['orphan-pinned']);
    expect(sections.pinned.map((entry) => entry.item.id)).toEqual(['live-pinned']);
    const html = render(<YourAnswersSection snapshot={snapshot} />);
    expect(text(html)).toContain('Pinned 1');
    expect(text(html)).toContain('1 answer in 1 deleted workspace: waiting for a close');
  });

  it('workspaces sort by code unit, as the server and the phone sort (F3): upper case before lower case', () => {
    const rows: Array<[string, IMissionAnswerReceipt]> = [
      ['in-alpha', receipt({ state: 'orphaned', answeredAt: NOW - 2 * MIN })],
      ['in-zeta', receipt({ state: 'orphaned', answeredAt: NOW - MIN })],
    ];
    const snapshot = orphanIn(orphanIn(snapshotOf(rows), ['in-alpha'], 'ws-alpha'), ['in-zeta'], 'ws-Zeta');
    expect(yourAnswersSections(yourAnswers(snapshot), NOW).deleted.map((entry) => entry.item.workspaceId)).toEqual(['ws-Zeta', 'ws-alpha']);
    const html = render(<YourAnswersSection snapshot={snapshot} />);
    expect(html.match(/data-deleted-workspace="([^"]+)"/g)).toEqual(['data-deleted-workspace="ws-Zeta"', 'data-deleted-workspace="ws-alpha"']);
  });
});

describe('"Your answers" (design §5, web)', () => {
  const pin = { until: NOW + 2 * DAY, tool: 'release-tool', reason: null, at: NOW - DAY, tabId: 'tab-orch', unpinnedAt: null };
  const rows: Array<[string, IMissionAnswerReceipt]> = [
    ['wait', receipt({ answeredAt: NOW - 30_000 })],
    ['late', receipt({ state: 'late', answeredAt: NOW - 10 * MIN })],
    ['none', receipt({ state: 'no-receiver', answeredAt: NOW - 20 * MIN, receiver: { tabId: null, reason: 'no-live-receiver' } })],
    ['read', receipt({ state: 'received', answeredAt: NOW - 40 * MIN, receivedAt: NOW - 30 * MIN, receivedVia: 'read', receivedBy: orch })],
    ['old', receipt({ state: 'overdue', answeredAt: NOW - 3 * DAY, receivedAt: NOW - 3 * DAY, receivedVia: 'ack', receivedBy: orch, acknowledgedAt: NOW - 3 * DAY })],
    ['pin', receipt({ state: 'pinned', answeredAt: NOW - 2 * DAY, receivedAt: NOW - 2 * DAY, receivedVia: 'ack', receivedBy: orch, acknowledgedAt: NOW - 2 * DAY, pin })],
    ['odd', receipt({ state: 'teleported' as never, answeredAt: NOW - 5 * MIN, receivedAt: NOW - 4 * MIN })],
  ];

  it('sections by the stamps: red first, received newest first, a live pin apart, an unknown token by its stamps', () => {
    const sections = yourAnswersSections(yourAnswers(snapshotOf(rows)), NOW);
    expect(sections.notReceived.map((entry) => entry.item.id)).toEqual(['none', 'late', 'wait']);
    expect(sections.receivedNotDone.map((entry) => entry.item.id)).toEqual(['odd', 'read', 'old']);
    expect(sections.pinned.map((entry) => entry.item.id)).toEqual(['pin']);
  });

  it('renders Not received, Received not done and a collapsed Pinned with its count of the store total', () => {
    const html = render(<YourAnswersSection snapshot={snapshotOf(rows, { receivedNotDoneTotal: 3, pinnedTotal: 4, acknowledgedUnresolvedTotal: 9 })} />);
    const words = text(html);
    expect(words).toContain('Your answers');
    expect(words.indexOf('Not received')).toBeLessThan(words.indexOf('Received, not done'));
    expect(words).toContain('Not received: no live orchestrator in Payments');
    expect(words).toContain('Read 09:30 AEDT by Orchestrator (tab-orch) · no receipt yet');
    expect(words).toContain('Received Tue 1 Dec, not done for 3 days');
    expect(words).toContain('State not in the label map');
    expect(words).not.toContain('teleported');
    // Pinned is collapsed: <details> without open, its count of the store's total.
    expect(html).toMatch(/<details[^>]*data-your-answers-pinned/);
    expect(html).not.toMatch(/<details[^>]*open/);
    expect(words).toContain('Pinned 1 of 4');
    // 3 shown of receivedNotDoneTotal 3: no cut, no History link, the acknowledged total (9) is not used.
    expect(words).toContain('Received, not done 3');
    expect(html).not.toContain('data-received-more');
    // Each row opens its item page.
    expect(html).toContain('href="/mission-control?view=answers&amp;item=late"');
  });

  it('Received, not done counts receivedNotDoneTotal; an older server\'s acknowledged total is the fallback', () => {
    const one: Array<[string, IMissionAnswerReceipt]> = [rows[3]];
    expect(text(render(<YourAnswersSection snapshot={snapshotOf(one, { receivedNotDoneTotal: 2, acknowledgedUnresolvedTotal: 5 })} />)))
      .toContain('Received, not done 1 of 2 Payments Question read Read 09:30 AEDT');
    const fallback = text(render(<YourAnswersSection snapshot={snapshotOf(one, { acknowledgedUnresolvedTotal: 5 })} />));
    expect(fallback).toContain('Received, not done 1 of 5');
    expect(fallback).toContain('See all 5 in History');
  });

  it('an older server with no receipt field is never red: the delivery places and words each answer', () => {
    const snapshot = snapshotOf([['q', undefined, 'queued'], ['s', undefined, 'submitted'], ['k', undefined, 'acknowledged'], ['x', undefined, 'warped' as never]]);
    const sections = yourAnswersSections(yourAnswers(snapshot), NOW + DAY);
    expect(sections.notReceived.map((entry) => entry.item.id)).toEqual(['q', 's', 'x']);
    expect(sections.receivedNotDone.map((entry) => entry.item.id)).toEqual(['k']);
    vi.setSystemTime(NOW + DAY);
    const html = render(<YourAnswersSection snapshot={snapshot} />);
    expect(html).not.toContain('data-receipt-red');
    expect(html).not.toContain('border-ui-red');
    const words = text(html);
    expect(words).toContain('Waiting for the agent tab · this server reports no receipt');
    expect(words).toContain('Acknowledged by the agent · this server reports no receipt');
    expect(words).toContain('Delivery state not in the label map · this server reports no receipt');
    expect(words).not.toContain('warped');
    expect(noReceiptLabel(null)).toEqual({ state: 'no-receipt', label: 'Delivery not reported · this server reports no receipt', tone: 'neutral' });
  });

  it('empty: no answered item renders nothing', () => {
    expect(render(<YourAnswersSection snapshot={snapshotOf([])} />)).toBe('');
    expect(render(<YourAnswersSection snapshot={{ ...snapshotOf(rows), items: snapshotOf(rows).items.map((entry) => ({ ...entry, state: 'resolved' as const })) }} />)).toBe('');
  });
});

// R3 review r1, B1 (as R4 r1 finding 1): a rule's answer keeps its marker beside the receipt, so a late rule answer
// never reads as the owner's own answer stuck.
describe('a rule answer keeps "Answered by rule" beside its receipt', () => {
  const autoAnswer = { rule: 'attention.auto-answer.bookkeeping-minutes', ruleVersion: 2, appliedOptionId: 'yes', at: NOW - 10 * MIN, note: 'n' };
  const late = receipt({ state: 'late', answeredAt: NOW - 10 * MIN });
  const ruleRow = (html: string, id: string, attribute: string): string =>
    html.match(new RegExp(`<li[^>]*${attribute}="${id}"[\\s\\S]*?</li>`))?.[0] ?? '';

  it('the rule is the item\'s autoAnswer, or the answer\'s actor', () => {
    expect(isRuleAnswer({ autoAnswer }, null)).toBe(true);
    expect(isRuleAnswer({ autoAnswer: null }, { actor: MISSION_AUTO_ANSWER_ACTOR })).toBe(true);
    expect(isRuleAnswer({ autoAnswer: null }, { actor: 'owner' })).toBe(false);
    expect(isRuleAnswer({ autoAnswer: null }, null)).toBe(false);
  });

  it('on the Your-answers row: the late chip and the marker; the owner\'s own row has no marker', () => {
    const snapshot = snapshotOf([['rule', late], ['mine', late]]);
    snapshot.items = snapshot.items.map((entry) => (entry.id === 'rule' ? { ...entry, autoAnswer } : entry));
    const html = render(<YourAnswersSection snapshot={snapshot} />);
    const rule = text(ruleRow(html, 'rule', 'data-your-answer'));
    expect(rule).toContain('Not received after 10 min');
    expect(rule).toContain('Answered by rule');
    expect(text(ruleRow(html, 'mine', 'data-your-answer'))).not.toContain('Answered by rule');
  });

  it('on the Recent row: an answer whose actor is the rule carries the marker beside its chip', () => {
    const snapshot = snapshotOf([['rule', late], ['mine', late]]);
    snapshot.answers = snapshot.answers.map((entry) => (entry.itemId === 'rule' ? { ...entry, actor: MISSION_AUTO_ANSWER_ACTOR } : entry));
    const html = render(<RecentSection snapshot={snapshot} />);
    const rule = text(ruleRow(html, 'rule', 'data-recent-item'));
    expect(rule).toContain('Not received after 10 min');
    expect(rule).toContain('Answered by rule');
    expect(text(ruleRow(html, 'mine', 'data-recent-item'))).not.toContain('Answered by rule');
  });
});

// R3 review r1, B3: the stamp rows name a tab with the shared module's words, never a copy.
it('the stamp rows name the tab with the shared tabText', () => {
  const served = receipt({ state: 'received', receivedAt: NOW - MIN, receivedVia: 'read', receivedBy: orch });
  expect(receiptStampRows(served).received.endsWith(`read by ${tabText(orch)}`)).toBe(true);
  expect(tabText(null)).toBe('a tab not recorded');
});

describe('Recent rows carry the state chip', () => {
  it('an answered row shows its receipt label; a row with no receipt shows none', () => {
    const snapshot = snapshotOf([
      ['late', receipt({ state: 'late', answeredAt: NOW - 10 * MIN })],
      ['older', undefined],
    ]);
    const html = render(<RecentSection snapshot={snapshot} />);
    expect(text(html)).toContain('Not received after 10 min');
    expect(html.match(/data-receipt-tone=/g)).toHaveLength(1);
  });

  it('a resolved item reads done with its resolution', () => {
    const served = receipt({ state: 'done', receivedAt: NOW - DAY, receivedVia: 'ack', receivedBy: orch, acknowledgedAt: NOW - DAY, resolvedAt: NOW - MIN, closedAs: 'resolved' });
    const snapshot = snapshotOf([['done', served]]);
    snapshot.items = [item('done', { state: 'resolved', resolution: 'Merged' })];
    expect(text(render(<RecentSection snapshot={snapshot} />))).toContain('Done 09:59 AEDT: Merged');
  });
});

describe('the item page: the stamp panel under each answer', () => {
  const detail = (served: IMissionAnswerReceipt | undefined): IMissionItemDetail => ({
    schemaVersion: 1, item: item('item-a'), answers: [answer('item-a', served)], deliveries: [], comments: [], workspaceName: 'Payments', readAt: null,
  });

  it('with a receipt: the chip, the three rows and — for what is not set', () => {
    const html = render(<MissionItemView itemId="item-a" state={{ kind: 'data', data: detail(receipt({ answeredAt: NOW - 30_000 })), refreshError: null }}
      composer={null} onRetry={() => {}} />);
    expect(html).toContain('data-receipt-panel="a-item-a"');
    expect(text(html)).toContain('Sent · waiting for receipt Answered Fri 4 Dec 09:59 AEDT Received — Done —');
  });

  it('the page turns the answer red at 120 s by its own clock', () => {
    vi.setSystemTime(NOW + 90_000);
    const html = render(<MissionItemView itemId="item-a" state={{ kind: 'data', data: detail(receipt({ answeredAt: NOW - 30_000 })), refreshError: null }}
      composer={null} onRetry={() => {}} />);
    expect(text(html)).toContain('Not received after 2 min');
    expect(html).toContain('data-receipt-red="true"');
  });

  it('a server with no receipt: the sentence, never a stamp', () => {
    const html = render(<MissionItemView itemId="item-a" state={{ kind: 'data', data: detail(undefined), refreshError: null }}
      composer={null} onRetry={() => {}} />);
    expect(text(html)).toContain(RECEIPT_NOT_AVAILABLE);
    expect(html).not.toContain('data-receipt-panel');
  });

  it('loading, refused (unreadable) and failed with Retry keep their faces', () => {
    expect(render(<MissionItemView itemId="item-a" state={{ kind: 'loading' }} composer={null} onRetry={() => {}} />)).toContain('Loading the item');
    expect(text(render(<MissionItemView itemId="item-a" state={{ kind: 'refused', reason: 'no session' }} composer={null} onRetry={() => {}} />)))
      .toContain('The server refused this read: no session.');
    const failed = text(render(<MissionItemView itemId="item-a" state={{ kind: 'failed', reason: 'HTTP 503' }} composer={null} onRetry={() => {}} />));
    expect(failed).toContain('The item could not load: HTTP 503.');
    expect(failed).toContain('Retry');
  });
});

describe('the owner board line (design §5; the field is R2b\'s)', () => {
  const served: IBoardReceipts = {
    notReceived: [{ itemId: 'mc-7', answerId: 'a-7', title: 'Pick a port', answeredAt: NOW - 10 * MIN, receivedAt: null, state: 'late' }],
    overdue: [{ itemId: 'mc-8', answerId: 'a-8', title: '', answeredAt: NOW - 3 * DAY, receivedAt: NOW - 3 * DAY, state: 'overdue' }],
    pinned: 1,
    counts: { notReceived: 1, overdue: 1, pinned: 1 },
  };

  it('absent from the server: —; null: not measured; served: the counts, each item linked to its card', () => {
    expect(boardAnswersLine(undefined)).toEqual({ kind: 'absent', text: 'Your answers: —' });
    expect(boardAnswersLine(null).text).toBe('Your answers: not measured: Mission Control could not be read.');
    expect(boardAnswersLine(served).text).toBe('Your answers: 1 not received · 1 not done over 24 h');
    const html = render(<BoardAnswersLine receipts={served} />);
    expect(html).toContain('href="/mission-control?view=answers&amp;item=mc-7"');
    expect(html).toContain('href="/mission-control?view=answers&amp;item=mc-8"');
    expect(text(html)).toContain('Pick a port');
    expect(text(html)).toContain('mc-8');
    expect(text(render(<BoardAnswersLine receipts={undefined} />))).toBe('Your answers: —');
  });
});

describe('the workspace delete dialog names what the delete closes (design §8.2)', () => {
  const closes = {
    workspaceId: 'ws-old',
    questions: [{ itemId: 'q-1', title: 'Pick a port' }],
    answers: [{ itemId: 'i-1', title: 'Ship it', noReceipt: true }, { itemId: 'i-2', title: 'Hold it', noReceipt: false }],
  };

  it('the sentence names the counts and the answers no agent received', () => {
    expect(deleteClosesText(closes)).toBe('The delete closes 1 open question and 2 answers not done (1 with no receipt) in Mission Control.');
    expect(deleteClosesText({ ...closes, questions: [] , answers: [closes.answers[1]] })).toBe('The delete closes 1 answer not done in Mission Control.');
    expect(deleteClosesText({ workspaceId: 'ws-old', questions: [], answers: [] })).toBeNull();
  });

  it('loading, failed with Retry, empty and the list (five named, then a count); none blocks', () => {
    expect(text(render(<DeleteClosesView state={{ kind: 'loading' }} onRetry={() => {}} />))).toBe('Reading what the delete closes in Mission Control…');
    const failed = text(render(<DeleteClosesView state={{ kind: 'failed', reason: 'HTTP 503' }} onRetry={() => {}} />));
    expect(failed).toContain('Mission Control could not be read: HTTP 503. The delete still closes its items.');
    expect(failed).toContain('Retry');
    expect(text(render(<DeleteClosesView state={{ kind: 'data', closes: { workspaceId: 'ws-old', questions: [], answers: [] } }} onRetry={() => {}} />)))
      .toBe('No open Mission Control item or answer is in this workspace.');
    const many = { ...closes, questions: Array.from({ length: 6 }, (_, index) => ({ itemId: `q-${index}`, title: `Question ${index}` })) };
    const html = text(render(<DeleteClosesView state={{ kind: 'data', closes: many }} onRetry={() => {}} />));
    expect(html).toContain('Question 0 (question)');
    expect(html).not.toContain('Question 5 (question)');
    expect(html).toContain('and 3 more.');
    const named = text(render(<DeleteClosesView state={{ kind: 'data', closes }} onRetry={() => {}} />));
    expect(named).toContain('Ship it (answer, no receipt)');
    expect(named).toContain('Hold it (answer, not done)');
  });
});

describe('a browser clock behind the server never hides a served red (R4 review r1, finding 4)', () => {
  const late = receipt({ state: 'late', answeredAt: NOW - 10 * MIN });

  it('"Your answers" reads the snapshot time as its floor', () => {
    vi.setSystemTime(NOW - 10 * MIN);
    const html = render(<YourAnswersSection snapshot={snapshotOf([['late', late]], { generatedAt: NOW })} />);
    expect(text(html)).toContain('Not received after 10 min');
    expect(html).toContain('data-receipt-red="true"');
  });

  it('the item page reads the item read time as its floor; an older server with no time uses the browser clock', () => {
    vi.setSystemTime(NOW - 10 * MIN);
    const data: IMissionItemDetail = {
      schemaVersion: 1, item: item('item-a'), answers: [answer('item-a', late)], deliveries: [], comments: [], workspaceName: 'Payments', readAt: null,
    };
    const floored = render(<MissionItemView itemId="item-a" state={{ kind: 'data', data: { ...data, generatedAt: NOW }, refreshError: null }}
      composer={null} onRetry={() => {}} />);
    expect(floored).toContain('data-receipt-red="true"');
    const older = text(render(<MissionItemView itemId="item-a" state={{ kind: 'data', data, refreshError: null }} composer={null} onRetry={() => {}} />));
    expect(older).toContain('Sent · waiting for receipt');
  });
});
