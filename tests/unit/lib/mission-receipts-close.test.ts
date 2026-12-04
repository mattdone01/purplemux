import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

import type { ICaller } from '@/lib/caller';
import type { IEnqueueRequest } from '@/lib/inbox-store';
import { answerCloseDeleted, answerCloseDeletedList, type ICloseDeletedDeps } from '@/lib/mission-close-deleted-http';
import { applyCloseFiles, parseCloseFile, type ICloseFileDeps } from '@/lib/mission-close-files';
import { MissionControlStore, type IMissionCallerTab, type IMissionCloseFile } from '@/lib/mission-control-store';
import { closeAtDelete, deleteLineId, deleteRecordText, tellOwnerChatOfDelete, type IDeleteCloseDeps } from '@/lib/mission-deleted-workspaces';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IWorkspaceDeletion } from '@/lib/workspace-deletions';
import type { IMissionBinding, IMissionQuestion, TMissionProducerEvent } from '@/types/mission-control';
import type { IInboxItem } from '@/types/inbox';

// mc-receipts §8 (R2b): the close file at the first start, the close at a workspace delete, and
// `mission close-deleted`, on the real store. purplemux is public: every row here is invented. The real close file
// lives in the private engineering repository and is never read by a test.

const T0 = Date.UTC(2026, 11, 3, 22, 0, 0);
const MIN = 60_000;
const DAY = 86_400_000;
const PINNED_ITEM = 'prod-standing-yes-7d-1204';

const binding: IMissionBinding = { tabId: 'tab-orch', providerId: 'claude', sessionId: 'session-1', generation: 1, runtimeGeneration: 'launch-1' };
const identity = { tabId: binding.tabId, providerId: binding.providerId, sessionId: binding.sessionId, runtimeGeneration: binding.runtimeGeneration };
const reviewAuthority = { resolvedIdentity: identity, configuredOrchestratorTabId: binding.tabId };
const ORCH: IMissionCallerTab = { tabId: 'tab-orch', identity: 'launch', tabName: 'Orchestrator' };
const humanReview = { humanNeed: 'decision' as const, humanReason: 'Only the owner chooses.', handling: 'Checked the plan.', reviewerTabId: binding.tabId };
const question = (title: string): IMissionQuestion => ({
  kind: 'question', title, context: 'An invented question for a test.', storyIds: [],
  options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
});

let directory = '';
let file = '';
let store: MissionControlStore;
let started: Set<string>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-mc-close-'));
  file = path.join(directory, 'mission.sqlite');
  store = new MissionControlStore(file);
  started = new Set();
});

afterEach(() => {
  store.close();
  vi.useRealTimers();
  fs.rmSync(directory, { recursive: true, force: true });
});

const envelope = (workspaceId: string, eventId: string, expectedRevision: number, bindingGeneration = 1) => ({
  eventId, schemaVersion: 1 as const, workspaceId, runId: `run-${workspaceId}`, expectedRevision, producerAt: Date.now(), bindingGeneration,
});
const startRun = (workspaceId: string): void => {
  if (started.has(workspaceId)) return;
  const start: TMissionProducerEvent = { ...envelope(workspaceId, `ev-start-${workspaceId}`, 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: binding.tabId } };
  store.applyEvents([start], new Map([[start.eventId, identity]]));
  started.add(workspaceId);
};
const openItem = (itemId: string, workspaceId = 'ws-a', title = `Invented question ${itemId}`): void => {
  startRun(workspaceId);
  const open: TMissionProducerEvent = { ...envelope(workspaceId, `ev-open-${itemId}`, 0), type: 'attention.opened', payload: { itemId, ...question(title), humanReview } };
  store.applyEvents([open], new Map([[open.eventId, reviewAuthority]]));
};
const seedAnswer = (itemId: string, workspaceId = 'ws-a', title?: string): string => {
  openItem(itemId, workspaceId, title);
  return store.submitAnswer(itemId, { submissionId: `sub-${itemId}`, expectedRevision: 1, optionIds: ['yes'], text: '', actionCompleted: false }, 'user').answer.id;
};
const act = (...events: TMissionProducerEvent[]) => store.applyEvents(events, new Map(events.map((event) =>
  [event.eventId, { resolvedIdentity: null, configuredOrchestratorTabId: null, caller: ORCH }])));
const ack = (answerId: string, eventId: string, workspaceId = 'ws-a', receipt?: string): TMissionProducerEvent =>
  ({ ...envelope(workspaceId, eventId, 2), type: 'answer.acknowledged', payload: { answerId, ...(receipt === undefined ? {} : { receipt }) } });

/** The pinned owner item (brief invariant): answered, revision 3, one change row at revision 2, received and pinned. */
const seedPinned = (): string => {
  const answerId = seedAnswer(PINNED_ITEM, 'ws-a', 'Invented standing approval');
  act(ack(answerId, 'ev-pinned-ack', 'ws-a', 'received; held under a pin'));
  act({ ...envelope('ws-a', 'ev-pinned-pin', 2), type: 'answer.pinned', payload: { answerId, until: T0 + 7 * DAY, tool: 'invented-tool', reason: 'waits for the invented release' } });
  store.close();
  const raw = new Database(file);
  raw.prepare('UPDATE attention_items SET revision = 3 WHERE id = ?').run(PINNED_ITEM);
  raw.prepare('INSERT INTO mission_item_changes (item_id,workspace_id,revision,changes_json,at) VALUES (?,?,?,?,?)').run(PINNED_ITEM, 'ws-a', 2, '{"title":"invented"}', T0);
  raw.close();
  store = new MissionControlStore(file);
  return answerId;
};

const raw = <T>(sql: string, ...args: unknown[]): T[] => {
  const db = new Database(file, { readonly: true });
  const rows = db.prepare(sql).all(...args) as T[];
  db.close();
  return rows;
};
const pinnedFields = () => ({
  row: raw('SELECT revision, state, updated_at, resolution, answer_id, question_json FROM attention_items WHERE id = ?', PINNED_ITEM)[0],
  changes: raw('SELECT revision, changes_json, at FROM mission_item_changes WHERE item_id = ?', PINNED_ITEM),
  marks: raw('SELECT event_id, kind FROM mission_answer_marks WHERE item_id = ? ORDER BY event_id', PINNED_ITEM),
  version: (() => {
    const db = new Database(file, { readonly: true });
    const version = db.pragma('user_version', { simple: true });
    db.close();
    return version;
  })(),
});

const closeFile = (closes: IMissionCloseFile['closes'], id = 'invented-close-1'): IMissionCloseFile => ({
  schema: 1, id, closedBy: { role: 'owner-chat', workspaceId: 'ws-oc', tabId: 'tab-oc', name: 'Invented owner chat' },
  source: 'invented source for a test', closes,
});

describe('the close file (design §8.1)', () => {
  it('closes an answered item with its record: cancelled, revision + 1, one server event, the delivery held, a closed mark, no change row', () => {
    const answerId = seedAnswer('item-a');
    const out = store.applyCloseRow(closeFile([]), { row: 1, itemId: 'item-a', workspaceId: 'ws-a', answerId, record: 'Invented record: the tab closed' }, T0 + MIN);
    expect(out).toEqual({ row: 1, itemId: 'item-a', outcome: 'closed', detail: null });
    expect(store.attentionItem('item-a')).toMatchObject({
      state: 'cancelled', revision: 3, resolution: 'Closed with a record by the Owner desk (Fri 4 Dec 09:01 AEDT): Invented record: the tab closed',
    });
    const events = raw<{ id: string; type: string; payload_json: string }>("SELECT id, type, payload_json FROM events WHERE id LIKE 'system:close-file:%'");
    expect(events.map((event) => [event.id, event.type])).toEqual([['system:close-file:invented-close-1:item-a', 'attention.cancelled']]);
    expect(JSON.parse(events[0].payload_json)).toMatchObject({ actor: 'system:close-file', onBehalfOf: { role: 'owner-chat', tabId: 'tab-oc' }, source: 'invented source for a test' });
    expect(raw('SELECT state, last_error FROM deliveries WHERE answer_id = ?', answerId)).toEqual([{ state: 'held', last_error: 'closed-with-record:invented-close-1' }]);
    expect(raw("SELECT kind, closed_as, text, tab_id, identity, at FROM mission_answer_marks WHERE answer_id = ? AND kind = 'closed'", answerId))
      .toEqual([{ kind: 'closed', closed_as: 'record', text: 'Invented record: the tab closed', tab_id: 'tab-oc', identity: 'owner-chat', at: T0 + MIN }]);
    expect(raw('SELECT * FROM mission_item_changes WHERE item_id = ?', 'item-a')).toEqual([]);
    expect(store.snapshot().answers.find((answer) => answer.id === answerId)?.receipt).toMatchObject({
      state: 'closed', closedAs: 'record', closeRecord: 'Invented record: the tab closed', closedBy: 'the Owner desk',
    });
  });

  it('is idempotent on a second start, and skips with what it measured', () => {
    const a = seedAnswer('item-a');
    const b = seedAnswer('item-b');
    openItem('item-open');
    const row = { row: 1, itemId: 'item-a', workspaceId: 'ws-a', answerId: a, record: 'Invented record' };
    expect(store.applyCloseRow(closeFile([]), row, T0).outcome).toBe('closed');
    const after = raw('SELECT revision, updated_at FROM attention_items WHERE id = ?', 'item-a');
    store.close();
    store = new MissionControlStore(file);
    expect(store.applyCloseRow(closeFile([]), row, T0 + DAY)).toMatchObject({ outcome: 'already-closed', detail: 'event system:close-file:invented-close-1:item-a exists' });
    expect(raw('SELECT revision, updated_at FROM attention_items WHERE id = ?', 'item-a')).toEqual(after);
    expect(store.applyCloseRow(closeFile([], 'invented-close-2'), row, T0 + DAY)).toMatchObject({ outcome: 'already-closed', detail: 'item is cancelled' });
    expect(store.applyCloseRow(closeFile([]), { ...row, itemId: 'item-b', answerId: 'ans-other' }, T0))
      .toMatchObject({ outcome: 'skipped', detail: `current answer is ${b}; the row names ans-other` });
    expect(store.applyCloseRow(closeFile([]), { ...row, itemId: 'item-b', workspaceId: 'ws-z', answerId: b }, T0))
      .toMatchObject({ outcome: 'skipped', detail: 'item is in ws-a; the row names ws-z' });
    expect(store.applyCloseRow(closeFile([]), { ...row, itemId: 'item-open' }, T0)).toMatchObject({ outcome: 'skipped', detail: 'item is open; expected answered' });
    expect(store.applyCloseRow(closeFile([]), { ...row, itemId: 'item-none' }, T0)).toMatchObject({ outcome: 'skipped', detail: 'item item-none not found; expected an answered item in ws-a' });
  });

  it('a row that names the pinned item with another answer skips; the pinned item is unchanged and user_version stays 4', () => {
    seedPinned();
    const before = pinnedFields();
    expect(before).toMatchObject({ row: { revision: 3, state: 'answered' }, changes: [{ revision: 2 }], version: 4 });
    expect(store.applyCloseRow(closeFile([]), { row: 7, itemId: PINNED_ITEM, workspaceId: 'ws-a', answerId: 'ans-invented', record: 'r' }, T0).outcome).toBe('skipped');
    expect(pinnedFields()).toEqual(before);
  });

  it('parseCloseFile names every fault', () => {
    expect(() => parseCloseFile([])).toThrow('the file is not a JSON object');
    expect(() => parseCloseFile({ schema: 2, id: 'BAD ID', closedBy: {}, source: '', closes: [{ row: 'x' }] })).toThrow(
      /schema is 2, expected 1; id is "BAD ID".*; closedBy must be .*; source must be a non-empty string; closes\[0\] must be/,
    );
    expect(() => parseCloseFile({ ...closeFile([]), closes: [] })).toThrow('closes must be a non-empty array');
    const good = closeFile([{ row: 1, itemId: 'item-a', workspaceId: 'ws-a', answerId: 'ans-a', record: 'Invented' }]);
    expect(parseCloseFile(good)).toEqual(good);
  });

  it('applyCloseFiles applies each file in name order, refuses a bad file whole, and a missing directory is no files', async () => {
    seedPinned();
    const before = pinnedFields();
    const a = seedAnswer('item-a');
    const b = seedAnswer('item-b');
    const files: Record<string, string> = {
      'b.json': JSON.stringify(closeFile([{ row: 1, itemId: 'item-b', workspaceId: 'ws-a', answerId: b, record: 'Invented b' }], 'invented-b')),
      'a.json': JSON.stringify(closeFile([{ row: 1, itemId: 'item-a', workspaceId: 'ws-a', answerId: a, record: 'Invented a' }], 'invented-a')),
      'bad.json': '{"schema":1',
      'notes.txt': 'not a close file',
    };
    const deps: ICloseFileDeps = {
      dir: () => '/invented/mission-closes', store: () => store, now: () => T0 + MIN,
      readDir: async () => Object.keys(files), readFile: async (name) => files[path.basename(name)],
    };
    const results = await applyCloseFiles(deps);
    expect(results.map((result) => [path.basename(result.file), result.id, result.error === null, result.rows.map((row) => row.outcome)])).toEqual([
      ['a.json', 'invented-a', true, ['closed']],
      ['b.json', 'invented-b', true, ['closed']],
      ['bad.json', null, false, []],
    ]);
    expect((await applyCloseFiles(deps)).flatMap((result) => result.rows.map((row) => row.outcome))).toEqual(['already-closed', 'already-closed']);
    const missing = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    expect(await applyCloseFiles({ ...deps, readDir: async () => { throw missing; } })).toEqual([]);
    expect(pinnedFields()).toEqual(before);
  });
});

describe('the close at a workspace delete (design §8.2)', () => {
  const lines: Array<IEnqueueRequest<'mission'>> = [];
  const deps = (role: TRoleResolution = { role: 'owner-chat', status: 'held', holder: { workspaceId: 'ws-oc', workspaceName: 'Owner chat', tabId: 'tab-oc', tabName: 'Owner', live: true }, source: 'test' }): IDeleteCloseDeps => ({
    store: () => store,
    now: () => Date.now(),
    role: async () => role,
    enqueue: async (request) => {
      lines.push(request);
      return { item: { id: `inbox-${lines.length}` } as IInboxItem, created: true };
    },
  });
  beforeEach(() => {
    lines.length = 0;
  });

  it('closes open, answered items and runs, holds the delivery, and tells the owner-chat holder once of the loss', async () => {
    seedPinned();
    const before = pinnedFields();
    openItem('gone-open', 'ws-gone');
    const answerId = seedAnswer('gone-ans', 'ws-gone');
    const close = await closeAtDelete(deps(), { workspaceId: 'ws-gone', name: 'Invented Gone', deletedAt: T0, actor: 'the owner' });
    expect([...(close?.closedItemIds ?? [])].sort()).toEqual(['gone-ans', 'gone-open']);
    expect(close).toMatchObject({ openQuestions: 1, answersNoReceipt: 1, answers: 1, runs: 1, deliveries: 1, oldestAnswerId: answerId });
    expect(store.attentionItem('gone-ans')).toMatchObject({ state: 'cancelled', resolution: deleteRecordText('Invented Gone', T0, 'the owner') });
    expect(raw("SELECT state FROM runs WHERE workspace_id = 'ws-gone'")).toEqual([{ state: 'cancelled' }]);
    expect(raw("SELECT kind, closed_as FROM mission_answer_marks WHERE answer_id = ? AND kind = 'closed'", answerId)).toEqual([{ kind: 'closed', closed_as: 'workspace-deleted' }]);
    expect(lines).toEqual([expect.objectContaining({
      targetTabId: 'tab-oc', dedupeKey: 'mission:ws-deleted:ws-gone',
      fields: { event: 'workspace-deleted', recordId: answerId, workspaceId: 'ws-gone', openQuestions: 1, answersNoReceipt: 1 },
    })]);
    // A second close (the watchdog after a failed one) writes nothing and tells nobody again.
    const again = await closeAtDelete(deps(), { workspaceId: 'ws-gone', name: 'Invented Gone', deletedAt: T0, actor: 'the owner' });
    expect(again).toMatchObject({ closedItemIds: [], runs: 0 });
    expect(lines).toHaveLength(1);
    expect(pinnedFields()).toEqual(before);
  });

  it('sends no line when nothing was lost: received answers only', async () => {
    const answerId = seedAnswer('gone-ans', 'ws-gone');
    act(ack(answerId, 'ev-ack-gone', 'ws-gone', 'received; done'));
    const close = await closeAtDelete(deps(), { workspaceId: 'ws-gone', name: 'Invented Gone', deletedAt: T0, actor: 'the owner' });
    expect(close).toMatchObject({ closedItemIds: ['gone-ans'], answersNoReceipt: 0, openQuestions: 0 });
    expect(lines).toEqual([]);
  });

  it('an unheld owner-chat leaves the delete line skipped, and the close stands', async () => {
    openItem('gone-open', 'ws-gone');
    const close = await closeAtDelete(deps({ role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset', detail: 'no holder', source: 'test', workspaceId: null }),
      { workspaceId: 'ws-gone', name: 'Invented Gone', deletedAt: T0, actor: 'the owner' });
    expect(close?.closedItemIds).toEqual(['gone-open']);
    expect(lines).toEqual([]);
    expect(raw("SELECT outcome, reason FROM mission_receipt_steps WHERE key = 'w:ws-gone:deleted'")).toEqual([{ outcome: 'skipped:owner-chat-unheld', reason: 'owner-chat-unset' }]);
  });

  it('a store fault is logged and returns null: the delete is never failed by its close', async () => {
    const failing: IDeleteCloseDeps = { ...deps(), store: () => ({ ...store, closeDeletedWorkspace: () => { throw new Error('SQLITE_BUSY'); } }) as unknown as MissionControlStore };
    expect(await closeAtDelete(failing, { workspaceId: 'ws-gone', name: 'n', deletedAt: T0, actor: 'the owner' })).toBeNull();
  });

  it('the delete line id is the oldest answer, else a server-made wsdel id', async () => {
    openItem('gone-open', 'ws-gone');
    const close = store.closeDeletedWorkspace({ workspaceId: 'ws-gone', name: 'n', closedAs: 'workspace-deleted', record: 'r', closer: null, at: T0 });
    expect(close.oldestAnswerId).toBeNull();
    await tellOwnerChatOfDelete(deps(), close, T0);
    expect((lines[0].fields as { recordId: string }).recordId).toBe(deleteLineId('ws-gone', T0));
    expect(deleteLineId('ws-gone', T0)).toMatch(/^wsdel-[0-9a-f]{32}$/);
  });
});

describe('mission close-deleted (design §8.2)', () => {
  const ownerChat: TRoleResolution = { role: 'owner-chat', status: 'held', holder: { workspaceId: 'ws-oc', workspaceName: 'Owner chat', tabId: 'tab-oc', tabName: 'Owner', live: true }, source: 'test' };
  const caller = (over: Partial<ICaller>): ICaller => ({
    scope: { type: 'workspace', workspaceId: 'ws-oc', tabId: 'tab-oc' }, workspaceId: 'ws-oc', tabId: 'tab-oc', tabName: 'Owner', verified: true, identity: 'launch', admin: false, ...over,
  });
  const OWNER = caller({});
  const ADMIN = caller({ admin: true, workspaceId: null, tabId: null, scope: { type: 'admin' } as ICaller['scope'] });
  const SCRUM_MASTER = caller({ workspaceId: 'ws-sm', tabId: 'tab-sm' });
  let recorded: IWorkspaceDeletion[];
  const deps = (over: Partial<ICloseDeletedDeps> = {}): ICloseDeletedDeps => ({
    now: () => Date.now(),
    store: () => store,
    ownerChat: async () => ownerChat,
    listedWorkspaceIds: async () => ['ws-a', 'ws-oc'],
    deletions: async () => recorded,
    recordDeletion: async (deletion) => {
      recorded.push(deletion);
    },
    lastKnownName: (ws) => (ws === 'ws-gone' ? 'Invented Gone' : null),
    ...over,
  });
  beforeEach(() => {
    recorded = [];
  });

  it('refuses a listed workspace, an unreadable store and a Scrum Master caller, and writes nothing', async () => {
    seedAnswer('gone-ans', 'ws-gone');
    const listed = await answerCloseDeleted(deps(), OWNER, { workspaceId: 'ws-a', record: 'Invented' });
    expect(listed).toMatchObject({ status: 409, body: { code: 'workspace-listed' } });
    const unreadable = await answerCloseDeleted(deps({ listedWorkspaceIds: async () => { throw new Error('EACCES'); } }), OWNER, { workspaceId: 'ws-gone', record: 'Invented' });
    expect(unreadable).toMatchObject({ status: 503, body: { code: 'storage-unavailable' } });
    const sm = await answerCloseDeleted(deps(), SCRUM_MASTER, { workspaceId: 'ws-gone', record: 'Invented' });
    expect(sm).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect((sm.body as { error: string }).error).toContain('the caller is ws-sm/tab-sm, owner-chat is held by ws-oc/tab-oc');
    expect(store.attentionItem('gone-ans')?.state).toBe('answered');
    expect(recorded).toEqual([]);
  });

  it('refuses a record that is empty, too long or more than one line', async () => {
    for (const record of ['', '   ', 'x'.repeat(501), 'line one\nline two']) {
      expect((await answerCloseDeleted(deps(), OWNER, { workspaceId: 'ws-gone', record })).status).toBe(400);
    }
    expect((await answerCloseDeleted(deps(), OWNER, { workspaceId: 'not-a-ws', record: 'x' })).status).toBe(400);
  });

  it('--list writes nothing and shows each item as orphaned', async () => {
    const answerId = seedAnswer('gone-ans', 'ws-gone');
    const before = raw('SELECT * FROM mission_answer_marks');
    const list = await answerCloseDeletedList(deps(), OWNER, { workspaceId: 'ws-gone' });
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ workspaceId: 'ws-gone', name: 'Invented Gone', deleteRecord: null });
    expect((list.body as { items: Array<{ itemId: string; answerId: string; receipt: { state: string } }> }).items)
      .toEqual([expect.objectContaining({ itemId: 'gone-ans', answerId, receipt: expect.objectContaining({ state: 'orphaned' }) })]);
    expect(raw('SELECT * FROM mission_answer_marks')).toEqual(before);
    expect(recorded).toEqual([]);
  });

  it('--record writes the missing G3 record, closes with the record, and is idempotent; the pinned item is unchanged', async () => {
    seedPinned();
    const before = pinnedFields();
    const answerId = seedAnswer('gone-ans', 'ws-gone');
    vi.setSystemTime(T0 + MIN);
    const first = await answerCloseDeleted(deps(), OWNER, { workspaceId: 'ws-gone', record: 'Invented: the seat is gone' });
    expect(first).toMatchObject({ status: 200, body: { recordWritten: true, deleteRecord: { id: 'ws-gone', name: 'Invented Gone', deletedAt: T0 + MIN, recordedBy: 'close-deleted' } } });
    expect(store.attentionItem('gone-ans')).toMatchObject({ state: 'cancelled', resolution: 'Closed with a record by the Owner desk (Fri 4 Dec 09:01 AEDT): Invented: the seat is gone' });
    expect(store.snapshot().answers.find((answer) => answer.id === answerId)?.receipt).toMatchObject({ state: 'closed', closedAs: 'record', closedBy: 'the Owner desk' });
    const second = await answerCloseDeleted(deps(), OWNER, { workspaceId: 'ws-gone', record: 'Invented: the seat is gone' });
    expect(second).toMatchObject({ status: 200, body: { recordWritten: false, close: { closedItemIds: [] } } });
    expect(recorded).toHaveLength(1);
    expect(pinnedFields()).toEqual(before);
  });

  it('the admin token may close, named items only; another item stays open', async () => {
    seedAnswer('gone-1', 'ws-gone');
    seedAnswer('gone-2', 'ws-gone');
    const done = await answerCloseDeleted(deps(), ADMIN, { workspaceId: 'ws-gone', record: 'Invented', itemIds: ['gone-1', 'gone-none'] });
    expect(done.body).toMatchObject({ close: { closedItemIds: ['gone-1'], runs: 0, skipped: [{ itemId: 'gone-none', reason: 'not found' }] } });
    expect(store.snapshot().answers.find((answer) => answer.itemId === 'gone-1')?.receipt).toMatchObject({ closedBy: 'the admin token' });
    expect(store.attentionItem('gone-2')?.state).toBe('answered');
  });
});
