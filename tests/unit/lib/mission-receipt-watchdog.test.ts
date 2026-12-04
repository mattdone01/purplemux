import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

import type { TAlertDraft } from '@/lib/alert-policy';
import {
  deliverInState, dropForTabInState, enqueueInState, holdInState, refuseInState, retryInState, sweepInState, withdrawInState, INBOX_MAX_AGE_MS, INBOX_MAX_REFUSALS, type IEnqueueRequest,
} from '@/lib/inbox-store';
import { MissionControlStore, type IMissionCallerTab } from '@/lib/mission-control-store';
import { closeAtDelete } from '@/lib/mission-deleted-workspaces';
import {
  ALARM_AFTER_MS, MissionReceiptWatchdog, REPEAT_EVERY_MS, RETYPE_AFTER_MS, isReceiptNotice, phoneFallbackText, planSteps,
  repeatWindow, type IReceiptWatchdogDeps,
} from '@/lib/mission-receipt-watchdog';
import { receiptLabel, type IMissionReceiverView } from '@/lib/mission-receipts';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IWorkspaceDeletion } from '@/lib/workspace-deletions';
import type { IMissionBinding, IMissionQuestion, TMissionProducerEvent } from '@/types/mission-control';
import type { IInboxItem, IInboxState } from '@/types/inbox';

// mc-receipts R2b (design §3, §4, §8; the additions' phone fallback): the receipt watchdog on the real store, with
// the receivers, the roles, the inbox and the push stood in. Every row is invented: no real item, answer or title.

const T0 = Date.UTC(2026, 11, 3, 22, 0, 0);
const MIN = 60_000;
const HOUR = 3_600_000;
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
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-mc-watchdog-'));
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

/** One run per workspace, an open owner item and the owner's answer now: the item is answered at revision 2. */
const seedAnswer = (itemId: string, workspaceId = 'ws-a', title = `Invented question ${itemId}`): string => {
  if (!started.has(workspaceId)) {
    const start: TMissionProducerEvent = { ...envelope(workspaceId, `ev-start-${workspaceId}`, 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: binding.tabId } };
    store.applyEvents([start], new Map([[start.eventId, identity]]));
    started.add(workspaceId);
  }
  const open: TMissionProducerEvent = { ...envelope(workspaceId, `ev-open-${itemId}`, 0), type: 'attention.opened', payload: { itemId, ...question(title), humanReview } };
  store.applyEvents([open], new Map([[open.eventId, reviewAuthority]]));
  return store.submitAnswer(itemId, { submissionId: `sub-${itemId}`, expectedRevision: 1, optionIds: ['yes'], text: 'pay 4,200.00 to the invented payee', actionCompleted: false }, 'user').answer.id;
};

/** An open owner question with no answer (revision 1); `candidate` sets its state straight in the file. */
const seedOpen = (itemId: string, workspaceId: string, candidate = false): void => {
  if (!started.has(workspaceId)) {
    const start: TMissionProducerEvent = { ...envelope(workspaceId, `ev-start-${workspaceId}`, 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: binding.tabId } };
    store.applyEvents([start], new Map([[start.eventId, identity]]));
    started.add(workspaceId);
  }
  const open: TMissionProducerEvent = { ...envelope(workspaceId, `ev-open-${itemId}`, 0), type: 'attention.opened', payload: { itemId, ...question(`Invented open ${itemId}`), humanReview } };
  store.applyEvents([open], new Map([[open.eventId, reviewAuthority]]));
  if (!candidate) return;
  store.close();
  const raw = new Database(file);
  raw.prepare(`UPDATE attention_items SET state = 'candidate' WHERE id = ?`).run(itemId);
  raw.close();
  store = new MissionControlStore(file);
};

const act = (workspaceId: string, ...events: TMissionProducerEvent[]) => store.applyEvents(events, new Map(events.map((event) =>
  [event.eventId, { resolvedIdentity: null, configuredOrchestratorTabId: null, caller: ORCH }])));
const ack = (answerId: string, eventId: string, workspaceId = 'ws-a', receipt?: string, revision = 2): TMissionProducerEvent =>
  ({ ...envelope(workspaceId, eventId, revision), type: 'answer.acknowledged', payload: { answerId, ...(receipt === undefined ? {} : { receipt }) } });

/**
 * The pinned owner item (brief invariant): answered, revision 3, one change row at revision 2, received and pinned.
 * Revision 3 and the change row are written straight to the file: no path of this test may touch them.
 */
const seedPinned = (): string => {
  const answerId = seedAnswer(PINNED_ITEM, 'ws-a', 'Invented standing approval');
  act('ws-a', ack(answerId, 'ev-pinned-ack', 'ws-a', 'received; held under a pin'));
  act('ws-a', { ...envelope('ws-a', 'ev-pinned-pin', 2), type: 'answer.pinned', payload: { answerId, until: T0 + 7 * DAY, tool: 'invented-tool', reason: 'waits for the invented release' } });
  store.close();
  const raw = new Database(file);
  raw.prepare('UPDATE attention_items SET revision = 3 WHERE id = ?').run(PINNED_ITEM);
  raw.prepare('INSERT INTO mission_item_changes (item_id,workspace_id,revision,changes_json,at) VALUES (?,?,?,?,?)').run(PINNED_ITEM, 'ws-a', 2, '{"title":"invented"}', T0);
  raw.close();
  store = new MissionControlStore(file);
  return answerId;
};

/** The pinned item's row, revision, updated_at and change rows, read from the file. */
const pinnedFields = () => {
  const raw = new Database(file, { readonly: true });
  const row = raw.prepare('SELECT revision, state, updated_at, resolution, answer_id, question_json FROM attention_items WHERE id = ?').get(PINNED_ITEM);
  const changes = raw.prepare('SELECT revision, changes_json, at FROM mission_item_changes WHERE item_id = ?').all(PINNED_ITEM);
  const version = raw.pragma('user_version', { simple: true });
  raw.close();
  return { row, changes, version };
};

interface IHarness {
  watchdog: MissionReceiptWatchdog;
  lines: Array<IEnqueueRequest<'mission'>>;
  pushes: TAlertDraft[];
  view: { listed: Set<string> | null; live: Set<string>; orchestrators: Map<string, string> };
  switches: { enabled: boolean; phoneFallback: boolean };
  roles: Map<string, TRoleResolution>;
  deletions: IWorkspaceDeletion[];
  /** The inbox as the real state functions keep it: each line the watchdog queues is an item here. */
  inbox: IInboxState;
  /** Set to make the inbox read fail. */
  inboxUnreadable: boolean;
  deps: IReceiptWatchdogDeps;
}

const held = (role: 'owner-chat' | 'scrum-master', workspaceId: string, tabId: string): TRoleResolution =>
  ({ role, status: 'held', holder: { workspaceId, workspaceName: workspaceId, tabId, tabName: tabId, live: true }, source: 'test' });
const unheld = (role: 'owner-chat' | 'scrum-master'): TRoleResolution =>
  ({ role, status: 'unheld', reason: 'owner-chat-unset', detail: 'nobody holds it in this test', source: 'test', workspaceId: null });

const harness = (over: Partial<IReceiptWatchdogDeps> = {}): IHarness => {
  const h = {
    watchdog: null as unknown as MissionReceiptWatchdog,
    deps: null as unknown as IReceiptWatchdogDeps,
    lines: [] as Array<IEnqueueRequest<'mission'>>,
    pushes: [] as TAlertDraft[],
    view: { listed: new Set(['ws-a', 'ws-b']) as Set<string> | null, live: new Set(['ws-a/tab-orch', 'ws-b/tab-orch']), orchestrators: new Map<string, string>() },
    switches: { enabled: true, phoneFallback: true },
    roles: new Map<string, TRoleResolution>([['scrum-master', held('scrum-master', 'ws-sm', 'tab-sm')], ['owner-chat', held('owner-chat', 'ws-oc', 'tab-oc')]]),
    deletions: [] as IWorkspaceDeletion[],
    inbox: { items: [] } as IInboxState,
    inboxUnreadable: false,
  } satisfies IHarness;
  let n = 0;
  const deps: IReceiptWatchdogDeps = {
    now: () => Date.now(),
    store: () => store,
    switches: async () => ({ ...h.switches }),
    receivers: async (): Promise<IMissionReceiverView> => ({
      listed: h.view.listed,
      orchestratorOf: (ws) => h.view.orchestrators.get(ws) ?? null,
      isLive: (ws, tab) => h.view.live.has(`${ws}/${tab}`),
    }),
    role: async (role) => h.roles.get(role) as TRoleResolution,
    enqueue: async (request) => {
      h.lines.push(request);
      const result = enqueueInState(h.inbox, request, Date.now(), () => `inbox-${n + 1}`);
      if (result.created) n += 1;
      h.inbox = result.state;
      return { item: result.item, created: result.created };
    },
    inboxItems: async () => {
      if (h.inboxUnreadable) throw new Error('invented read failure');
      return h.inbox.items;
    },
    push: async (draft) => {
      h.pushes.push(draft);
    },
    workspaceName: async (ws) => `Name of ${ws}`,
    deletions: async () => h.deletions,
    setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearInterval: () => {},
    ...over,
  };
  // One object: a test that sets h.deletions or h.view.live changes what the deps read.
  h.deps = deps;
  h.watchdog = new MissionReceiptWatchdog(deps);
  return h;
};

/** Run one pass at `at`. */
const passAt = async (h: IHarness, at: number): Promise<void> => {
  vi.setSystemTime(at);
  await h.watchdog.tick();
};

/** The first pass of a watchdog on an empty step table is the first start: run it with nothing due. */
const boot = async (h: IHarness, at = T0): Promise<void> => passAt(h, at);

const events = (h: IHarness) => h.lines.map((line) => (line.fields as { event: string }).event);
const steps = () => {
  const raw = new Database(file, { readonly: true });
  const rows = raw.prepare('SELECT key, step, outcome, target_tab_id FROM mission_receipt_steps ORDER BY key').all() as Array<{ key: string; step: string; outcome: string; target_tab_id: string | null }>;
  raw.close();
  return rows;
};

describe('the 5-minute row and the phone fallback (R2b additions)', () => {
  it('types line 2 at 2 min, and at 5 min sends both pushes and line 3', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a', 'ws-a', 'Invented rollout');
    await passAt(h, T0 + RETYPE_AFTER_MS - 1);
    expect(h.lines).toEqual([]);
    await passAt(h, T0 + RETYPE_AFTER_MS);
    expect(h.lines).toEqual([expect.objectContaining({
      targetWorkspaceId: 'ws-a', targetTabId: 'tab-orch', dedupeKey: 'mission:reminder:tab-orch',
      fields: { event: 'reminder', answerId, workspaceId: 'ws-a', count: 1, oldestAt: T0 },
    })]);
    expect(h.pushes).toEqual([]);
    await passAt(h, T0 + ALARM_AFTER_MS);
    expect(h.pushes.map((push) => [push.kind, push.title, push.body, push.itemId])).toEqual([
      ['mission-unreceived', 'Mission Control: answer not picked up', 'Your answer on "Invented rollout" (09:00 AEDT) has not been picked up after 5 min.', 'item-a'],
      ['attention-opened', 'Mission Control: answer needed', 'your answer on Invented rollout has not been picked up', 'item-a'],
    ]);
    expect(h.lines[1]).toMatchObject({
      targetWorkspaceId: 'ws-sm', targetTabId: 'tab-sm', dedupeKey: `mission:unreceived:${answerId}`,
      fields: { event: 'unreceived', answerId, workspaceId: 'ws-a', answeredAt: T0, minutes: 5, reason: 'receiver-busy' },
    });
    await passAt(h, T0 + ALARM_AFTER_MS + MIN);
    expect([h.lines.length, h.pushes.length]).toEqual([2, 2]);
  });

  it('repeats line 2 and both pushes every 30 min, and line 3 only once', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + ALARM_AFTER_MS);
    await passAt(h, T0 + ALARM_AFTER_MS + 29 * MIN);
    expect([h.lines.length, h.pushes.length]).toEqual([2, 2]);
    await passAt(h, T0 + ALARM_AFTER_MS + 30 * MIN);
    expect(events(h)).toEqual(['reminder', 'unreceived', 'reminder']);
    expect(h.pushes.map((push) => push.kind)).toEqual(['mission-unreceived', 'attention-opened', 'mission-unreceived', 'attention-opened']);
    await passAt(h, T0 + ALARM_AFTER_MS + 60 * MIN);
    expect(events(h)).toEqual(['reminder', 'unreceived', 'reminder', 'reminder']);
    expect(h.pushes).toHaveLength(6);
  });

  it('with phone-fallback off sends only mission-unreceived', async () => {
    const h = harness();
    h.switches.phoneFallback = false;
    await boot(h);
    seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + ALARM_AFTER_MS);
    expect(h.pushes.map((push) => push.kind)).toEqual(['mission-unreceived']);
  });

  it('a receipt before 5 min sends neither push, and no line 3', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    vi.setSystemTime(T0 + 3 * MIN);
    act('ws-a', ack(answerId, 'ev-ack-1', 'ws-a', 'received; doing it'));
    await passAt(h, T0 + ALARM_AFTER_MS);
    await passAt(h, T0 + 2 * HOUR);
    expect(h.pushes).toEqual([]);
    expect(events(h)).toEqual(['reminder']);
  });

  it('the fallback text carries the title only: no amount and no answer text', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('item-a', 'ws-a', 'Invented payout approval');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + ALARM_AFTER_MS);
    const fallback = h.pushes.find((push) => push.kind === 'attention-opened') as TAlertDraft;
    expect(fallback.body).toBe('your answer on Invented payout approval has not been picked up');
    expect(fallback.body).toBe(phoneFallbackText('Invented payout approval'));
    expect(JSON.stringify(fallback)).not.toMatch(/4,200|invented payee|pay /);
    expect(fallback).not.toHaveProperty('question');
  });
});

describe('§4: no lost answer', () => {
  it('compaction: one reminder at once; a later report of the same compaction adds none; an ack stops every later step', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    vi.setSystemTime(T0 + 30_000);
    h.watchdog.report({ kind: 'compact', workspaceId: 'ws-a', tabId: 'tab-orch', at: T0 + 30_000 });
    await h.watchdog.tick();
    expect(h.lines).toEqual([expect.objectContaining({ targetTabId: 'tab-orch', fields: expect.objectContaining({ event: 'reminder', answerId }) })]);
    h.watchdog.report({ kind: 'compact', workspaceId: 'ws-a', tabId: 'tab-orch', at: T0 + 40_000 });
    await h.watchdog.tick();
    expect(h.lines).toHaveLength(1);
    vi.setSystemTime(T0 + MIN);
    act('ws-a', ack(answerId, 'ev-ack-1'));
    for (const at of [T0 + RETYPE_AFTER_MS, T0 + ALARM_AFTER_MS, T0 + HOUR]) await passAt(h, at);
    expect([h.lines.length, h.pushes.length]).toEqual([1, 0]);
  });

  it('a compaction of another tab reaches no answer', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('item-a');
    vi.setSystemTime(T0 + 30_000);
    h.watchdog.report({ kind: 'compact', workspaceId: 'ws-a', tabId: 'tab-worker', at: T0 + 30_000 });
    await h.watchdog.tick();
    expect(h.lines).toEqual([]);
  });

  it('orchestrator restart (same tab, new session): the reminder targets the tab', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('item-a');
    vi.setSystemTime(T0 + 20_000);
    h.watchdog.report({ kind: 'restart', workspaceId: 'ws-a', tabId: 'tab-orch', at: T0 + 20_000 });
    await h.watchdog.tick();
    expect(h.lines).toEqual([expect.objectContaining({ targetWorkspaceId: 'ws-a', targetTabId: 'tab-orch', dedupeKey: 'mission:reminder:tab-orch' })]);
  });

  it('rebind: the answer reaches the new orchestrator at once', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    h.view.live = new Set(['ws-a/tab-new']);
    h.view.orchestrators.set('ws-a', 'tab-new');
    vi.setSystemTime(T0 + 10_000);
    h.watchdog.report({ kind: 'rebind', workspaceId: 'ws-a', runId: 'run-ws-a', generation: 2, at: T0 + 10_000 });
    await h.watchdog.tick();
    expect(h.lines).toEqual([expect.objectContaining({ targetTabId: 'tab-new', fields: expect.objectContaining({ event: 'reminder', answerId }) })]);
    expect(steps().find((row) => row.key === `a:${answerId}:event:rebind:2`)).toMatchObject({ outcome: 'queued:inbox-1', target_tab_id: 'tab-new' });
  });

  it('a closed tab with no orchestrator types nothing, and alarms at 5 min naming no-live-receiver', async () => {
    const h = harness();
    h.view.live = new Set();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    expect(h.lines).toEqual([]);
    expect(steps().find((row) => row.key === `a:${answerId}:retype`)?.outcome).toBe('skipped:no-live-receiver');
    await passAt(h, T0 + ALARM_AFTER_MS);
    expect(h.pushes.map((push) => push.kind)).toEqual(['mission-unreceived', 'attention-opened']);
    expect(h.lines).toEqual([expect.objectContaining({ targetTabId: 'tab-sm', fields: expect.objectContaining({ event: 'unreceived', reason: 'no-live-receiver' }) })]);
  });

  it('server restart: a new watchdog types a due reminder once, repeats nothing done before, and a pending step becomes uncertain', async () => {
    const first = harness();
    await boot(first);
    const a = seedAnswer('item-a');
    await passAt(first, T0 + RETYPE_AFTER_MS);
    expect(first.lines).toHaveLength(1);
    // The process dies inside the alarm step of item-a: its row is pending.
    expect(store.beginReceiptStep({ key: `a:${a}:alarm`, answerId: a, workspaceId: 'ws-a', step: 'alarm', targetTabId: null, at: T0 + ALARM_AFTER_MS })).toBe(true);
    vi.setSystemTime(T0 + 3 * MIN);
    const b = seedAnswer('item-b');
    store.close();
    store = new MissionControlStore(file);
    const second = harness();
    await passAt(second, T0 + 15 * MIN);
    expect(steps().find((row) => row.key === `a:${a}:alarm`)?.outcome).toBe('uncertain');
    // item-a's alarm was uncertain, so not sent again; item-b's retype was due during the downtime: one reminder.
    expect(second.lines.map((line) => [(line.fields as { event: string }).event, (line.fields as { answerId?: string }).answerId])).toEqual([['reminder', a]]);
    expect(steps().find((row) => row.key === `a:${b}:retype`)?.outcome).toBe('queued:inbox-1');
    expect(second.pushes).toEqual([]);
    // Its alarm comes at the next pass, 3 min after the reminder at the earliest (design §3).
    await passAt(second, T0 + 15 * MIN + 3 * MIN);
    // item-b's alarm takes the window's push, which counts every answer not picked up: item-a's too (R2b r1 #4).
    expect(second.pushes.map((push) => [push.kind, push.body])).toEqual([
      ['mission-unreceived', '2 of your answers have not been picked up; oldest "Invented question item-a"'],
      ['attention-opened', 'your answer on Invented question item-a has not been picked up'],
    ]);
    await passAt(second, T0 + 19 * MIN);
    expect(second.pushes).toHaveLength(2);
    expect(steps().filter((row) => row.key === `a:${a}:retype`)).toHaveLength(1);
  });
});

describe('no storm (design §3)', () => {
  it('30 answers make one line per receiver and one push per pass', async () => {
    const h = harness();
    await boot(h);
    for (let i = 0; i < 30; i += 1) seedAnswer(`item-${String(i).padStart(2, '0')}`, 'ws-a', `Invented ${i}`);
    await passAt(h, T0 + RETYPE_AFTER_MS);
    expect(h.lines).toEqual([expect.objectContaining({ dedupeKey: 'mission:reminder:tab-orch', fields: expect.objectContaining({ count: 30, oldestAt: T0 }) })]);
    await passAt(h, T0 + ALARM_AFTER_MS);
    expect(h.pushes.map((push) => [push.kind, push.body])).toEqual([
      ['mission-unreceived', '30 of your answers have not been picked up; oldest "Invented 0"'],
      ['attention-opened', 'your answer on Invented 0 has not been picked up'],
    ]);
    expect(events(h)).toEqual(['reminder', 'unreceived']);
  });

  it('two receivers get one line each', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('item-a', 'ws-a');
    seedAnswer('item-b', 'ws-b');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    expect(h.lines.map((line) => [line.targetWorkspaceId, line.targetTabId])).toEqual([['ws-a', 'tab-orch'], ['ws-b', 'tab-orch']]);
  });
});

describe('no storm per receiver and per owner (R2b r1 #4)', () => {
  it('6 answers with 6 alarm times: each first alarm pushes; then one repeat line per receiver and one owner push per window', async () => {
    const h = harness();
    await boot(h);
    for (let i = 0; i < 6; i += 1) {
      vi.setSystemTime(T0 + i * 4 * MIN);
      seedAnswer(`item-${i}`, 'ws-a', `Invented ${i}`);
    }
    const linesAt: number[] = [];
    const pushesAt: number[] = [];
    for (let at = T0 + MIN; at <= T0 + 150 * MIN; at += MIN) {
      const [lines, pushes] = [h.lines.length, h.pushes.length];
      await passAt(h, at);
      for (const line of h.lines.slice(lines)) if (line.dedupeKey === 'mission:reminder:tab-orch') linesAt.push(at);
      for (const push of h.pushes.slice(pushes)) if (push.kind === 'mission-unreceived') pushesAt.push(at);
    }
    const perWindow = (times: number[]) => times.reduce((map, at) => map.set(repeatWindow(at), (map.get(repeatWindow(at)) ?? 0) + 1), new Map<number, number>());
    // The first window holds the 6 first alarms, one push each (R2b r2 #2); every later window holds one repeat push,
    // where without the window it was one per distinct alarm time.
    expect(pushesAt.filter((at) => at < T0 + 30 * MIN)).toEqual([5, 9, 13, 17, 21, 25].map((m) => T0 + m * MIN));
    expect([...perWindow(pushesAt).values()]).toEqual([6, 1, 1, 1, 1]);
    // After the first reminders (the last retype is at 22 min), the receiver gets one repeat line per window.
    const repeatLines = linesAt.filter((at) => at >= T0 + 30 * MIN);
    expect([...perWindow(repeatLines).values()]).toEqual([1, 1, 1, 1]);
    // The push names the count and the oldest.
    expect(h.pushes.filter((push) => push.kind === 'mission-unreceived').at(-1)?.body).toBe('6 of your answers have not been picked up; oldest "Invented 0"');
    // Every answer's repeat row is written: typed with the window's line, or counted toward it.
    const rows = steps();
    expect(rows.filter((row) => row.key.startsWith('t:tab-orch:repeat:'))).toHaveLength(4);
    expect(rows.filter((row) => /^a:.+:repeat:/.test(row.key) && row.outcome.startsWith('counted:t:tab-orch:repeat:')).length).toBeGreaterThan(0);
    // The repeat windows only: a first alarm takes no window row.
    expect(rows.filter((row) => row.key.startsWith('o:push:')).map((row) => row.key)).toEqual(
      [1, 2, 3, 4].map((w) => `o:push:${repeatWindow(T0) + w}`),
    );
  });

  it('a second answer\'s first alarm pushes at its own 5 min, acked or not; the repeats share one push pair per window (R2b r2 #2)', async () => {
    for (const ackFirst of [false, true]) {
      const h = harness();
      const pushesAt: number[] = [];
      await boot(h, T0);
      vi.setSystemTime(T0 + MIN);
      const a = seedAnswer(`item-a-${ackFirst}`, 'ws-a', 'Invented A');
      for (let at = T0 + MIN; at <= T0 + 95 * MIN; at += MIN) {
        vi.setSystemTime(at);
        if (at === T0 + 7 * MIN) seedAnswer(`item-b-${ackFirst}`, 'ws-a', 'Invented B');
        if (ackFirst && at === T0 + 10 * MIN) act('ws-a', ack(a, `ev-ack-a-${ackFirst}`));
        const before = h.pushes.length;
        await passAt(h, at);
        for (const push of h.pushes.slice(before)) if (push.kind === 'mission-unreceived') pushesAt.push(at);
      }
      const bodies = h.pushes.filter((push) => push.kind === 'mission-unreceived').map((push) => push.body);
      if (!ackFirst) {
        // A's alarm pushes at 6 min; B's own alarm pushes at 12 min, not held to the next window, and counts A too.
        expect(pushesAt.filter((at) => at < T0 + 30 * MIN)).toEqual([T0 + 6 * MIN, T0 + 12 * MIN]);
        expect(bodies[1]).toBe('2 of your answers have not been picked up; oldest "Invented A"');
        // Repeats: A's at 36 and 66 min, B's at 42 and 72 min; one push pair per window, at the first repeat.
        expect(pushesAt.filter((at) => at >= T0 + 30 * MIN)).toEqual([T0 + 36 * MIN, T0 + 66 * MIN]);
      } else {
        // A acknowledged at 10 min: B's own alarm still pushes at 12 min, naming B alone.
        expect(pushesAt.filter((at) => at < T0 + 30 * MIN)).toEqual([T0 + 6 * MIN, T0 + 12 * MIN]);
        expect(bodies[1]).toBe('Your answer on "Invented B" (09:07 AEDT) has not been picked up after 5 min.');
        expect(pushesAt.filter((at) => at >= T0 + 30 * MIN)).toEqual([T0 + 42 * MIN, T0 + 72 * MIN]);
      }
      expect(h.pushes.filter((push) => push.kind === 'attention-opened')).toHaveLength(h.pushes.length / 2);
      store.close();
      fs.rmSync(file);
      store = new MissionControlStore(file);
      started = new Set();
    }
  });

  it('a second receiver keeps its own repeat window row and gets its own repeat line', async () => {
    const h = harness();
    // ws-b's bound tab is gone; its answers go to its orchestrator, tab-b.
    h.view.live = new Set(['ws-a/tab-orch', 'ws-b/tab-b']);
    h.view.orchestrators.set('ws-b', 'tab-b');
    await boot(h);
    seedAnswer('item-a', 'ws-a');
    seedAnswer('item-b', 'ws-b');
    const repeatAt = T0 + ALARM_AFTER_MS + REPEAT_EVERY_MS;
    for (const at of [T0 + RETYPE_AFTER_MS, T0 + ALARM_AFTER_MS, repeatAt]) await passAt(h, at);
    expect(steps().filter((row) => row.key.startsWith('t:')).map((row) => row.key))
      .toEqual([`t:tab-b:repeat:${repeatWindow(repeatAt)}`, `t:tab-orch:repeat:${repeatWindow(repeatAt)}`]);
    expect(h.lines.filter((line) => line.dedupeKey.startsWith('mission:reminder:')).map((line) => line.targetTabId))
      .toEqual(['tab-orch', 'tab-b', 'tab-orch', 'tab-b']);
    // One owner push per window for both: the alarm window and the repeat window.
    expect(h.pushes.filter((push) => push.kind === 'mission-unreceived').map((push) => push.body)).toEqual([
      '2 of your answers have not been picked up; oldest "Invented question item-a"',
      '2 of your answers have not been picked up; oldest "Invented question item-a"',
    ]);
  });
});

describe('first start, off, and the later lines', () => {
  it('first start writes every due step as baseline, acts on none, and tells the Scrum Master the counts once', async () => {
    const h = harness();
    seedAnswer('item-a');
    await passAt(h, T0 + 10 * MIN);
    expect(h.pushes).toEqual([]);
    expect(h.lines).toEqual([expect.objectContaining({ targetTabId: 'tab-sm', fields: expect.objectContaining({ event: 'baseline', notReceived: 1, overdue: 0 }) })]);
    expect(steps().map((row) => [row.step, row.outcome])).toEqual(expect.arrayContaining([['retype', 'baseline'], ['baseline', 'queued:inbox-1']]));
    await passAt(h, T0 + 11 * MIN);
    expect([h.lines.length, h.pushes.length]).toEqual([1, 0]);
  });

  it('first start writes the alarm of an answer past 5 min as baseline: no push at the first pass, the repeat 30 min later (R2b r1 #5)', async () => {
    const h = harness();
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + 10 * MIN);
    expect(steps().find((row) => row.key === `a:${answerId}:alarm`)?.outcome).toBe('baseline');
    await passAt(h, T0 + 10 * MIN + 15_000);
    await passAt(h, T0 + 39 * MIN);
    expect(h.pushes).toEqual([]);
    await passAt(h, T0 + 40 * MIN);
    expect(h.pushes.map((push) => push.kind)).toEqual(['mission-unreceived', 'attention-opened']);
  });

  it('first start skips the alarm baseline of an answer under 5 min old: its alarm comes on its clock', async () => {
    const h = harness();
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + 4 * MIN);
    expect(steps().find((row) => row.key === `a:${answerId}:alarm`)).toBeUndefined();
    await passAt(h, T0 + 7 * MIN);
    expect(h.pushes.map((push) => push.kind)).toEqual(['mission-unreceived', 'attention-opened']);
  });

  it('first start keys on its own row: a delete line written while off does not skip the baseline (R2b r1 #6)', async () => {
    const h = harness();
    h.switches.enabled = false;
    const answerId = seedAnswer('item-a');
    await passAt(h, T0);
    expect(store.beginReceiptStep({ key: 'w:ws-gone:deleted', answerId: null, workspaceId: 'ws-gone', step: 'deleted', targetTabId: null, at: T0 })).toBe(true);
    store.finishReceiptStep('w:ws-gone:deleted', 'queued:inbox-earlier');
    h.switches.enabled = true;
    await passAt(h, T0 + 10 * MIN);
    expect(h.pushes).toEqual([]);
    expect(steps().find((row) => row.key === `a:${answerId}:retype`)?.outcome).toBe('baseline');
    expect(h.lines).toEqual([expect.objectContaining({ fields: expect.objectContaining({ event: 'baseline', notReceived: 1 }) })]);
    await passAt(h, T0 + 11 * MIN);
    expect(h.lines).toHaveLength(1);
  });

  it('first start with nothing due types nothing and still records the baseline', async () => {
    const h = harness();
    await boot(h);
    expect(h.lines).toEqual([]);
    expect(steps()).toEqual([expect.objectContaining({ key: 'f:baseline', outcome: 'skipped:nothing-due' })]);
  });

  it('mission.watchdog off types nothing, pushes nothing and writes no step; the face still reads red', async () => {
    const h = harness();
    h.switches.enabled = false;
    seedAnswer('item-a');
    for (const at of [T0, T0 + RETYPE_AFTER_MS, T0 + ALARM_AFTER_MS, T0 + HOUR]) await passAt(h, at);
    expect([h.lines.length, h.pushes.length, steps().length]).toEqual([0, 0, 0]);
    expect(store.snapshot().answers[0].receipt?.state).toBe('late');
  });

  it('line 5 goes to the tab that read and sent no receipt; line 4 once a day per tab', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    vi.setSystemTime(T0 + MIN);
    expect(store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', identity: 'launch', tabName: 'Orchestrator', receiverRunIds: new Set(['run-ws-a']) }, now: T0 + MIN }).stamped)
      .toEqual([answerId]);
    expect(store.snapshot().answers[0].receipt?.receivedVia).toBe('read');
    await passAt(h, T0 + MIN + 5 * MIN - 1);
    expect(events(h)).toEqual([]);
    await passAt(h, T0 + MIN + 5 * MIN);
    expect(h.lines).toEqual([expect.objectContaining({
      targetTabId: 'tab-orch', dedupeKey: 'mission:receipt-due:tab-orch', fields: { event: 'receipt-due', answerId, readAt: T0 + MIN },
    })]);
    await passAt(h, T0 + MIN + DAY);
    await passAt(h, T0 + MIN + DAY + HOUR);
    expect(h.lines.filter((line) => (line.fields as { event: string }).event === 'nudge')).toEqual([
      expect.objectContaining({ targetTabId: 'tab-orch', dedupeKey: 'mission:nudge:tab-orch', fields: expect.objectContaining({ answerId, count: 1 }) }),
    ]);
  });
});

describe('§8: deleted workspaces', () => {
  it('an orphaned workspace gets one line to the owner-chat holder, once', async () => {
    const h = harness();
    await boot(h);
    const first = seedAnswer('gone-1', 'ws-gone');
    seedAnswer('gone-2', 'ws-gone');
    act('ws-gone', ack(first, 'ev-gone-ack', 'ws-gone'));
    await passAt(h, T0 + MIN);
    expect(h.lines).toEqual([expect.objectContaining({
      targetWorkspaceId: 'ws-oc', targetTabId: 'tab-oc', dedupeKey: 'mission:orphaned:ws-gone',
      fields: { event: 'orphaned', answerId: first, workspaceId: 'ws-gone', count: 2, noReceipt: 1 },
    })]);
    await passAt(h, T0 + HOUR);
    expect(h.lines).toHaveLength(1);
    expect(h.pushes).toEqual([]);
    // The watchdog never closes the backlog itself.
    expect([store.attentionItem('gone-1')?.state, store.attentionItem('gone-2')?.state]).toEqual(['answered', 'answered']);
    expect(store.watchAnswers(T0 + HOUR, { listed: new Set(['ws-a']), orchestratorOf: () => null, isLive: () => false })
      .filter((answer) => answer.workspaceId === 'ws-gone').map((answer) => answer.receipt.state)).toEqual(['orphaned', 'orphaned']);
  });

  it('an unheld owner-chat makes the step wait; it types once the role is held', async () => {
    const h = harness();
    h.roles.set('owner-chat', unheld('owner-chat'));
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    await passAt(h, T0 + MIN);
    expect(h.lines).toEqual([]);
    expect(steps().find((row) => row.key === 'w:ws-gone:orphaned')?.outcome).toBe('skipped:owner-chat-unheld');
    h.roles.set('owner-chat', held('owner-chat', 'ws-oc', 'tab-oc'));
    await passAt(h, T0 + 2 * MIN);
    await passAt(h, T0 + 3 * MIN);
    expect(h.lines.map((line) => line.dedupeKey)).toEqual(['mission:orphaned:ws-gone']);
  });

  it('two deleted workspaces get one line each', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    seedAnswer('dead-1', 'ws-dead');
    await passAt(h, T0 + MIN);
    expect(h.lines.map((line) => line.dedupeKey).sort()).toEqual(['mission:orphaned:ws-dead', 'mission:orphaned:ws-gone']);
  });

  it('an unreadable workspace store (listed null) reads no workspace as gone', async () => {
    const h = harness();
    h.view.listed = null;
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    await passAt(h, T0 + MIN);
    expect(h.lines.filter((line) => line.dedupeKey.startsWith('mission:orphaned:'))).toEqual([]);
  });

  it('finishes a close the delete failed, from a confirmed delete record, and tells the owner-chat holder of the loss', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('gone-1', 'ws-gone');
    h.deletions = [{ id: 'ws-gone', name: 'Invented Workspace', deletedAt: T0 + 30_000, recordedBy: 'delete', closeMissionWork: true }];
    await passAt(h, T0 + MIN);
    const item = store.attentionItem('gone-1');
    expect(item).toMatchObject({ state: 'cancelled', resolution: 'Workspace Invented Workspace deleted Fri 4 Dec 09:00 AEDT by the owner' });
    expect(store.snapshot().answers.find((answer) => answer.id === answerId)?.receipt).toMatchObject({ state: 'closed', closedAs: 'workspace-deleted' });
    expect(h.lines).toEqual([expect.objectContaining({
      targetTabId: 'tab-oc', dedupeKey: 'mission:ws-deleted:ws-gone',
      fields: { event: 'workspace-deleted', recordId: answerId, workspaceId: 'ws-gone', openQuestions: 0, answersNoReceipt: 1 },
    })]);
    await passAt(h, T0 + 2 * MIN);
    expect(h.lines).toHaveLength(1);
  });

  it.each([
    ['an implicit delete (recordedBy delete, no confirmation)', { recordedBy: 'delete' as const }],
    ['a record from before R2b (no recordedBy)', {}],
  ])('%s closes nothing: the items stay answered and orphaned, told once (R2b r2 #1)', async (_label, fields) => {
    const h = harness();
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    h.deletions = [{ id: 'ws-gone', name: 'Invented Workspace', deletedAt: T0, ...fields }];
    await passAt(h, T0 + MIN);
    await passAt(h, T0 + 2 * MIN);
    expect(store.attentionItem('gone-1')?.state).toBe('answered');
    expect(h.lines.map((line) => line.dedupeKey)).toEqual(['mission:orphaned:ws-gone']);
  });

  it('a record that close-deleted wrote closes nothing more: the items it left are told once, as orphans', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    h.deletions = [{ id: 'ws-gone', name: 'Invented Workspace', deletedAt: T0, recordedBy: 'close-deleted' }];
    await passAt(h, T0 + MIN);
    expect(store.attentionItem('gone-1')?.state).toBe('answered');
    expect(h.lines.map((line) => line.dedupeKey)).toEqual(['mission:orphaned:ws-gone']);
  });
});

describe('§8.2: the delete line waits for an owner-chat holder (R2b r1 #1)', () => {
  const deleteDeps = (h: IHarness) => ({ store: () => store, now: () => Date.now(), role: h.deps.role, enqueue: h.deps.enqueue });

  it('a delete with owner-chat unheld waits; the watchdog types the line once the role is held, with what the delete closed', async () => {
    const h = harness();
    h.roles.set('owner-chat', unheld('owner-chat'));
    await boot(h);
    const answerId = seedAnswer('gone-1', 'ws-gone');
    seedOpen('gone-q', 'ws-gone');
    seedOpen('gone-c', 'ws-gone', true);
    vi.setSystemTime(T0 + MIN);
    const close = await closeAtDelete(deleteDeps(h), { workspaceId: 'ws-gone', name: 'Invented Gone', deletedAt: T0 + MIN, actor: 'the owner' });
    // The candidate is closed and counted as an open question, as R3's dialog counts it (#7, #8).
    expect(close).toMatchObject({ openQuestions: 2, answersNoReceipt: 1 });
    expect([...(close?.closedItemIds ?? [])].sort()).toEqual(['gone-1', 'gone-c', 'gone-q']);
    expect(store.attentionItem('gone-c')?.state).toBe('cancelled');
    expect(steps().find((row) => row.key === 'w:ws-gone:deleted')?.outcome).toBe('skipped:owner-chat-unheld');
    h.view.listed = new Set(['ws-a']);
    await passAt(h, T0 + 2 * MIN);
    expect(h.lines).toEqual([]);
    h.roles.set('owner-chat', held('owner-chat', 'ws-oc', 'tab-oc'));
    await passAt(h, T0 + 3 * MIN);
    expect(h.lines).toEqual([expect.objectContaining({
      targetWorkspaceId: 'ws-oc', targetTabId: 'tab-oc', dedupeKey: 'mission:ws-deleted:ws-gone',
      fields: { event: 'workspace-deleted', recordId: answerId, workspaceId: 'ws-gone', openQuestions: 2, answersNoReceipt: 1 },
    })]);
    expect(steps().find((row) => row.key === 'w:ws-gone:deleted')?.outcome).toBe('queued:inbox-1');
    await passAt(h, T0 + 4 * MIN);
    expect(h.lines).toHaveLength(1);
  });

  it('a delete line that went out is never typed again, and one that closed nothing lost writes no step', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    await closeAtDelete(deleteDeps(h), { workspaceId: 'ws-gone', name: 'Invented Gone', deletedAt: T0, actor: 'the owner' });
    expect(h.lines.map((line) => line.dedupeKey)).toEqual(['mission:ws-deleted:ws-gone']);
    h.view.listed = new Set(['ws-a']);
    await passAt(h, T0 + MIN);
    expect(h.lines).toHaveLength(1);
    const answerId = seedAnswer('done-1', 'ws-done');
    act('ws-done', ack(answerId, 'ev-done-ack', 'ws-done'));
    await closeAtDelete(deleteDeps(h), { workspaceId: 'ws-done', name: 'Invented Done', deletedAt: T0, actor: 'the owner' });
    expect(steps().find((row) => row.key === 'w:ws-done:deleted')).toBeUndefined();
  });
});

describe('the paste-time check reads the target tab (R2b r1 #7)', () => {
  const notice = (dedupeKey: string, targetTabId: string, targetWorkspaceId = 'ws-a') => ({ dedupeKey, targetTabId, targetWorkspaceId } as IInboxItem);

  it('a reminder passes for the receiver tab and is refused for another tab of the workspace, and once received', async () => {
    const h = harness();
    const answerId = seedAnswer('item-a');
    expect(await h.watchdog.preflight(notice('mission:reminder:tab-orch', 'tab-orch'))).toEqual({ ok: true });
    expect(await h.watchdog.preflight(notice('mission:reminder:tab-other', 'tab-other'))).toEqual({ ok: false, reason: 'mission-answers-received' });
    act('ws-a', ack(answerId, 'ev-ack'));
    expect(await h.watchdog.preflight(notice('mission:reminder:tab-orch', 'tab-orch'))).toEqual({ ok: false, reason: 'mission-answers-received' });
  });

  it('with the bound tab gone the reminder follows the orchestrator it went to', async () => {
    const h = harness();
    seedAnswer('item-a');
    h.view.live = new Set(['ws-a/tab-new']);
    h.view.orchestrators.set('ws-a', 'tab-new');
    expect(await h.watchdog.preflight(notice('mission:reminder:tab-new', 'tab-new'))).toEqual({ ok: true });
    expect(await h.watchdog.preflight(notice('mission:reminder:tab-orch', 'tab-orch'))).toEqual({ ok: false, reason: 'mission-answers-received' });
  });

  it('a receipt-due line passes for the tab that read, is refused for another, and once acknowledged', async () => {
    const h = harness();
    const answerId = seedAnswer('item-a');
    store.pendingAnswers('ws-a', { reader: { tabId: 'tab-orch', identity: 'launch', tabName: 'Orchestrator', receiverRunIds: new Set(['run-ws-a']) }, now: T0 });
    expect(await h.watchdog.preflight(notice('mission:receipt-due:tab-orch', 'tab-orch'))).toEqual({ ok: true });
    expect(await h.watchdog.preflight(notice('mission:receipt-due:tab-other', 'tab-other'))).toEqual({ ok: false, reason: 'mission-receipt-sent' });
    act('ws-a', ack(answerId, 'ev-ack'));
    expect(await h.watchdog.preflight(notice('mission:receipt-due:tab-orch', 'tab-orch'))).toEqual({ ok: false, reason: 'mission-receipt-sent' });
  });

  it('a nudge passes for the receiver tab of an answer over 24 h, is refused for another tab and under 24 h', async () => {
    const h = harness();
    const answerId = seedAnswer('item-a');
    act('ws-a', ack(answerId, 'ev-ack'));
    vi.setSystemTime(T0 + DAY - 1);
    expect(await h.watchdog.preflight(notice('mission:nudge:tab-orch', 'tab-orch'))).toEqual({ ok: false, reason: 'mission-answers-done' });
    vi.setSystemTime(T0 + DAY);
    expect(await h.watchdog.preflight(notice('mission:nudge:tab-orch', 'tab-orch'))).toEqual({ ok: true });
    expect(await h.watchdog.preflight(notice('mission:nudge:tab-other', 'tab-other'))).toEqual({ ok: false, reason: 'mission-answers-done' });
  });

  // The two owner-chat lines (orphaned, ws-deleted) read their count again instead (R2c): mission-owner-chat-recount.test.ts.
  it('the lines to the Scrum Master report a fact and pass', async () => {
    const h = harness();
    for (const key of ['mission:unreceived:a', 'mission:baseline:b']) {
      expect(await h.watchdog.preflight(notice(key, 'tab-sm', 'ws-sm'))).toEqual({ ok: true });
    }
  });
});

describe('the pinned owner item (brief invariant)', () => {
  it('keeps its row, revision, updated_at and change rows through the first start, the watchdog and a deleted workspace close', async () => {
    seedPinned();
    const before = pinnedFields();
    expect(before).toMatchObject({ row: { revision: 3, state: 'answered' }, changes: [{ revision: 2 }], version: 4 });
    const h = harness();
    seedAnswer('gone-1', 'ws-gone');
    h.deletions = [{ id: 'ws-gone', name: 'Invented Workspace', deletedAt: T0, recordedBy: 'delete' }];
    for (const at of [T0 + MIN, T0 + 10 * MIN, T0 + DAY + MIN, T0 + 3 * DAY, T0 + 8 * DAY]) await passAt(h, at);
    h.watchdog.report({ kind: 'rebind', workspaceId: 'ws-a', runId: 'run-ws-a', generation: 9, at: Date.now() });
    await h.watchdog.tick();
    expect(pinnedFields()).toEqual(before);
  });
});

describe('the pinned owner item in an implicitly deleted workspace (R2b r2 #1)', () => {
  it('keeps its row, revision, updated_at and change rows after passes that read its workspace gone with a plain delete record', async () => {
    seedPinned();
    const before = pinnedFields();
    const h = harness();
    await boot(h);
    h.view.listed = new Set(['ws-b']);
    h.deletions = [{ id: 'ws-a', name: 'Invented A', deletedAt: T0, recordedBy: 'delete' }];
    for (const at of [T0 + MIN, T0 + HOUR, T0 + DAY + MIN]) await passAt(h, at);
    expect(pinnedFields()).toEqual(before);
    expect(h.lines.filter((line) => line.dedupeKey.startsWith('mission:ws-deleted:'))).toEqual([]);
  });
});

describe('R2d: a line that ended unsent settles its step', () => {
  const stepRow = (key: string) => {
    const raw = new Database(file, { readonly: true });
    const row = raw.prepare('SELECT outcome, reason FROM mission_receipt_steps WHERE key = ?').get(key) as { outcome: string; reason: string | null } | undefined;
    raw.close();
    return row;
  };
  /** The tab refuses the line until the inbox holds it after its 30th refusal. */
  const refuseUntilHeld = (h: IHarness, id: string, at: number): void => {
    for (let i = 0; i < INBOX_MAX_REFUSALS; i += 1) h.inbox = refuseInState(h.inbox, id, 'agent-busy', at + i);
  };
  const itemOf = (h: IHarness, id: string) => h.inbox.items.find((item) => item.id === id);

  it('a reminder line refused 30 times: its step reads held:refusals-30, names the line, and stays held', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a', 'ws-a', 'Invented rollout');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    const key = `a:${answerId}:retype`;
    expect(stepRow(key)?.outcome).toBe('queued:inbox-1');
    refuseUntilHeld(h, 'inbox-1', T0 + RETYPE_AFTER_MS);
    expect(itemOf(h, 'inbox-1')).toMatchObject({ state: 'held', heldReason: `agent-busy (${INBOX_MAX_REFUSALS} refusals)` });
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    expect(stepRow(key)).toEqual({ outcome: 'held:refusals-30', reason: 'inbox inbox-1: agent-busy (30 refusals)' });
    // The served receipt carries the settled step, and it no longer claims the reminder was typed.
    const served = store.watchAnswers(T0 + RETYPE_AFTER_MS + MIN, await h.deps.receivers()).find((answer) => answer.answerId === answerId);
    expect(served?.receipt.steps.find((step) => step.step === 'retype')?.outcome).toBe('held:refusals-30');
    // Settled once: later passes leave it as it is and type no second retype line.
    await passAt(h, T0 + RETYPE_AFTER_MS + 2 * MIN);
    expect(stepRow(key)?.outcome).toBe('held:refusals-30');
    expect(h.lines.filter((line) => line.dedupeKey === 'mission:reminder:tab-orch')).toHaveLength(1);
  });

  it('an owner-chat line still queued at 24 h: the sweep holds it, its step reads held:undelivered-24h, and no second line goes', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    await passAt(h, T0 + MIN);
    const key = 'w:ws-gone:orphaned';
    expect(stepRow(key)?.outcome).toBe('queued:inbox-1');
    await passAt(h, T0 + MIN + INBOX_MAX_AGE_MS - 1);
    h.inbox = sweepInState(h.inbox, T0 + MIN + INBOX_MAX_AGE_MS - 1);
    expect(itemOf(h, 'inbox-1')?.state).toBe('queued');
    expect(stepRow(key)?.outcome).toBe('queued:inbox-1');
    h.inbox = sweepInState(h.inbox, T0 + MIN + INBOX_MAX_AGE_MS);
    expect(itemOf(h, 'inbox-1')).toMatchObject({ state: 'held', heldReason: 'never ready (undelivered after 24 h)' });
    await passAt(h, T0 + MIN + INBOX_MAX_AGE_MS + MIN);
    expect(stepRow(key)).toEqual({ outcome: 'held:undelivered-24h', reason: 'inbox inbox-1: never ready (undelivered after 24 h)' });
    await passAt(h, T0 + 2 * DAY);
    expect(stepRow(key)?.outcome).toBe('held:undelivered-24h');
    expect(h.lines.filter((line) => line.dedupeKey === 'mission:orphaned:ws-gone')).toHaveLength(1);
  });

  it('a person retries the held line: its step reads queued:<id> again, and stays so once the line is typed', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    refuseUntilHeld(h, 'inbox-1', T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    const key = `a:${answerId}:retype`;
    expect(stepRow(key)?.outcome).toBe('held:refusals-30');
    h.inbox = retryInState(h.inbox, 'inbox-1', T0 + RETYPE_AFTER_MS + 2 * MIN).state;
    await passAt(h, T0 + RETYPE_AFTER_MS + 3 * MIN);
    expect(stepRow(key)).toEqual({ outcome: 'queued:inbox-1', reason: null });
    h.inbox = deliverInState(h.inbox, 'inbox-1', T0 + RETYPE_AFTER_MS + 4 * MIN);
    await passAt(h, T0 + RETYPE_AFTER_MS + 5 * MIN);
    expect(stepRow(key)?.outcome).toBe('queued:inbox-1');
  });

  it('an unreadable inbox changes no step; the next readable pass settles it', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    refuseUntilHeld(h, 'inbox-1', T0 + RETYPE_AFTER_MS);
    h.inboxUnreadable = true;
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    const key = `a:${answerId}:retype`;
    expect(stepRow(key)?.outcome).toBe('queued:inbox-1');
    h.inboxUnreadable = false;
    await passAt(h, T0 + RETYPE_AFTER_MS + 2 * MIN);
    expect(stepRow(key)?.outcome).toBe('held:refusals-30');
  });

  it('a line the inbox dropped when its tab closed: its step reads dropped:target-tab-closed', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    h.inbox = dropForTabInState(h.inbox, 'ws-a', 'tab-orch', 'target-tab-closed', T0 + RETYPE_AFTER_MS + 1).state;
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    expect(stepRow(`a:${answerId}:retype`)).toEqual({ outcome: 'dropped:target-tab-closed', reason: 'inbox inbox-1: target-tab-closed' });
  });

  it('a line its paste-time check refused: its step reads rejected:<cause>, from the real check', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    // The answer is picked up before the reminder is typed: the check refuses it, and the inbox drops it as the
    // dispatcher does (`preflight:<reason>`).
    act('ws-a', ack(answerId, 'ev-ack-before-paste'));
    const verdict = await h.watchdog.preflight(itemOf(h, 'inbox-1') as IInboxItem);
    expect(verdict).toEqual({ ok: false, reason: 'mission-answers-received' });
    h.inbox = withdrawInState(h.inbox, 'inbox-1', `preflight:${verdict.ok ? '' : verdict.reason}`, T0 + RETYPE_AFTER_MS + 1);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    expect(stepRow(`a:${answerId}:retype`)).toEqual({ outcome: 'rejected:answers-received', reason: 'inbox inbox-1: preflight:mission-answers-received' });
  });

  it('R2c\'s dropped:count-zero, written at the paste, is never rewritten by the settle', async () => {
    const h = harness();
    await boot(h);
    seedAnswer('gone-1', 'ws-gone');
    await passAt(h, T0 + MIN);
    const key = 'w:ws-gone:orphaned';
    // As the recount does at the paste, then the dispatcher's drop.
    store.replaceReceiptStepOutcome(key, ['queued:inbox-1'], 'dropped:count-zero', 'recount-at-paste');
    h.inbox = withdrawInState(h.inbox, 'inbox-1', 'preflight:mission-count-zero', T0 + MIN + 1);
    await passAt(h, T0 + 2 * MIN);
    expect(stepRow(key)).toEqual({ outcome: 'dropped:count-zero', reason: 'recount-at-paste' });
  });

  it('a delivered line and a line still queued leave their steps queued', async () => {
    const h = harness();
    await boot(h);
    const first = seedAnswer('item-a');
    const second = seedAnswer('item-b', 'ws-b');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    h.inbox = deliverInState(h.inbox, 'inbox-1', T0 + RETYPE_AFTER_MS + 1);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    expect([stepRow(`a:${first}:retype`)?.outcome, stepRow(`a:${second}:retype`)?.outcome]).toEqual(['queued:inbox-1', 'queued:inbox-2']);
  });

  it('a line held transport-uncertain may have been typed: its step reads uncertain, and no face says it was not sent (r1, ruling 2)', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    // The paste reached the pane and its outcome is not known.
    h.inbox = holdInState(h.inbox, 'inbox-1', 'transport-uncertain:invented paste error', T0 + RETYPE_AFTER_MS + 1);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    const key = `a:${answerId}:retype`;
    expect(stepRow(key)).toEqual({ outcome: 'uncertain', reason: 'inbox inbox-1: transport-uncertain:invented paste error' });
    const now = T0 + RETYPE_AFTER_MS + 2 * MIN;
    await passAt(h, now);
    expect(stepRow(key)?.outcome).toBe('uncertain');
    const served = store.watchAnswers(now, await h.deps.receivers()).find((answer) => answer.answerId === answerId);
    const label = receiptLabel(served!.receipt, { workspaceName: null, resolution: null }, now).label;
    expect(label).not.toMatch(/not sent/);
    expect(label).toMatch(/^Not received after \d+ min$/);
    expect(h.lines.filter((line) => line.dedupeKey === 'mission:reminder:tab-orch')).toHaveLength(1);
  });

  it('a held line a person retries, refused at its paste before the next pass: its step reads the new cause (r1, ruling 3)', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    refuseUntilHeld(h, 'inbox-1', T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    const key = `a:${answerId}:retype`;
    expect(stepRow(key)?.outcome).toBe('held:refusals-30');
    // Retry, then the paste-time check refuses it 5 s later, inside one 15 s tick.
    const retriedAt = T0 + RETYPE_AFTER_MS + 2 * MIN;
    h.inbox = retryInState(h.inbox, 'inbox-1', retriedAt).state;
    act('ws-a', ack(answerId, 'ev-ack-after-retry'));
    h.inbox = withdrawInState(h.inbox, 'inbox-1', 'preflight:mission-answers-received', retriedAt + 5_000);
    await passAt(h, retriedAt + 15_000);
    expect(stepRow(key)).toEqual({ outcome: 'rejected:answers-received', reason: 'inbox inbox-1: preflight:mission-answers-received' });
  });

  it('a held line a person retries, held again with another reason before the next pass: its step names the new reason', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    refuseUntilHeld(h, 'inbox-1', T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    const key = `a:${answerId}:retype`;
    const retriedAt = T0 + RETYPE_AFTER_MS + 2 * MIN;
    h.inbox = retryInState(h.inbox, 'inbox-1', retriedAt).state;
    for (let i = 0; i < INBOX_MAX_REFUSALS; i += 1) h.inbox = refuseInState(h.inbox, 'inbox-1', 'composer-busy', retriedAt + i);
    await passAt(h, retriedAt + 15_000);
    expect(stepRow(key)).toEqual({ outcome: 'held:refusals-30', reason: 'inbox inbox-1: composer-busy (30 refusals)' });
  });

  it('a held line a person retries, typed before the next pass: one pass reads queued:<id> (r1, ruling 4)', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    refuseUntilHeld(h, 'inbox-1', T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    const key = `a:${answerId}:retype`;
    expect(stepRow(key)?.outcome).toBe('held:refusals-30');
    const retriedAt = T0 + RETYPE_AFTER_MS + 2 * MIN;
    h.inbox = retryInState(h.inbox, 'inbox-1', retriedAt).state;
    h.inbox = deliverInState(h.inbox, 'inbox-1', retriedAt + 1_000);
    expect(itemOf(h, 'inbox-1')?.state).toBe('delivered');
    await passAt(h, retriedAt + 15_000);
    expect(stepRow(key)).toEqual({ outcome: 'queued:inbox-1', reason: null });
  });

  it('the settle runs while mission.watchdog is off: an off period does not strand a step on a line that ended (r1, nit)', async () => {
    const h = harness();
    await boot(h);
    const answerId = seedAnswer('item-a');
    await passAt(h, T0 + RETYPE_AFTER_MS);
    h.switches.enabled = false;
    refuseUntilHeld(h, 'inbox-1', T0 + RETYPE_AFTER_MS);
    await passAt(h, T0 + RETYPE_AFTER_MS + MIN);
    expect(stepRow(`a:${answerId}:retype`)?.outcome).toBe('held:refusals-30');
    expect(h.lines).toHaveLength(1);
  });
});

describe('pure parts', () => {
  it('planSteps gives a server writer\'s answer retype and repeats, never the alarm', () => {
    const answer = {
      answerId: 'ans-s', itemId: 'mc-s', workspaceId: 'ws-a', runId: 'run-a', owner: false, title: 'Server',
      receipt: {
        state: 'late' as const, answeredAt: T0, deliveredAt: null, receivedAt: null, receivedBy: null, receivedVia: null, acknowledgedAt: null,
        acknowledgedBy: null, receipts: [], pin: null, resolvedAt: null, closedAs: null, receiver: { tabId: 'tab-orch', reason: 'binding' as const },
        steps: [{ key: 'a:ans-s:retype', step: 'retype', at: T0 + RETYPE_AFTER_MS, outcome: 'queued:x', targetTabId: 'tab-orch', reason: null }],
      },
    };
    const keys = new Set(['a:ans-s:retype']);
    expect(planSteps([answer], keys, [], T0 + HOUR).map((step) => [step.step, step.kind])).toEqual([['repeat:1', 'reminder']]);
  });

  it('isReceiptNotice knows the watchdog\'s keys and no other', () => {
    expect(isReceiptNotice({ dedupeKey: 'mission:reminder:tab-a' })).toBe(true);
    expect(isReceiptNotice({ dedupeKey: 'mission:delivery:x' })).toBe(false);
  });
});
