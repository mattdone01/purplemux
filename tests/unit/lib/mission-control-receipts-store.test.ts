import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const logged = vi.hoisted(() => ({ warn: [] as Array<{ fields: unknown; line: string }> }));
vi.mock('@/lib/logger', () => {
  const logger = {
    trace: () => {}, debug: () => {}, info: () => {}, error: () => {}, fatal: () => {},
    warn: (fields: unknown, line: string) => { logged.warn.push({ fields, line }); },
    child: () => logger,
  };
  return { createLogger: () => logger };
});
import type { ICaller } from '@/lib/caller';
import type { IMissionBinding, IMissionQuestion, TMissionProducerEvent } from '@/types/mission-control';

// mc-receipts R1 (design §1, §2, §6): the record and the contract on the real store, and on the events path
// (applyMissionEventBatch, the fleet config read at call time) with only the live-tab read and the workspace stood in for.

const live = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('@/lib/mission-control-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mission-control-store')>();
  return { ...actual, getMissionControlStore: () => live.store };
});
vi.mock('@/lib/mission-control-runtime', () => ({ observeMissionTarget: vi.fn(async () => ({ state: 'not-live' })) }));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceById: vi.fn(async (id: string) => ({ id, orchestration: { enabled: true, orchestratorTabId: 'tab-orch' } })),
}));
vi.mock('@/lib/mission-question-config', () => ({ readQuestionMinVersion: vi.fn(async () => 1) }));
vi.mock('@/lib/attention-alerts', () => ({ alertOpenedAttention: vi.fn(async () => []) }));
vi.mock('@/lib/curator-service', () => ({ curatorOnMissionEvents: vi.fn() }));

import { isMissionControlError, type MissionControlError } from '@/lib/mission-control-errors';
import { applyMissionEventBatch } from '@/lib/mission-control-events';
import { MissionControlStore, type IMissionCallerTab } from '@/lib/mission-control-store';
import { parseMissionEventBatch } from '@/lib/mission-control-validation';
import { putValue } from '@/lib/fleet-config-http';
import { OWNER_GATE_MODE_KEY } from '@/lib/mission-owner-gate';
import { RECEIPT_MODE_KEY, isAnswerReceiver } from '@/lib/mission-receipts';

const T0 = Date.UTC(2026, 11, 3, 22, 0, 0);
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

const binding: IMissionBinding = { tabId: 'tab-orch', providerId: 'claude', sessionId: 'session-1', generation: 1, runtimeGeneration: 'launch-1' };
const identity = { tabId: binding.tabId, providerId: binding.providerId, sessionId: binding.sessionId, runtimeGeneration: binding.runtimeGeneration };
const reviewAuthority = { resolvedIdentity: identity, configuredOrchestratorTabId: binding.tabId };
const ORCH: IMissionCallerTab = { tabId: 'tab-orch', identity: 'launch', tabName: 'Orchestrator' };
const WORKER: IMissionCallerTab = { tabId: 'tab-worker', identity: 'launch', tabName: 'Worker' };
const admin: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };
const configAuthority = { isWorkspaceOrchestrator: async () => true, now: () => 1 };

const question: IMissionQuestion = {
  kind: 'question', title: 'Choose a rollout', context: 'The migration needs one rollout strategy.', storyIds: [],
  options: [{ id: 'gradual', label: 'Gradual' }, { id: 'direct', label: 'Direct' }],
  recommendation: 'gradual', blockingScope: 'story', canContinue: true,
};
const humanReview = { humanNeed: 'decision' as const, humanReason: 'Only the owner chooses.', handling: 'Checked the plan.', reviewerTabId: binding.tabId };

let directory = '';
let file = '';
let store: MissionControlStore;
let home: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-mc-receipts-'));
  home = vi.spyOn(os, 'homedir').mockReturnValue(directory);
  delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
  file = path.join(directory, 'mission.sqlite');
  store = new MissionControlStore(file);
  live.store = store;
  logged.warn = [];
});

afterEach(() => {
  store.close();
  home.mockRestore();
  vi.useRealTimers();
  fs.rmSync(directory, { recursive: true, force: true });
});

const envelope = (eventId: string, expectedRevision: number, bindingGeneration = 1) => ({
  eventId, schemaVersion: 1 as const, workspaceId: 'ws-a', runId: 'run-a', expectedRevision, producerAt: T0, bindingGeneration,
});

/** A run, an open item for the owner, and the owner's answer at T0: the item is at revision 2, answered. */
const seedAnswer = (itemId = 'item-a', s: MissionControlStore = store): string => {
  if (!s.attentionItem(itemId) && !s.snapshot().runs.length) {
    const start: TMissionProducerEvent = { ...envelope('ev-start', 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: binding.tabId } };
    s.applyEvents([start], new Map([[start.eventId, identity]]));
  }
  const open: TMissionProducerEvent = { ...envelope(`ev-open-${itemId}`, 0), type: 'attention.opened', payload: { itemId, ...question, humanReview } };
  s.applyEvents([open], new Map([[open.eventId, reviewAuthority]]));
  return s.submitAnswer(itemId, { submissionId: `sub-${itemId}`, expectedRevision: 1, optionIds: ['gradual'], text: '', actionCompleted: false }, 'user').answer.id;
};

const ack = (answerId: string, eventId: string, receipt?: string, revision = 2): TMissionProducerEvent =>
  ({ ...envelope(eventId, revision), type: 'answer.acknowledged', payload: { answerId, ...(receipt === undefined ? {} : { receipt }) } });
const pin = (answerId: string, eventId: string, until: number, tool = 'release-tool', reason?: string): TMissionProducerEvent =>
  ({ ...envelope(eventId, 2), type: 'answer.pinned', payload: { answerId, until, tool, ...(reason === undefined ? {} : { reason }) } });
const unpin = (answerId: string, eventId: string): TMissionProducerEvent => ({ ...envelope(eventId, 2), type: 'answer.unpinned', payload: { answerId } });
const as = (caller: IMissionCallerTab | null, ...events: TMissionProducerEvent[]) =>
  store.applyEvents(events, new Map(events.map((event) => [event.eventId, { resolvedIdentity: null, configuredOrchestratorTabId: null, caller }])));

const receipt = (answerId: string) => store.snapshot().answers.find((answer) => answer.id === answerId)?.receipt;
const itemFields = (itemId = 'item-a') => {
  const raw = new Database(file, { readonly: true });
  const row = raw.prepare('SELECT revision, state, updated_at, question_json FROM attention_items WHERE id = ?').get(itemId);
  const changes = (raw.prepare('SELECT COUNT(*) AS n FROM mission_item_changes').get() as { n: number }).n;
  raw.close();
  return { row, changes };
};
/** The answer's mark rows as stored, oldest first (review R1 r1, finding 9: the row itself, not the served receipt). */
const marksOf = (answerId: string) => {
  const raw = new Database(file, { readonly: true });
  const rows = raw.prepare('SELECT event_id, kind, closed_as, tab_id, at FROM mission_answer_marks WHERE answer_id = ? ORDER BY at, rowid')
    .all(answerId) as Array<{ event_id: string; kind: string; closed_as: string | null; tab_id: string | null; at: number }>;
  raw.close();
  return rows;
};
const refusal = (work: () => unknown): MissionControlError => {
  try {
    work();
  } catch (error) {
    if (isMissionControlError(error)) return error;
    throw error;
  }
  throw new Error('expected a refusal');
};

describe('the schema: side tables only (M10)', () => {
  it('keeps user_version 4 and adds the two receipt tables', () => {
    store.close();
    const raw = new Database(file, { readonly: true });
    expect(raw.pragma('user_version', { simple: true })).toBe(4);
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(['mission_answer_marks', 'mission_receipt_steps']));
    raw.close();
    store = new MissionControlStore(file);
  });

  it('backfills the close of each answered item, once, when the marks table is new', () => {
    const resolvedAnswer = seedAnswer('item-a');
    as(ORCH, ack(resolvedAnswer, 'ack-a'));
    vi.setSystemTime(T0 + HOUR);
    as(ORCH, { ...envelope('resolve-a', 2), type: 'attention.resolved', payload: { itemId: 'item-a', resolution: 'Applied' } });
    const cancelledAnswer = seedAnswer('item-b');
    vi.setSystemTime(T0 + 2 * HOUR);
    as(ORCH, { ...envelope('cancel-b', 2), type: 'attention.cancelled', payload: { itemId: 'item-b', reason: 'Superseded' } });
    store.close();
    // A release from before the marks table: the table is not there.
    const raw = new Database(file);
    raw.exec('DROP TABLE mission_answer_marks');
    raw.close();
    store = new MissionControlStore(file);
    expect(receipt(resolvedAnswer)).toMatchObject({ state: 'done', closedAs: 'resolved', resolvedAt: T0 + HOUR });
    expect(receipt(cancelledAnswer)).toMatchObject({ state: 'closed', closedAs: 'cancelled', resolvedAt: T0 + 2 * HOUR });
    // The ack of an answer from before the table: received, by a tab not recorded.
    expect(receipt(resolvedAnswer)).toMatchObject({ receivedVia: 'ack', receivedBy: null, acknowledgedBy: null, acknowledgedAt: T0 });
    store.close();
    store = new MissionControlStore(file);
    const again = new Database(file, { readonly: true });
    expect((again.prepare("SELECT COUNT(*) AS n FROM mission_answer_marks WHERE kind='closed'").get() as { n: number }).n).toBe(2);
    again.close();
  });
});

describe('the invariant: an ack, a receipt, a pin and an unpin change no item field (pinned item prod-standing-yes-7d-1204)', () => {
  it('keeps revision, state, updated_at and question_json, and writes no mission_item_changes row', () => {
    const answerId = seedAnswer();
    const before = itemFields();
    vi.setSystemTime(T0 + MIN);
    as(ORCH, ack(answerId, 'ack-1'));
    vi.setSystemTime(T0 + 2 * MIN);
    as(ORCH, ack(answerId, 'ack-2', 'received; applying the gradual rollout'));
    vi.setSystemTime(T0 + 3 * MIN);
    as(ORCH, pin(answerId, 'pin-1', T0 + 2 * DAY, 'release-tool', 'waits for payment 1'));
    vi.setSystemTime(T0 + 4 * MIN);
    as(ORCH, unpin(answerId, 'unpin-1'));
    expect(itemFields()).toEqual(before);
    expect(before.row).toMatchObject({ revision: 2, state: 'answered', updated_at: T0 });
  });
});

describe('the ack and its receipt (design §2; Owner desk ask 3)', () => {
  it('records the first ack with its tab, and each later receipt; told once that a receipt is owed', () => {
    const answerId = seedAnswer();
    vi.setSystemTime(T0 + MIN);
    const first = as(ORCH, ack(answerId, 'ack-1'));
    expect(first.receiptOwed).toEqual([{ answerId, itemId: 'item-a' }]);
    vi.setSystemTime(T0 + 2 * MIN);
    const second = as(ORCH, ack(answerId, 'ack-2'));
    expect(second.receiptOwed).toBeUndefined();
    vi.setSystemTime(T0 + 3 * MIN);
    const third = as(ORCH, ack(answerId, 'ack-3', 'received; doing X; tracked on Y'));
    expect(third.receiptOwed).toBeUndefined();
    expect(receipt(answerId)).toMatchObject({
      state: 'received',
      receivedAt: T0 + MIN,
      receivedVia: 'ack',
      receivedBy: { tabId: 'tab-orch', tabName: 'Orchestrator', identity: 'launch' },
      acknowledgedAt: T0 + MIN,
      acknowledgedBy: { tabId: 'tab-orch', tabName: 'Orchestrator', identity: 'launch' },
      receipts: [{ text: 'received; doing X; tracked on Y', at: T0 + 3 * MIN, tabId: 'tab-orch' }],
    });
  });

  it('takes a receipt on the first ack, and owes nothing then', () => {
    const answerId = seedAnswer();
    const result = as(ORCH, ack(answerId, 'ack-1', 'received; applying it'));
    expect(result.receiptOwed).toBeUndefined();
    expect(receipt(answerId)?.receipts).toEqual([{ text: 'received; applying it', at: T0, tabId: 'tab-orch' }]);
  });

  it('a replay of the same event id adds nothing; the same id with other content is refused', () => {
    const answerId = seedAnswer();
    as(ORCH, ack(answerId, 'ack-1', 'received; applying it'));
    vi.setSystemTime(T0 + MIN);
    const replay = as(ORCH, ack(answerId, 'ack-1', 'received; applying it'));
    expect(replay.replayed).toBe(true);
    expect(receipt(answerId)?.receipts).toHaveLength(1);
    expect(refusal(() => as(ORCH, ack(answerId, 'ack-1', 'something else'))).code).toBe('conflict');
  });

  it('names the admin token as such, never as a tab not recorded (review R1 r1, finding 5)', () => {
    const answerId = seedAnswer();
    as({ tabId: null, identity: 'admin' }, ack(answerId, 'ack-1', 'received'));
    const admin = { tabId: null, tabName: null, identity: 'admin' };
    expect(receipt(answerId)).toMatchObject({ receivedBy: admin, acknowledgedBy: admin, receipts: [{ text: 'received', tabId: null }] });
  });

  it('credits only the acknowledging ack: a receipt after an ack from before this epic names no tab (finding 5)', () => {
    const answerId = seedAnswer();
    // An ack from before the marks table: the delivery is acknowledged and no ack mark exists.
    const raw = new Database(file);
    raw.prepare("UPDATE deliveries SET state='acknowledged', acknowledged_at=?, updated_at=? WHERE answer_id=?").run(T0 + MIN, T0 + MIN, answerId);
    raw.close();
    vi.setSystemTime(T0 + 5 * MIN);
    as(ORCH, ack(answerId, 'ack-late', 'received; applying it'));
    expect(receipt(answerId)).toMatchObject({
      receivedAt: T0 + MIN,
      receivedVia: 'ack',
      receivedBy: null,
      acknowledgedBy: null,
      receipts: [{ text: 'received; applying it', at: T0 + 5 * MIN, tabId: 'tab-orch' }],
    });
  });
});

describe('the receipt grammar on the wire (design §2)', () => {
  const raw = (receipt: unknown) => [{ ...envelope('e', 2), type: 'answer.acknowledged', payload: { answerId: 'a', receipt } }];
  it('trims a receipt and refuses the placeholder, a second line, an empty one and one over 500', () => {
    expect(parseMissionEventBatch(raw('  received; doing X  ')).events[0]).toMatchObject({ payload: { receipt: 'received; doing X' } });
    expect(() => parseMissionEventBatch(raw('<what you will do>'))).toThrow('receipt is the placeholder "<what you will do>"; replace it with what you will do');
    expect(() => parseMissionEventBatch(raw('one\ntwo'))).toThrow('receipt holds a control character or a line break');
    expect(() => parseMissionEventBatch(raw(' '))).toThrow('receipt is empty after trim; it must hold 1..500 characters');
    expect(() => parseMissionEventBatch(raw('x'.repeat(501)))).toThrow('receipt is 501 characters after trim; it must hold 1..500');
  });
});

describe('pins (design §2)', () => {
  it('needs the ack first, and the refusal names the ack command', () => {
    const answerId = seedAnswer();
    const error = refusal(() => as(ORCH, pin(answerId, 'pin-1', T0 + DAY)));
    expect(error.status).toBe(409);
    expect(error.code).toBe('not-acknowledged');
    expect(error.message).toContain(`purplemux mission ack -w ws-a --run run-a --answer ${answerId} --generation 1 --revision 2`);
    expect(error.message).toContain('--receipt "<what you will do>"');
  });

  it('holds now < until <= now + 14 d, and names both times', () => {
    const answerId = seedAnswer();
    as(ORCH, ack(answerId, 'ack-1', 'received'));
    expect(refusal(() => as(ORCH, pin(answerId, 'pin-past', T0))).message).toBe('until is 2026-12-03T22:00:00.000Z, not after now (2026-12-03T22:00:00.000Z)');
    expect(refusal(() => as(ORCH, pin(answerId, 'pin-far', T0 + 14 * DAY + 1))).message).toContain('past the 14-day limit');
    expect(as(ORCH, pin(answerId, 'pin-14', T0 + 14 * DAY)).events).toHaveLength(1);
  });

  it('a new pin replaces the old; an unpin ends it; an unpin with no live pin is refused', () => {
    const answerId = seedAnswer();
    as(ORCH, ack(answerId, 'ack-1', 'received'));
    as(ORCH, pin(answerId, 'pin-1', T0 + DAY, 'tool-one'));
    vi.setSystemTime(T0 + MIN);
    as(ORCH, pin(answerId, 'pin-2', T0 + 2 * DAY, 'tool-two', 'second'));
    expect(receipt(answerId)).toMatchObject({ state: 'pinned', pin: { tool: 'tool-two', until: T0 + 2 * DAY, reason: 'second', unpinnedAt: null } });
    vi.setSystemTime(T0 + 2 * MIN);
    as(ORCH, unpin(answerId, 'unpin-1'));
    expect(receipt(answerId)).toMatchObject({ state: 'received', pin: { tool: 'tool-two', unpinnedAt: T0 + 2 * MIN } });
    const error = refusal(() => as(ORCH, unpin(answerId, 'unpin-2')));
    expect(error.code).toBe('not-pinned');
    expect(error.message).toContain('its last pin ended 2026-12-03T22:02:00.000Z');
  });

  it('refuses a pin on a closed item, and checks tool and reason on the wire', () => {
    const answerId = seedAnswer();
    as(ORCH, ack(answerId, 'ack-1', 'received'));
    as(ORCH, { ...envelope('resolve', 2), type: 'attention.resolved', payload: { itemId: 'item-a', resolution: 'Done' } });
    expect(refusal(() => as(ORCH, { ...pin(answerId, 'pin-1', T0 + DAY), expectedRevision: 3 })).message).toContain('answer is not current');
    const wire = (payload: Record<string, unknown>) => [{ ...envelope('p', 2), type: 'answer.pinned', payload: { answerId: 'a', until: T0 + DAY, ...payload } }];
    expect(() => parseMissionEventBatch(wire({ tool: 'bad/tool' }))).toThrow('tool is "bad/tool"; it must be 1..40 of A-Z a-z 0-9 . _ space -');
    expect(() => parseMissionEventBatch(wire({ tool: 'ok', reason: 'r'.repeat(201) }))).toThrow('reason is 201 characters after trim; it must hold 1..200');
  });
});

describe('the close: resolvedAt for resolve, cancel and follow-up', () => {
  it('stamps each close in its own transaction', () => {
    const resolved = seedAnswer('item-a');
    as(ORCH, ack(resolved, 'ack-a', 'received'));
    vi.setSystemTime(T0 + 10 * MIN);
    as(ORCH, { ...envelope('resolve-a', 2), type: 'attention.resolved', payload: { itemId: 'item-a', resolution: 'Applied' } });
    expect(receipt(resolved)).toMatchObject({ state: 'done', closedAs: 'resolved', resolvedAt: T0 + 10 * MIN });
    expect(marksOf(resolved).filter((mark) => mark.kind === 'closed'))
      .toEqual([{ event_id: `closed:${resolved}`, kind: 'closed', closed_as: 'resolved', tab_id: null, at: T0 + 10 * MIN }]);

    const cancelled = seedAnswer('item-b');
    vi.setSystemTime(T0 + 20 * MIN);
    as(ORCH, { ...envelope('cancel-b', 2), type: 'attention.cancelled', payload: { itemId: 'item-b', reason: 'Superseded' } });
    expect(receipt(cancelled)).toMatchObject({ state: 'closed', closedAs: 'cancelled', resolvedAt: T0 + 20 * MIN });
    expect(marksOf(cancelled))
      .toEqual([{ event_id: `closed:${cancelled}`, kind: 'closed', closed_as: 'cancelled', tab_id: null, at: T0 + 20 * MIN }]);

    const followed = seedAnswer('item-c');
    vi.setSystemTime(T0 + 30 * MIN);
    const follower: TMissionProducerEvent = {
      ...envelope('open-d', 0), type: 'attention.opened', payload: { itemId: 'item-d', ...question, humanReview, followsUp: 'item-c' },
    };
    store.applyEvents([follower], new Map([[follower.eventId, reviewAuthority]]));
    expect(receipt(followed)).toMatchObject({ state: 'done', closedAs: 'followed-up', resolvedAt: T0 + 30 * MIN, acknowledgedAt: T0 + 30 * MIN });
    expect(marksOf(followed).filter((mark) => mark.kind === 'closed'))
      .toEqual([{ event_id: `closed:${followed}`, kind: 'closed', closed_as: 'followed-up', tab_id: null, at: T0 + 30 * MIN }]);
  });

  it('an agent event id never takes a server mark key: `closed:` and `read:` ids still close and stamp (finding 8)', () => {
    const answerId = seedAnswer();
    // The agent names its ack with the very keys the server writes for the close and the receiver read.
    as(ORCH, ack(answerId, `closed:${answerId}`, 'received'));
    vi.setSystemTime(T0 + MIN);
    as(ORCH, ack(answerId, `read:${answerId}:tab-orch`, 'second line'));
    vi.setSystemTime(T0 + 2 * MIN);
    as(ORCH, { ...envelope('resolve-a', 2), type: 'attention.resolved', payload: { itemId: 'item-a', resolution: 'Applied' } });
    expect(marksOf(answerId).map((mark) => [mark.event_id, mark.kind])).toEqual([
      [`event:closed:${answerId}`, 'ack'],
      [`event:read:${answerId}:tab-orch`, 'ack'],
      [`closed:${answerId}`, 'closed'],
    ]);
    expect(receipt(answerId)).toMatchObject({ state: 'done', closedAs: 'resolved', resolvedAt: T0 + 2 * MIN });
  });

  it('a receiver read still stamps after an agent used its key as an event id (finding 8)', () => {
    const a = seedAnswer('item-a');
    const b = seedAnswer('item-b');
    as(ORCH, ack(b, `read:${a}:tab-orch`, 'received'));
    store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', tabName: 'Orchestrator', identity: 'launch', receiverRunIds: new Set(['run-a']) } });
    expect(marksOf(a).map((mark) => [mark.event_id, mark.kind])).toEqual([[`read:${a}:tab-orch`, 'read']]);
    expect(receipt(a)).toMatchObject({ state: 'received', receivedVia: 'read' });
  });
});

describe('the receiver read (design §2): the receiver stamps received once; nothing else stamps', () => {
  const receiverRuns = new Set(['run-a']);

  it('stamps the receiver\'s first read, and no later read', () => {
    const answerId = seedAnswer();
    vi.setSystemTime(T0 + MIN);
    const first = store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', tabName: 'Orchestrator', identity: 'launch', receiverRunIds: receiverRuns } });
    expect(first.stamped).toEqual([answerId]);
    expect(first.answers[0]).toMatchObject({ id: answerId, itemRevision: 2, bindingGeneration: 1, receipt: { state: 'received', receivedVia: 'read', receivedAt: T0 + MIN } });
    vi.setSystemTime(T0 + 5 * MIN);
    const second = store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', identity: 'launch', receiverRunIds: receiverRuns } });
    expect(second.stamped).toEqual([]);
    expect(receipt(answerId)).toMatchObject({ receivedAt: T0 + MIN, receivedBy: { tabId: 'tab-orch', tabName: 'Orchestrator' }, acknowledgedAt: null });
    expect(itemFields().row).toMatchObject({ revision: 2, updated_at: T0 });
  });

  it('a worker\'s read, a read with no reader, the snapshot and --all (the snapshot) stamp nothing', () => {
    const answerId = seedAnswer();
    vi.setSystemTime(T0 + MIN);
    expect(store.pendingAnswers('ws-a', { reader: { tabId: 'tab-worker', identity: 'launch', receiverRunIds: new Set() } }).stamped).toEqual([]);
    expect(store.pendingAnswers('ws-a').stamped).toEqual([]);
    store.snapshot();
    store.snapshot([], 'ws-a');
    store.itemDetail('item-a', true);
    vi.setSystemTime(T0 + 3 * MIN);
    expect(receipt(answerId)).toMatchObject({ state: 'late', receivedAt: null });
  });

  it('the receiver rule: the bound tab; the orchestrator only when the bound tab is not live; never a worker', () => {
    const rule = (readerTabId: string, bindingTabId: string | null, bindingLive: boolean) =>
      isAnswerReceiver({ readerTabId, bindingTabId, orchestratorTabId: 'tab-orch', bindingLive });
    expect(rule('tab-bound', 'tab-bound', true)).toBe(true);
    expect(rule('tab-orch', 'tab-bound', true)).toBe(false);
    expect(rule('tab-orch', 'tab-bound', false)).toBe(true);
    expect(rule('tab-orch', null, false)).toBe(true);
    expect(rule('tab-worker', 'tab-bound', false)).toBe(false);
  });

  it('a failed stamp never fails the read, and the next read takes it', () => {
    const answerId = seedAnswer();
    const raw = new Database(file);
    raw.exec("CREATE TRIGGER refuse_marks BEFORE INSERT ON mission_answer_marks BEGIN SELECT RAISE(ABORT, 'disk refused'); END");
    const failed = store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', identity: 'launch', receiverRunIds: receiverRuns } });
    expect(failed.answers.map((answer) => answer.id)).toEqual([answerId]);
    expect(failed.stamped).toEqual([]);
    expect(failed.stampError).toContain('disk refused');
    raw.exec('DROP TRIGGER refuse_marks');
    raw.close();
    vi.setSystemTime(T0 + MIN);
    expect(store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', identity: 'launch', receiverRunIds: receiverRuns } }).stamped).toEqual([answerId]);
  });

  it('an acknowledged answer leaves the pending view', () => {
    const answerId = seedAnswer();
    as(ORCH, ack(answerId, 'ack-1', 'received'));
    expect(store.pendingAnswers('ws-a').answers).toEqual([]);
  });
});

describe('the served state over time and the totals', () => {
  it('waiting, then late; received, then overdue; pinned is counted apart from unresolved', () => {
    const a = seedAnswer('item-a');
    const b = seedAnswer('item-b');
    const c = seedAnswer('item-c');
    expect(receipt(a)?.state).toBe('waiting');
    vi.setSystemTime(T0 + 2 * MIN);
    expect(receipt(a)?.state).toBe('late');
    as(ORCH, { ...ack(b, 'ack-b', 'received') });
    as(ORCH, { ...ack(c, 'ack-c', 'received') });
    as(ORCH, pin(c, 'pin-c', T0 + 3 * DAY));
    vi.setSystemTime(T0 + 2 * MIN + DAY);
    const slim = store.snapshot([], undefined, { closedLimit: 20 });
    expect(receipt(b)?.state).toBe('overdue');
    expect(receipt(c)?.state).toBe('pinned');
    // acknowledgedUnresolvedTotal keeps its ADR-0051 meaning (pinned included: b and c); the faces' pinned-excluded
    // count is receivedNotDoneTotal (b only). Review R1 r1, finding 3.
    expect(slim).toMatchObject({
      notReceivedTotal: 1, overdueTotal: 1, pinnedTotal: 1, acknowledgedUnresolvedTotal: 2, receivedNotDoneTotal: 1,
    });
    expect(store.snapshot()).toMatchObject({ receivedNotDoneTotal: 1, pinnedTotal: 1 });
    expect(store.snapshot()).not.toHaveProperty('acknowledgedUnresolvedTotal');
    expect(store.itemDetail('item-c', false)?.answers[0].receipt?.state).toBe('pinned');
  });

  it('counts a day of owner answers by receipt', () => {
    const a = seedAnswer('item-a');
    seedAnswer('item-b');
    vi.setSystemTime(T0 + MIN);
    as(ORCH, ack(a, 'ack-a', 'received'));
    vi.setSystemTime(T0 + 10 * MIN);
    expect(store.receiptCounts({ workspaceId: null, dayStart: T0 - HOUR, dayEnd: T0 + HOUR, now: T0 + 10 * MIN })).toEqual([{
      workspaceId: 'ws-a', ownerAnswers: 2, receivedOnTime: 1, receivedLate: 0, notReceived: 1, overdue: 0, pinned: 0, done: 0,
    }]);
    expect(store.receiptCounts({ workspaceId: 'ws-b', dayStart: T0 - HOUR, dayEnd: T0 + HOUR, now: T0 })).toEqual([]);
  });
});

describe('mission.receipt.mode on the events path (off | warn | block; G1 in block still passes)', () => {
  const setMode = (key: string, mode: string) => putValue(admin, key, { value: mode }, configAuthority);
  const post = (event: TMissionProducerEvent, caller: IMissionCallerTab | null = ORCH) =>
    applyMissionEventBatch('ws-a', [event], null, { ownerGate: { sender: { workspaceId: 'ws-a', tabId: caller?.tabId ?? null, identity: caller?.identity ?? null } }, caller });

  it('warn (unset): an ack with no receipt passes, is logged receipt-missing and told once', async () => {
    const answerId = seedAnswer();
    const first = await post(ack(answerId, 'ack-1'));
    expect(first.receiptWarning).toEqual([expect.objectContaining({ answerId, itemId: 'item-a', rule: 'receipt-missing' })]);
    expect(first.receiptWarning?.[0].message).toContain('--receipt "<what you will do>"');
    expect(logged.warn.filter((entry) => entry.line.startsWith('receipt-missing'))).toHaveLength(1);
    const second = await post(ack(answerId, 'ack-2'));
    expect(second).not.toHaveProperty('receiptWarning');
    expect(second).not.toHaveProperty('receiptOwed');
    const later = await post(ack(answerId, 'ack-3', 'received; doing X'));
    expect(later).not.toHaveProperty('receiptWarning');
    expect(receipt(answerId)?.receipts.map((entry) => entry.text)).toEqual(['received; doing X']);
  });

  it('off: no warning and no log', async () => {
    await setMode(RECEIPT_MODE_KEY, 'off');
    const answerId = seedAnswer();
    const result = await post(ack(answerId, 'ack-1'));
    expect(result).not.toHaveProperty('receiptWarning');
    expect(logged.warn.filter((entry) => entry.line.startsWith('receipt-missing'))).toHaveLength(0);
  });

  it('block: an ack with no receipt is refused 400 receipt-required and writes nothing; one with a receipt passes', async () => {
    await setMode(RECEIPT_MODE_KEY, 'block');
    const answerId = seedAnswer();
    const error = await post(ack(answerId, 'ack-1')).then(() => null, (e: MissionControlError) => e);
    expect(error).toMatchObject({ status: 400, code: 'receipt-required' });
    expect(error?.message).toContain('measured: no receipt field; expected: one line of 1..500 characters');
    expect(receipt(answerId)).toMatchObject({ acknowledgedAt: null, receipts: [] });
    await post(ack(answerId, 'ack-2', 'received; doing X'));
    expect(receipt(answerId)).toMatchObject({ acknowledgedAt: T0, receipts: [{ text: 'received; doing X' }] });
  });

  it('a server producer (no caller) is not gated in block mode', async () => {
    await setMode(RECEIPT_MODE_KEY, 'block');
    const answerId = seedAnswer();
    await expect(applyMissionEventBatch('ws-a', [ack(answerId, 'ack-1')], null)).resolves.toMatchObject({ replayed: false });
  });

  it('the owner gate (G1) in block passes an ack, a receipt, a pin and an unpin from a seat that is not the owner chat', async () => {
    const answerId = seedAnswer();
    await setMode(OWNER_GATE_MODE_KEY, 'block');
    await expect(post(ack(answerId, 'ack-1', 'received'), WORKER)).resolves.toMatchObject({ replayed: false });
    await expect(post(pin(answerId, 'pin-1', T0 + DAY), WORKER)).resolves.toMatchObject({ replayed: false });
    await expect(post(unpin(answerId, 'unpin-1'), WORKER)).resolves.toMatchObject({ replayed: false });
    expect(receipt(answerId)?.acknowledgedBy).toMatchObject({ tabId: 'tab-worker' });
  });

  it('a config write that is not a mode is refused', async () => {
    await expect(setMode(RECEIPT_MODE_KEY, 'strict')).rejects.toThrow('mission.receipt.mode must be off, warn, block, got "strict"');
  });
});

describe('deleteCloses: what a workspace delete closes (mc-receipts R3, design §8.2)', () => {
  it('names the open questions and the answers not done, each answer with whether an agent received it', () => {
    const received = seedAnswer('item-a');
    as(ORCH, ack(received, 'ack-a', 'On it'));
    vi.setSystemTime(T0 + MIN);
    seedAnswer('item-b');
    const done = seedAnswer('item-d');
    as(ORCH, ack(done, 'ack-d'), { ...envelope('resolve-d', 2), type: 'attention.resolved', payload: { itemId: 'item-d', resolution: 'Shipped' } });
    const open: TMissionProducerEvent = { ...envelope('ev-open-item-c', 0), type: 'attention.opened', payload: { itemId: 'item-c', ...question, title: 'Pick a port', humanReview } };
    store.applyEvents([open], new Map([[open.eventId, reviewAuthority]]));

    expect(store.deleteCloses('ws-a')).toEqual({
      workspaceId: 'ws-a',
      questions: [{ itemId: 'item-c', title: 'Pick a port' }],
      answers: [
        { itemId: 'item-a', title: 'Choose a rollout', noReceipt: false },
        { itemId: 'item-b', title: 'Choose a rollout', noReceipt: true },
      ],
    });
    // Another workspace's items never appear; a workspace with none closes nothing.
    expect(store.deleteCloses('ws-other')).toEqual({ workspaceId: 'ws-other', questions: [], answers: [] });
  });

  it('a read by the receiver counts as received', () => {
    seedAnswer('item-a');
    store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', tabName: 'Orchestrator', identity: 'launch', receiverRunIds: new Set(['run-a']) } });
    expect(store.deleteCloses('ws-a').answers).toEqual([{ itemId: 'item-a', title: 'Choose a rollout', noReceipt: false }]);
  });
});
