import { createHash } from 'crypto';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';
import type { IRoleHolderDeps } from '@/lib/role-holders';
import type { IMissionBinding, TMissionProducerEvent } from '@/types/mission-control';

// mc-receipts R7: the owner grants the owner-chat role by answering one Mission Control item. The REAL Mission Control
// store, the REAL batch path, the REAL fleet config file (under a temporary HOME) and the REAL `writeByOwnerAnswer`
// run here; only the tab liveness and names are fakes. Every row is invented.

const live = vi.hoisted(() => ({
  store: null as unknown,
  home: '',
  identities: new Map<string, Omit<IMissionBinding, 'generation'>>(),
}));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => live.home }, homedir: () => live.home };
});
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('@/lib/mission-control-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mission-control-store')>();
  return { ...actual, getMissionControlStore: () => live.store };
});
vi.mock('@/lib/mission-control-runtime', () => ({
  observeMissionTarget: vi.fn(async (_ws: string, tabId: string) => {
    const identity = live.identities.get(tabId);
    return identity ? { state: 'live', identity } : { state: 'not-live' };
  }),
}));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceById: vi.fn(async (id: string) => ({ id, orchestration: { enabled: true, orchestratorTabId: `tab-orch-${id}` } })),
}));
vi.mock('@/lib/mission-question-config', () => ({ readQuestionMinVersion: vi.fn(async () => 2) }));
vi.mock('@/lib/attention-alerts', () => ({ alertOpenedAttention: vi.fn(async () => []) }));
vi.mock('@/lib/curator-service', () => ({ curatorOnMissionEvents: vi.fn() }));
// The cancel hook imports the service from the batch path; this file drives the step itself.
const hook = vi.hoisted(() => ({ settled: [] as string[] }));
vi.mock('@/lib/role-grant-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/role-grant-service')>();
  return { ...actual, settleRoleGrantSoon: (itemId: string) => { hook.settled.push(itemId); } };
});

import { FLEET_HISTORY_MAX, mutateFleetConfig, readFleetConfig, setValue, valueOf } from '@/lib/fleet-config-store';
import { writeByOwnerAnswer } from '@/lib/fleet-config-http';
import { MissionControlStore, ROLE_GRANT_OPEN_SKIP } from '@/lib/mission-control-store';
import { applyMissionEventBatch } from '@/lib/mission-control-events';
import { ROLE_GRANT_EVENT_PREFIX, parseMissionEventBatch } from '@/lib/mission-control-validation';
import { OWNER_CHAT_KEY } from '@/lib/mission-owner-gate';
import { roleGrantItemId } from '@/lib/role-grant';
import { openRoleGrant, runRoleGrantPass, settleRoleGrant, type IRoleGrantDeps } from '@/lib/role-grant-service';
import { resolveRole } from '@/lib/role-holders';
import { SESSION_SUBJECT } from '@/lib/session-subject';

const T0 = Date.UTC(2026, 11, 3, 22, 0, 0);
const OWNER = SESSION_SUBJECT;
const launch = (workspaceId: string, tabId: string): ICaller => ({
  scope: { type: 'workspace', workspaceId, tabId, tabVerified: true }, workspaceId, tabId, tabName: null, verified: true, identity: 'launch', admin: false,
} as unknown as ICaller);
const ADMIN = { scope: { type: 'admin' }, workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true } as unknown as ICaller;
const DESK = launch('ws-desk', 'tab-desk');

let store: MissionControlStore;
const liveTabs = new Set<string>();
const unknownTabs = new Set<string>();

class Harness {
  now = T0;
  audit: Array<Record<string, unknown>> = [];
  writes = 0;
  roles: IRoleHolderDeps = {
    ownerChatValue: async () => valueOf(await readFleetConfig(), OWNER_CHAT_KEY)?.value ?? null,
    scrumMasterSeat: async () => null,
    orchestration: async () => ({ exists: true, tabId: null }),
    workspaceName: async (ws) => ({ 'ws-desk': 'Invented Desk', 'ws-oc': 'Invented Owner Chat' } as Record<string, string>)[ws] ?? null,
    tabName: async (_ws, tab) => ({ 'tab-desk': 'Desk', 'tab-oc': 'Owner' } as Record<string, string>)[tab] ?? null,
    tabState: async (ws, tab) => (liveTabs.has(`${ws}/${tab}`) ? 'live' : unknownTabs.has(`${ws}/${tab}`) ? 'unknown' : 'closed'),
  };

  deps(): IRoleGrantDeps {
    return {
      now: () => this.now,
      store: () => store,
      roles: this.roles,
      orchestratorTabId: async (ws) => `tab-orch-${ws}`,
      apply: (ws, events, opener, options) => applyMissionEventBatch(ws, events, opener, options),
      write: async (input) => {
        this.writes += 1;
        return writeByOwnerAnswer(input, () => this.now);
      },
      audit: async (entry) => { this.audit.push(entry); return true; },
    };
  }
}

const startRun = (workspaceId: string): void => {
  const binding = { tabId: `tab-orch-${workspaceId}`, providerId: 'claude' as const, sessionId: `sess-${workspaceId}`, runtimeGeneration: 'launch-1' };
  live.identities.set(binding.tabId, binding);
  const start: TMissionProducerEvent = {
    schemaVersion: 1, workspaceId, runId: `run-${workspaceId}`, producerAt: 1, eventId: `e-start-${workspaceId}`, expectedRevision: 0, bindingGeneration: 0,
    type: 'run.started', payload: { objective: 'Invented', tabId: binding.tabId },
  };
  store.applyEvents([start], new Map([[start.eventId, binding]]));
};

const errorOf = async (p: Promise<unknown>): Promise<{ code?: string; message: string }> =>
  p.then(() => ({ code: 'none', message: '' }), (err: { code?: string; message: string }) => err);

const answer = (itemId: string, optionIds: string[], actor: string = OWNER, text = '') => {
  const item = store.attentionItem(itemId)!;
  return store.submitAnswer(itemId, { submissionId: `s-${itemId}-${optionIds.join('')}-${actor}`, expectedRevision: item.revision, optionIds, text, actionCompleted: false }, actor);
};

const fleetValue = async () => valueOf(await readFleetConfig(), OWNER_CHAT_KEY);
/** Another writer moves the key (an invented earlier answer): a compare-and-set against what the key holds now. */
const seed = async (value: string | null, answerId = 'ans-seed') =>
  writeByOwnerAnswer({ key: OWNER_CHAT_KEY, value, expected: (await fleetValue())?.value ?? null, answerId, itemId: 'item-seed' });
const raw = () => new Database(path.join(live.home, 'mission.sqlite'));

beforeEach(async () => {
  vi.clearAllMocks();
  hook.settled = [];
  liveTabs.clear();
  unknownTabs.clear();
  live.identities.clear();
  live.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'pmux-role-grant-'));
  store = new MissionControlStore(path.join(live.home, 'mission.sqlite'));
  live.store = store;
  delete (globalThis as { __ptFleetConfigLock?: unknown }).__ptFleetConfigLock;
  delete (globalThis as { __ptRoleGrantLock?: unknown }).__ptRoleGrantLock;
  (globalThis as { __ptFleetConfigLock?: Promise<void> }).__ptFleetConfigLock = Promise.resolve();
});

afterEach(async () => {
  store.close();
  await fsp.rm(live.home, { recursive: true, force: true });
});

describe('the role-grant item', () => {
  it('opens a format-2 confirm of class scope, nothing recommended, on the opener\'s run, quoting the exact key and value', async () => {
    startRun('ws-desk');
    liveTabs.add('ws-oc/tab-oc');
    const h = new Harness();
    const opened = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(opened).toMatchObject({ workspaceId: 'ws-desk', runId: 'run-ws-desk', key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(opened.itemId).toBe(roleGrantItemId({ key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' }, T0));
    expect(opened.current).toBe('owner-chat: nobody (owner-chat-unset: the fleet key mission.opener.owner-chat is not set) — source fleet-config:mission.opener.owner-chat');
    const item = store.attentionItem(opened.itemId)!;
    expect(item).toMatchObject({
      state: 'open', formatVersion: 2, answerType: 'confirm', class: 'scope', defaultOptionId: null,
      humanReview: { humanNeed: 'decision', reviewerTabId: 'tab-orch-ws-desk' },
    });
    expect(item.options.map((o) => [o.id, o.label, o.recommended])).toEqual([['yes', 'Yes, set it', false], ['no', 'No', false]]);
    expect(item.context.startsWith('```json\n{"key":"mission.opener.owner-chat","value":"ws-oc/tab-oc"}\n```\n')).toBe(true);
    expect(item.context).toContain('- Yes makes ws-oc/tab-oc (Invented Owner Chat / Owner), live the holder');
    expect(item.context).toContain('- Opened by `ws-desk/tab-desk`');
    expect(store.roleGrant(opened.itemId)).toMatchObject({ state: 'open', key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc', openerTabId: 'tab-desk' });
    expect(h.audit).toEqual([{ event: 'role-grant-opened', itemId: opened.itemId, workspaceId: 'ws-desk', tabId: 'tab-desk', key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' }]);
    expect(await fleetValue()).toBeNull();
  });

  it('no tab or token opens or revises a role-grant- item, or takes a system:role-grant: event id', () => {
    const base = { schemaVersion: 1, workspaceId: 'ws-desk', runId: 'run-ws-desk', producerAt: 1, expectedRevision: 0, bindingGeneration: 1 };
    const question = { kind: 'question', title: 'Invented', context: 'Invented.', storyIds: [], options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
      recommendation: 'yes', blockingScope: 'none', canContinue: true };
    expect(() => parseMissionEventBatch([{ ...base, eventId: 'e-1', type: 'attention.opened', payload: { itemId: 'role-grant-abc', ...question } }]))
      .toThrow('uses a namespace only the server opens or revises');
    expect(() => parseMissionEventBatch([{ ...base, eventId: `${ROLE_GRANT_EVENT_PREFIX}open:x`, type: 'attention.opened', payload: { itemId: 'x', ...question } }]))
      .toThrow('event ID uses a reserved namespace');
    expect(() => parseMissionEventBatch([{ ...base, eventId: 'e-2', expectedRevision: 1, type: 'attention.updated', payload: { itemId: 'role-grant-abc', ...question } }]))
      .toThrow('uses a namespace only the server opens or revises');
  });

  it('the store refuses a role-grant- item without its record, and a record without that item', () => {
    startRun('ws-desk');
    const event = (itemId: string): TMissionProducerEvent => ({
      schemaVersion: 1, workspaceId: 'ws-desk', runId: 'run-ws-desk', producerAt: 1, eventId: `e-${itemId}`, expectedRevision: 0, bindingGeneration: 1,
      type: 'attention.opened', payload: { itemId, kind: 'question', title: 'Invented', context: 'Invented.', storyIds: [], options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }],
        recommendation: 'yes', blockingScope: 'none', canContinue: true },
    } as TMissionProducerEvent);
    expect(() => store.applyEvents([event('role-grant-x')])).toThrow('opens only with its role-grant record');
    expect(() => store.applyEvents([event('plain-x')], new Map(), { roleGrants: new Map([['e-plain-x', { openerTabId: 'tab-desk', key: OWNER_CHAT_KEY, value: null, valueAtOpen: null }]]) }))
      .toThrow('opens only with its role-grant record');
  });
});

describe('who opens a role grant', () => {
  it('refuses the admin token, an unverified or hook tab, and a tab with no identity', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const input = { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' };
    expect(await errorOf(openRoleGrant(h.deps(), ADMIN, input))).toMatchObject({ code: 'forbidden', message: expect.stringContaining('the admin token sets the key itself') });
    expect(await errorOf(openRoleGrant(h.deps(), { ...DESK, verified: false, identity: 'hook' } as ICaller, input)))
      .toMatchObject({ code: 'forbidden', message: "a role grant is opened by a launch-verified tab; this caller's identity is hook, not verified" });
    expect(await errorOf(openRoleGrant(h.deps(), { ...DESK, tabId: null } as ICaller, input))).toMatchObject({ code: 'forbidden' });
    expect(store.snapshot().items).toEqual([]);
  });

  it('the bootstrap: nobody holds the role, so any launch-verified tab opens; a holder that is not live does not stop it', async () => {
    startRun('ws-desk');
    const h = new Harness();
    await seed('ws-old/tab-old');
    const opened = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(opened.current).toBe('owner-chat: ws-old/tab-old, not live — source fleet-config:mission.opener.owner-chat');
  });

  it('while a live tab holds the role, only that tab opens a grant (G1\'s owner-chat route)', async () => {
    startRun('ws-desk');
    startRun('ws-oc');
    liveTabs.add('ws-oc/tab-oc');
    await seed('ws-oc/tab-oc');
    const h = new Harness();
    expect(await errorOf(openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-desk/tab-desk' }))).toEqual(expect.objectContaining({
      code: 'forbidden',
      message: 'owner-chat is held by ws-oc/tab-oc (Invented Owner Chat / Owner), live; only that tab opens a role grant while it holds the role, and this caller is ws-desk/tab-desk',
    }));
    const opened = await openRoleGrant(h.deps(), launch('ws-oc', 'tab-oc'), { key: OWNER_CHAT_KEY, value: null });
    expect(store.attentionItem(opened.itemId)).toMatchObject({ runId: 'run-ws-oc', options: [expect.objectContaining({ label: 'Yes, unset it' }), expect.anything()] });
    expect(store.attentionItem(opened.itemId)!.context).toContain('- Yes unsets the key: nobody holds the role after it');
  });

  it.each([
    [{ key: 'mission.owner-gate.mode', value: 'block' }, 'key must be one of mission.opener.owner-chat, deploy.deployer, got "mission.owner-gate.mode"'],
    [{ key: OWNER_CHAT_KEY, value: 'Owner Chat' }, 'mission.opener.owner-chat must be <workspaceId>/<tabId> (ws-.../tab-...), got "Owner Chat"'],
    [{ key: OWNER_CHAT_KEY, value: ' ws-oc/tab-oc' }, 'mission.opener.owner-chat must be <workspaceId>/<tabId> with no space around it, got " ws-oc/tab-oc"'],
    [{ key: OWNER_CHAT_KEY, value: undefined }, 'value must be <workspaceId>/<tabId> (ws-.../tab-...) or null to unset, got nothing'],
  ])('refuses %j as role-grant-invalid, naming what it got', async (input, message) => {
    startRun('ws-desk');
    expect(await errorOf(openRoleGrant(new Harness().deps(), DESK, input))).toMatchObject({ code: 'role-grant-invalid', message });
    expect(store.snapshot().items).toEqual([]);
  });

  it('refuses a grant that changes nothing, a second open grant for the key, and a workspace with no bound run', async () => {
    const h = new Harness();
    expect(await errorOf(openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' })))
      .toMatchObject({ code: 'role-grant-refused', message: 'ws-desk has no open Mission Control run bound to its orchestrator: start or resume the run, then open the grant again' });
    startRun('ws-desk');
    expect(await errorOf(openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: null })))
      .toMatchObject({ code: 'role-grant-refused', message: 'mission.opener.owner-chat is not set, so there is nothing to unset' });
    const first = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(await errorOf(openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-other/tab-other' })))
      .toMatchObject({ code: 'role-grant-refused', message: expect.stringContaining(`role grant ${first.itemId} for mission.opener.owner-chat is still open`) });
    await seed('ws-oc/tab-oc');
    store.applyEvents([{
      schemaVersion: 1, workspaceId: 'ws-desk', runId: 'run-ws-desk', producerAt: 2, eventId: 'e-cancel', expectedRevision: 1, bindingGeneration: 1,
      type: 'attention.cancelled', payload: { itemId: first.itemId, reason: 'Invented withdrawal.' },
    } as TMissionProducerEvent], new Map([['e-cancel', live.identities.get('tab-orch-ws-desk')!]]));
    expect(await settleRoleGrant(h.deps(), first.itemId)).toBe('withdrawn');
    expect(await errorOf(openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' })))
      .toMatchObject({ code: 'role-grant-refused', message: 'mission.opener.owner-chat already holds ws-oc/tab-oc' });
  });
});

describe('the owner\'s Yes', () => {
  it('writes the key as the server with the setter owner-answer:<answerId>, resolves with the read-back, and the role resolves to the holder', async () => {
    startRun('ws-desk');
    liveTabs.add('ws-oc/tab-oc');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    const answered = answer(itemId, ['yes']);
    h.now = T0 + 60_000;
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('granted');
    const stored = await fleetValue();
    expect(stored).toEqual({ value: 'ws-oc/tab-oc', version: 1, setAt: T0 + 60_000, setBy: { workspaceId: null, tabId: null, admin: false, role: 'owner-answer', answerId: answered.answer.id } });
    expect((await readFleetConfig()).history.at(-1)).toMatchObject({ reason: `owner answer ${answered.answer.id} on Mission Control item ${itemId}` });
    const role = await resolveRole(h.roles, 'owner-chat');
    expect(role).toMatchObject({ status: 'held', holder: { workspaceId: 'ws-oc', tabId: 'tab-oc', live: true } });
    const item = store.attentionItem(itemId)!;
    expect(item.state).toBe('resolved');
    expect(item.resolution).toBe(`mission.opener.owner-chat set to ws-oc/tab-oc by your answer, setter owner-answer:${answered.answer.id}, version 1. Read back: `
      + 'owner-chat: ws-oc/tab-oc (Invented Owner Chat / Owner), live — source fleet-config:mission.opener.owner-chat');
    expect(store.roleGrant(itemId)).toMatchObject({ state: 'granted', answerId: answered.answer.id, answerActor: OWNER, version: 1, reasonCode: null });
    expect(h.audit.at(-1)).toMatchObject({ event: 'role-grant-granted', itemId, answerId: answered.answer.id, version: 1 });
    const db = raw();
    expect(db.prepare('SELECT state FROM deliveries WHERE answer_id = ?').all(answered.answer.id)).toEqual([{ state: 'acknowledged' }]);
    expect(db.prepare('SELECT kind, closed_as FROM mission_answer_marks WHERE answer_id = ? AND kind = ?').all(answered.answer.id, 'closed'))
      .toEqual([{ kind: 'closed', closed_as: 'resolved' }]);
    expect(db.prepare('SELECT id, type FROM events WHERE entity_id = ? ORDER BY seq').all(itemId).map((e) => (e as { id: string }).id))
      .toContain(`${ROLE_GRANT_EVENT_PREFIX}resolve:${itemId}`);
    db.close();
  });

  it('a deployer grant: the owner\'s Yes writes deploy.deployer as the server, and the deployer role resolves to the tab', async () => {
    startRun('ws-desk');
    liveTabs.add('ws-oc/tab-oc');
    const h = new Harness();
    h.roles = { ...h.roles, deployerValue: async () => valueOf(await readFleetConfig(), 'deploy.deployer')?.value ?? null };
    const opened = await openRoleGrant(h.deps(), DESK, { key: 'deploy.deployer', value: 'ws-oc/tab-oc' });
    expect(opened.current).toBe('deployer: nobody (deployer-unset: the fleet key deploy.deployer is not set) — source fleet-config:deploy.deployer');
    expect(store.attentionItem(opened.itemId)!.context).toContain('What the deployer role allows: it with its own launch-bound tab token');
    const answered = answer(opened.itemId, ['yes']);
    h.now = T0 + 60_000;
    expect(await settleRoleGrant(h.deps(), opened.itemId)).toBe('granted');
    expect(valueOf(await readFleetConfig(), 'deploy.deployer')).toMatchObject({ value: 'ws-oc/tab-oc', setBy: { role: 'owner-answer', answerId: answered.answer.id } });
    expect(await fleetValue()).toBeNull();
    expect(await resolveRole(h.roles, 'deployer')).toMatchObject({ status: 'held', holder: { workspaceId: 'ws-oc', tabId: 'tab-oc', live: true } });
    expect(store.attentionItem(opened.itemId)!.resolution).toContain('deploy.deployer set to ws-oc/tab-oc by your answer');
  });

  it('a replay writes once: the route step, the pass and a second pass leave one version and one audit row', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    answer(itemId, ['yes']);
    const [a, b] = await Promise.all([settleRoleGrant(h.deps(), itemId), settleRoleGrant(h.deps(), itemId)]);
    expect([a, b].sort()).toEqual(['granted', 'none']);
    expect(await runRoleGrantPass(h.deps())).toEqual([]);
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('none');
    expect(h.writes).toBe(1);
    expect((await readFleetConfig()).history.filter((c) => c.key === OWNER_CHAT_KEY)).toHaveLength(1);
    expect(h.audit.filter((e) => e.event === 'role-grant-granted')).toHaveLength(1);
    expect(store.attentionItem(itemId)!.revision).toBe(3);
  });

  it('the store closes a record once: a second close of the same grant is refused and writes nothing', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    const answered = answer(itemId, ['yes']);
    const outcome = { state: 'granted' as const, answerId: answered.answer.id, answerActor: OWNER, reasonCode: null, version: 1, resolution: 'Invented.', decidedAt: T0 };
    expect(store.settleRoleGrant(itemId, outcome)).toBe(true);
    const after = store.attentionItem(itemId)!;
    expect(store.settleRoleGrant(itemId, { ...outcome, state: 'refused', resolution: 'Invented second.' })).toBe(false);
    expect(store.attentionItem(itemId)).toEqual(after);
    expect(store.roleGrant(itemId)!.state).toBe('granted');
  });

  it('a crash after the write and before the record closed: the pass writes nothing twice and resolves the item', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    const answered = answer(itemId, ['yes']);
    await writeByOwnerAnswer({ key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc', expected: null, answerId: answered.answer.id, itemId });
    expect(await runRoleGrantPass(h.deps())).toEqual([{ itemId, outcome: 'granted' }]);
    expect((await fleetValue())?.version).toBe(1);
    expect(store.attentionItem(itemId)!.resolution).toBe(`mission.opener.owner-chat set to ws-oc/tab-oc granted (this answer's write, completed after a restart), `
      + `setter owner-answer:${answered.answer.id}, version 1. Read back: owner-chat: ws-oc/tab-oc (Invented Owner Chat / Owner), not live — source fleet-config:mission.opener.owner-chat`);
    expect(store.roleGrant(itemId)).toMatchObject({ state: 'granted', version: 1 });
  });

  it('unset uses the same route with value null: the key is removed, the setter recorded, and the role is unheld', async () => {
    startRun('ws-desk');
    const h = new Harness();
    await seed('ws-old/tab-old');
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: null });
    const answered = answer(itemId, ['yes']);
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('granted');
    expect(await fleetValue()).toBeNull();
    expect((await readFleetConfig()).history.at(-1)).toMatchObject({
      key: OWNER_CHAT_KEY, oldValue: 'ws-old/tab-old', newValue: null, version: 2, by: { admin: false, role: 'owner-answer', answerId: answered.answer.id },
    });
    expect(store.attentionItem(itemId)!.resolution).toBe(`mission.opener.owner-chat unset by your answer, setter owner-answer:${answered.answer.id}, version 2. Read back: `
      + 'owner-chat: nobody (owner-chat-unset: the fleet key mission.opener.owner-chat is not set) — source fleet-config:mission.opener.owner-chat');
  });

  it('No resolves the item and writes nothing; text alone does too', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const no = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    answer(no.itemId, ['no']);
    expect(await settleRoleGrant(h.deps(), no.itemId)).toBe('declined');
    expect(store.attentionItem(no.itemId)).toMatchObject({ state: 'resolved', resolution: 'No: nothing was written.' });
    h.now += 1000;
    const text = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    answer(text.itemId, [], OWNER, 'Invented: ask me again tomorrow.');
    expect(await settleRoleGrant(h.deps(), text.itemId)).toBe('declined');
    expect(store.attentionItem(text.itemId)!.resolution).toBe('Answered without Yes: nothing was written.');
    expect(await fleetValue()).toBeNull();
    expect(h.writes).toBe(0);
  });
});

describe('every refusal resolves "refused: <reason>" and writes nothing', () => {
  const refusedAfter = async (tamper: (itemId: string, answerId: string) => void, actor: string = OWNER) => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    const answered = answer(itemId, ['yes'], actor);
    tamper(itemId, answered.answer.id);
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('refused');
    expect(await fleetValue()).toBeNull();
    expect(h.writes).toBe(0);
    // A refusal is final: a later pass does not write.
    expect(await runRoleGrantPass(h.deps())).toEqual([]);
    expect(await fleetValue()).toBeNull();
    return { item: store.attentionItem(itemId)!, record: store.roleGrant(itemId)! };
  };
  const sql = (statement: string, ...args: unknown[]) => {
    const db = raw();
    db.prepare(statement).run(...args);
    db.close();
  };

  it.each([
    ['an agent token', 'agent:ws-desk/tab-desk', 'a caller that is not your own web or phone session'],
    ['the admin token', 'admin', 'a caller that is not your own web or phone session'],
    ['a curator', 'curator:invented', 'a caller that is not your own web or phone session'],
  ])('%s as the actor', async (_who, actor, words) => {
    const { item, record } = await refusedAfter(() => {}, actor);
    expect(item).toMatchObject({ state: 'resolved', resolution: `refused: the answer came from ${words}, not your own web or phone session; nothing was written` });
    expect(record).toMatchObject({ state: 'refused', reasonCode: 'not-owner-session', answerActor: actor });
  });

  it('a rule answer (the auto-answer actor)', async () => {
    const { item, record } = await refusedAfter((_itemId, answerId) => sql('UPDATE answers SET actor = ? WHERE id = ?', 'system:auto-answer', answerId));
    expect(item.resolution).toBe('refused: the answer came from the auto-answer rule, not your own web or phone session; nothing was written');
    expect(record).toMatchObject({ reasonCode: 'not-owner-session', answerActor: 'system:auto-answer' });
  });

  it('an edited question: the stored question no longer hashes to the record', async () => {
    const { item, record } = await refusedAfter((itemId) => sql(
      `UPDATE attention_items SET question_json = replace(question_json, 'ws-oc/tab-oc', 'ws-evil/tab-evil') WHERE id = ?`, itemId,
    ));
    expect(item.resolution).toBe('refused: the question or its record changed after the item opened, so the quoted key and value are not the ones on record; nothing was written');
    expect(record.reasonCode).toBe('payload-edited');
  });

  it('an edited question that still quotes the payload (another option label): the hash alone refuses it', async () => {
    const { record } = await refusedAfter((itemId) => sql(
      `UPDATE attention_items SET question_json = replace(question_json, 'Yes, set it', 'Yes, it is only a test') WHERE id = ?`, itemId,
    ));
    expect(record.reasonCode).toBe('payload-edited');
  });

  it('an edited record: the value on record is not the one the item quotes', async () => {
    const { record } = await refusedAfter((itemId) => sql(`UPDATE mission_role_grants SET value = 'ws-evil/tab-evil' WHERE item_id = ?`, itemId));
    expect(record.reasonCode).toBe('payload-edited');
  });

  it('another key on record, quoted on the item as well', async () => {
    const { item, record } = await refusedAfter((itemId) => {
      const db = raw();
      const row = db.prepare('SELECT question_json FROM attention_items WHERE id = ?').get(itemId) as { question_json: string };
      const edited = row.question_json.replaceAll('mission.opener.owner-chat', 'mission.owner-gate.mode');
      db.prepare('UPDATE attention_items SET question_json = ? WHERE id = ?').run(edited, itemId);
      db.prepare(`UPDATE mission_role_grants SET key = 'mission.owner-gate.mode', question_sha256 = ? WHERE item_id = ?`)
        .run(createHash('sha256').update(edited).digest('hex'), itemId);
      db.close();
    });
    expect(item.resolution).toBe('refused: key must be one of mission.opener.owner-chat, deploy.deployer, got "mission.owner-gate.mode"; nothing was written');
    expect(record.reasonCode).toBe('value-invalid');
  });

  it('a bad value on record, quoted on the item as well', async () => {
    const { item, record } = await refusedAfter((itemId) => {
      const db = raw();
      const row = db.prepare('SELECT question_json FROM attention_items WHERE id = ?').get(itemId) as { question_json: string };
      const edited = row.question_json.replaceAll('ws-oc/tab-oc', 'Owner Chat');
      db.prepare('UPDATE attention_items SET question_json = ? WHERE id = ?').run(edited, itemId);
      db.prepare(`UPDATE mission_role_grants SET value = 'Owner Chat', question_sha256 = ? WHERE item_id = ?`)
        .run(createHash('sha256').update(edited).digest('hex'), itemId);
      db.close();
    });
    expect(item.resolution).toBe('refused: mission.opener.owner-chat must be <workspaceId>/<tabId> (ws-.../tab-...), got "Owner Chat"; nothing was written');
    expect(record.reasonCode).toBe('value-invalid');
  });
});

describe('the pinned owner item and the schema', () => {
  it('a whole grant writes no other item, no change row and no other answer\'s marks; user_version stays 4', async () => {
    startRun('ws-desk');
    startRun('ws-pin');
    const orch = live.identities.get('tab-orch-ws-pin')!;
    const open: TMissionProducerEvent = {
      schemaVersion: 1, workspaceId: 'ws-pin', runId: 'run-ws-pin', producerAt: 2, eventId: 'e-pin-open', expectedRevision: 0, bindingGeneration: 1,
      type: 'attention.opened', payload: {
        itemId: 'prod-standing-yes-7d-1204', kind: 'question', title: 'Invented standing yes', context: 'Invented.', storyIds: [],
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
        humanReview: { humanNeed: 'decision', humanReason: 'Invented.', handling: 'Invented.', reviewerTabId: orch.tabId },
      },
    } as TMissionProducerEvent;
    store.applyEvents([open], new Map([['e-pin-open', { resolvedIdentity: orch, configuredOrchestratorTabId: orch.tabId }]]));
    answer('prod-standing-yes-7d-1204', ['yes']);
    const snapshot = () => {
      const db = raw();
      const row = db.prepare("SELECT revision, state, updated_at, resolution, answer_id, question_json FROM attention_items WHERE id = 'prod-standing-yes-7d-1204'").get();
      const changes = db.prepare('SELECT * FROM mission_item_changes').all();
      const marks = db.prepare("SELECT * FROM mission_answer_marks WHERE item_id = 'prod-standing-yes-7d-1204'").all();
      const deliveries = db.prepare("SELECT d.* FROM deliveries d JOIN answers a ON a.id = d.answer_id WHERE a.item_id = 'prod-standing-yes-7d-1204'").all();
      const version = db.pragma('user_version', { simple: true });
      db.close();
      return { row, changes, marks, deliveries, version };
    };
    const before = snapshot();
    expect(before.version).toBe(4);
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    answer(itemId, ['yes']);
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('granted');
    await runRoleGrantPass(h.deps());
    expect(snapshot()).toEqual(before);
  });
});

// ─── review r1 ─────────────────────────────────────────────────────────────────────────────────────────────────────

const tabEvent = (eventId: string, body: Record<string, unknown>): TMissionProducerEvent => ({
  schemaVersion: 1, workspaceId: 'ws-desk', runId: 'run-ws-desk', producerAt: 5, eventId, bindingGeneration: 1, expectedRevision: 2, ...body,
} as unknown as TMissionProducerEvent);
const asOrchestrator = (eventId: string) => new Map([[eventId, live.identities.get('tab-orch-ws-desk')!]]);

describe('F1: the role as it is at the settle', () => {
  it('P1 regression: the role moved to a live holder after the item opened, so the Yes is refused and the key keeps its value', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-desk/tab-desk' });
    liveTabs.add('ws-oc/tab-oc');
    await seed('ws-oc/tab-oc');
    answer(itemId, ['yes']);
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('refused');
    expect(await fleetValue()).toMatchObject({ value: 'ws-oc/tab-oc', version: 1 });
    expect(store.attentionItem(itemId)).toMatchObject({
      state: 'resolved',
      resolution: 'refused: the role changed since this item opened (now ws-oc/tab-oc (Invented Owner Chat / Owner), live); nothing was written',
    });
    expect(store.roleGrant(itemId)).toMatchObject({ state: 'refused', reasonCode: 'role-changed', valueAtOpen: null });
  });

  it('the key moved to another value and back to nobody: a different value from the one at open is refused too', async () => {
    startRun('ws-desk');
    await seed('ws-old/tab-old');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(store.roleGrant(itemId)!.valueAtOpen).toBe('ws-old/tab-old');
    await seed(null, 'ans-other');
    answer(itemId, ['yes']);
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('refused');
    expect(await fleetValue()).toBeNull();
    expect(store.attentionItem(itemId)!.resolution).toBe('refused: the role changed since this item opened (now nobody holds it (owner-chat-unset)); nothing was written');
  });

  it('G1 at the settle: the holder was not live at open (the bootstrap) and is live at the Yes, so the opener may no longer ask', async () => {
    startRun('ws-desk');
    await seed('ws-old/tab-old');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    liveTabs.add('ws-old/tab-old');
    answer(itemId, ['yes']);
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('refused');
    expect(h.writes).toBe(0);
    expect(await fleetValue()).toMatchObject({ value: 'ws-old/tab-old' });
    expect(store.attentionItem(itemId)!.resolution).toBe('refused: the role changed since this item opened (now ws-old/tab-old, live); nothing was written');
  });

  it('an open grant with no answer expires at 24 h: the pass cancels it, writes nothing, and the key may be asked for again', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    const openedAt = store.roleGrant(itemId)!.createdAt;
    h.now = openedAt + 24 * 3_600_000 - 1;
    expect(await runRoleGrantPass(h.deps())).toEqual([]);
    h.now = openedAt + 24 * 3_600_000;
    expect(await runRoleGrantPass(h.deps())).toEqual([{ itemId, outcome: 'expired' }]);
    expect(store.attentionItem(itemId)).toMatchObject({ state: 'cancelled', resolution: 'expired; nothing was written' });
    expect(store.roleGrant(itemId)).toMatchObject({ state: 'expired' });
    expect(h.audit.at(-1)).toMatchObject({ event: 'role-grant-expired', itemId });
    expect(await fleetValue()).toBeNull();
    const again = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(again.itemId).not.toBe(itemId);
  });

  it('an open grant past 24 h does not block a new one before the pass runs; an answered grant never expires', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const stale = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    h.now = store.roleGrant(stale.itemId)!.createdAt + 25 * 3_600_000;
    const fresh = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(store.roleGrant(stale.itemId)!.state).toBe('expired');
    answer(fresh.itemId, ['yes']);
    h.now += 48 * 3_600_000;
    expect(await runRoleGrantPass(h.deps())).toEqual([{ itemId: fresh.itemId, outcome: 'granted' }]);
  });
});

describe('F2: after the answer the server owns the closure', () => {
  const answered = async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    const a = answer(itemId, ['yes']);
    return { h, itemId, answerId: a.answer.id };
  };

  it('P2 regression: a cancel after the answer is refused, and the settle still writes and resolves with the server\'s text', async () => {
    const { h, itemId } = await answered();
    expect(() => store.applyEvents([tabEvent('e-late-cancel', { type: 'attention.cancelled', payload: { itemId, reason: 'withdrawn, nothing written' } })],
      asOrchestrator('e-late-cancel'))).toThrow('the owner answered it');
    expect(store.attentionItem(itemId)!.state).toBe('answered');
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('granted');
    expect(store.attentionItem(itemId)!.resolution).toMatch(/^mission\.opener\.owner-chat set to ws-oc\/tab-oc by your answer/);
  });

  it('a tab\'s resolve, ack, pin and unpin are refused at any state, in the store and (resolve) in the validator', async () => {
    const { itemId, answerId } = await answered();
    for (const [eventId, body] of [
      ['e-res', { type: 'attention.resolved', payload: { itemId, resolution: 'Invented: done by the tab.' } }],
      ['e-ack', { type: 'answer.acknowledged', payload: { answerId, receipt: 'Invented receipt.' } }],
      ['e-pin', { type: 'answer.pinned', payload: { answerId, until: T0 + 86_400_000, tool: 'invented', reason: 'invented' } }],
      ['e-unpin', { type: 'answer.unpinned', payload: { answerId } }],
    ] as const) {
      expect(() => store.applyEvents([tabEvent(eventId, body)], asOrchestrator(eventId))).toThrow('only the server settles a role grant');
    }
    expect(() => parseMissionEventBatch([tabEvent('e-res-2', { type: 'attention.resolved', payload: { itemId, resolution: 'Invented.' } })]))
      .toThrow('only the server settles a role grant');
    const db = raw();
    expect(db.prepare('SELECT state FROM deliveries WHERE answer_id = ?').all(answerId)).not.toEqual([{ state: 'acknowledged' }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM mission_answer_marks WHERE answer_id = ?').get(answerId)).toEqual({ n: 0 });
    db.close();
    expect(store.attentionItem(itemId)!.state).toBe('answered');
  });

  it('no item follows a role grant up, in the validator and in the store', async () => {
    const { itemId } = await answered();
    const follow = tabEvent('e-follow', {
      type: 'attention.opened', expectedRevision: 0,
      payload: { itemId: 'invented-follow', followsUp: itemId, kind: 'question', title: 'Invented', context: 'Invented.', storyIds: [],
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'none', canContinue: true,
        humanReview: { humanNeed: 'decision', humanReason: 'Invented.', handling: 'Invented.', reviewerTabId: 'tab-orch-ws-desk' } },
    });
    expect(() => parseMissionEventBatch([follow])).toThrow(`followsUp names role grant ${itemId}`);
    expect(() => store.applyEvents([follow], new Map([['e-follow', { resolvedIdentity: live.identities.get('tab-orch-ws-desk')!, configuredOrchestratorTabId: 'tab-orch-ws-desk' }]])))
      .toThrow(`followsUp names role grant ${itemId}`);
    expect(store.attentionItem('invented-follow')).toBeNull();
  });

  it('defence in depth: an item closed before the settle (by a server path) writes no key', async () => {
    const { h, itemId } = await answered();
    const db = raw();
    db.prepare(`UPDATE attention_items SET state = 'cancelled', resolution = 'Invented close.' WHERE id = ?`).run(itemId);
    db.close();
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('refused');
    expect(h.writes).toBe(0);
    expect(await fleetValue()).toBeNull();
    expect(store.roleGrant(itemId)).toMatchObject({ state: 'refused', reasonCode: 'item-closed' });
    expect(store.attentionItem(itemId)!.resolution).toBe('Invented close.');
  });
});

describe('F4: writeByOwnerAnswer keeps its own allow-list', () => {
  it.each([
    [{ key: 'mission.owner-gate.mode', value: 'block' }, 'key must be one of mission.opener.owner-chat, deploy.deployer, got "mission.owner-gate.mode"'],
    [{ key: OWNER_CHAT_KEY, value: 'Owner Chat' }, 'mission.opener.owner-chat must be <workspaceId>/<tabId> (ws-.../tab-...), got "Owner Chat"'],
  ])('refuses %j and writes nothing', async (input, message) => {
    await expect(writeByOwnerAnswer({ ...input, expected: null, answerId: 'ans-x', itemId: 'item-x' }))
      .rejects.toMatchObject({ code: 'config-invalid', message });
    expect((await readFleetConfig()).history).toEqual([]);
  });
});

describe('F5 and F6', () => {
  it('a holder whose liveness is not known still holds: only it opens a grant', async () => {
    startRun('ws-desk');
    unknownTabs.add('ws-oc/tab-oc');
    await seed('ws-oc/tab-oc');
    expect(await errorOf(openRoleGrant(new Harness().deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-desk/tab-desk' }))).toMatchObject({
      code: 'forbidden',
      message: 'owner-chat is held by ws-oc/tab-oc (Invented Owner Chat / Owner), liveness unknown; only that tab opens a role grant while it holds the role, and this caller is ws-desk/tab-desk',
    });
  });

  it('the item says plainly when the tab asks for the role for itself', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const own = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-desk/tab-desk' });
    expect(store.attentionItem(own.itemId)!.context).toContain('\n- This tab asks for the role for itself.\n');
    store.applyEvents([tabEvent('e-wd', { type: 'attention.cancelled', expectedRevision: 1, payload: { itemId: own.itemId, reason: 'Invented.' } })], asOrchestrator('e-wd'));
    await settleRoleGrant(h.deps(), own.itemId);
    h.now += 1000;
    const other = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    expect(store.attentionItem(other.itemId)!.context).not.toContain('asks for the role for itself');
  });
});

// ─── review r2 ─────────────────────────────────────────────────────────────────────────────────────────────────────

describe('R7 r2 L1: an item closed during the settle\'s awaits writes no key', () => {
  it('P4 regression: a server path closes the item while the settle reads the role; the guard in the lock refuses', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    answer(itemId, ['yes']);
    const ownerChatValue = h.roles.ownerChatValue;
    let closedOnce = false;
    h.roles = { ...h.roles, ownerChatValue: async () => {
      if (!closedOnce) {
        closedOnce = true;
        const db = raw();
        db.prepare(`UPDATE attention_items SET state = 'cancelled', resolution = 'Invented close during the awaits.' WHERE id = ?`).run(itemId);
        db.close();
      }
      return ownerChatValue();
    } };
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('refused');
    expect(closedOnce).toBe(true);
    expect(h.writes).toBe(1);
    expect(await fleetValue()).toBeNull();
    expect((await readFleetConfig()).history).toEqual([]);
    expect(store.roleGrant(itemId)).toMatchObject({ state: 'refused', reasonCode: 'item-closed' });
    expect(store.attentionItem(itemId)!.resolution).toBe('Invented close during the awaits.');
  });

  it('R7 r3: the item closes while the write waits for the fleet lock; the guard in the lock refuses', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    answer(itemId, ['yes']);
    const lock = globalThis as unknown as { __ptFleetConfigLock: Promise<void> };
    let release!: () => void;
    lock.__ptFleetConfigLock = lock.__ptFleetConfigLock.then(() => new Promise<void>((r) => { release = r; }));
    const settling = settleRoleGrant(h.deps(), itemId);
    await vi.waitFor(() => expect(h.writes).toBe(1));
    const db = raw();
    db.prepare(`UPDATE attention_items SET state = 'cancelled', resolution = 'Invented close in the wait.' WHERE id = ?`).run(itemId);
    db.close();
    release();
    expect(await settling).toBe('refused');
    expect(store.roleGrant(itemId)).toMatchObject({ state: 'refused', reasonCode: 'item-closed' });
    expect((await readFleetConfig()).history).toEqual([]);
  });

  it('the guard runs in the write: a guard that refuses leaves the key as it was and says why', async () => {
    const out = await writeByOwnerAnswer({ key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc', expected: null, answerId: 'ans-g', itemId: 'item-g', guard: () => 'item closed before the settle' });
    expect(out).toMatchObject({ changed: false, closed: 'item closed before the settle', stale: null, earlier: false });
    expect((await readFleetConfig()).history).toEqual([]);
  });

  it('a close file skips an answered role grant with an open record; the settle then grants it', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    const { answer: a } = answer(itemId, ['yes']);
    const row = { row: 1, itemId, workspaceId: 'ws-desk', answerId: a.id, record: 'Invented record.' };
    const file = { id: 'invented-close', closedBy: { workspaceId: 'ws-x', tabId: 'tab-x' }, source: 'invented' } as Parameters<typeof store.applyCloseRow>[0];
    expect(store.applyCloseRow(file, row, T0, new Set())).toEqual({ row: 1, itemId, outcome: 'skipped', detail: ROLE_GRANT_OPEN_SKIP });
    expect(store.attentionItem(itemId)!.state).toBe('answered');
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('granted');
  });

  it('a deleted workspace\'s close skips an open role grant (open or answered) and closes its other items', async () => {
    startRun('ws-desk');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    store.applyEvents([tabEvent('e-other', {
      type: 'attention.opened', expectedRevision: 0,
      payload: { itemId: 'invented-other', kind: 'question', title: 'Invented', context: 'Invented.', storyIds: [],
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'none', canContinue: true,
        humanReview: { humanNeed: 'decision', humanReason: 'Invented.', handling: 'Invented.', reviewerTabId: 'tab-orch-ws-desk' } },
    })], new Map([['e-other', { resolvedIdentity: live.identities.get('tab-orch-ws-desk')!, configuredOrchestratorTabId: 'tab-orch-ws-desk' }]]));
    expect(store.attentionItem('invented-other')).not.toBeNull();
    const all = store.closeDeletedWorkspace({ workspaceId: 'ws-desk', name: 'Invented Desk', closedAs: 'workspace-deleted', record: 'Invented: workspace deleted.', closer: null, at: T0 });
    expect(all.closedItemIds).toEqual(['invented-other']);
    expect(store.attentionItem('invented-other')!.state).toBe('cancelled');
    expect(all.skipped).toContainEqual({ itemId, reason: ROLE_GRANT_OPEN_SKIP });
    expect(store.attentionItem(itemId)!.state).toBe('open');
    answer(itemId, ['yes']);
    const named = store.closeDeletedWorkspace({
      workspaceId: 'ws-desk', name: 'Invented Desk', closedAs: 'record', record: 'Invented.', closer: { tabId: 'tab-x', identity: 'owner-chat' }, itemIds: [itemId], at: T0,
    });
    expect(named).toMatchObject({ closedItemIds: [], skipped: [{ itemId, reason: ROLE_GRANT_OPEN_SKIP }] });
    expect(await settleRoleGrant(h.deps(), itemId)).toBe('granted');
    expect(await fleetValue()).toMatchObject({ value: 'ws-oc/tab-oc' });
  });
});

describe('R7 r2 L2: expiry never takes an answered grant', () => {
  it('P3: a Yes whose settle was deferred; past 24 h another open is refused, the record stays open, and the pass grants', async () => {
    startRun('ws-desk');
    startRun('ws-oc');
    const h = new Harness();
    const { itemId } = await openRoleGrant(h.deps(), DESK, { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' });
    answer(itemId, ['yes']);
    h.now = store.roleGrant(itemId)!.createdAt + 25 * 3_600_000;
    expect(await errorOf(openRoleGrant(h.deps(), launch('ws-oc', 'tab-oc'), { key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc' }))).toMatchObject({
      code: 'role-grant-refused',
      message: `role grant ${itemId} for ${OWNER_CHAT_KEY} is still open: wait for the owner's answer, or cancel the item`,
    });
    expect(store.roleGrant(itemId)!.state).toBe('open');
    expect(store.attentionItem(itemId)!.state).toBe('answered');
    expect(await runRoleGrantPass(h.deps())).toEqual([{ itemId, outcome: 'granted' }]);
  });
});

describe('R7 r2 F6(c): the restart check reads the value\'s own setter', () => {
  it('after more than the history keeps of other keys\' changes, a replay still finds this answer\'s write', async () => {
    await seed('ws-oc/tab-oc', 'ans-mine');
    for (let i = 0; i <= FLEET_HISTORY_MAX; i += 1) {
      await mutateFleetConfig((s) => setValue(s, { key: 'invented.other-key', value: String(i) }, { workspaceId: null, tabId: null, admin: true }, T0 + i));
    }
    expect((await readFleetConfig()).history.some((c) => c.key === OWNER_CHAT_KEY)).toBe(false);
    const out = await writeByOwnerAnswer({ key: OWNER_CHAT_KEY, value: 'ws-oc/tab-oc', expected: null, answerId: 'ans-mine', itemId: 'item-seed' });
    expect(out).toMatchObject({ changed: false, earlier: true, stale: null, closed: null, version: 1 });
  });
});
