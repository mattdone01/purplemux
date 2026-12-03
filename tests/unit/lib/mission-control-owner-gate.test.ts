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
import type { IMissionBinding, TMissionProducerEvent } from '@/types/mission-control';

// Rule 5 on the production path: `mc ask` / `mission events` -> applyMissionEventBatch (the events route's sender as
// the gate's sender, the fleet config read at call time, the party record read from disk) -> the REAL store. Each
// rule is run in warn mode (the item opens; the refusal it would make is returned) and in block mode (403, nothing
// written). Only the live-tab identity read and the workspace record are stood in for, as in owner-action.test.ts.

const live = vi.hoisted(() => ({ store: null as unknown, identities: new Map<string, Omit<IMissionBinding, 'generation'>>() }));
vi.mock('@/lib/mission-control-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mission-control-store')>();
  return { ...actual, getMissionControlStore: () => live.store };
});
vi.mock('@/lib/mission-control-runtime', () => ({
  resolveMissionTargetIdentity: vi.fn(async (_ws: string, tabId: string) => live.identities.get(tabId) ?? null),
}));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceById: vi.fn(async (id: string) => ({ id, orchestration: { enabled: true, orchestratorTabId: 'tab-orch' } })),
}));
vi.mock('@/lib/mission-question-config', () => ({ readQuestionMinVersion: vi.fn(async () => 1) }));
vi.mock('@/lib/attention-alerts', () => ({ alertOpenedAttention: vi.fn(async () => []) }));
vi.mock('@/lib/curator-service', () => ({ curatorOnMissionEvents: vi.fn() }));

import { MissionControlStore } from '@/lib/mission-control-store';
import { applyMissionEventBatch } from '@/lib/mission-control-events';
import { putValue } from '@/lib/fleet-config-http';
import { OWNER_CHAT_KEY, OWNER_GATE_MODE_KEY, type TOwnerGateMode } from '@/lib/mission-owner-gate';

const identityOf = (tabId: string): Omit<IMissionBinding, 'generation'> =>
  ({ tabId, providerId: 'claude', sessionId: `session-${tabId}`, runtimeGeneration: `launch-${tabId}` });
const admin: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };
const configAuthority = { isWorkspaceOrchestrator: async () => true, now: () => 1 };

const CHAT = { workspaceId: 'ws-a', tabId: 'tab-chat', identity: 'launch' };
const SEAT = { workspaceId: 'ws-a', tabId: 'tab-seat', identity: 'launch' };

let directory = '';
let home: ReturnType<typeof vi.spyOn>;
let store: MissionControlStore;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-mc-owner-gate-'));
  home = vi.spyOn(os, 'homedir').mockReturnValue(directory);
  delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
  store = new MissionControlStore(path.join(directory, 'mission.sqlite'));
  live.store = store;
  live.identities = new Map([['tab-orch', identityOf('tab-orch')]]);
  await putValue(admin, OWNER_CHAT_KEY, { value: 'ws-a/tab-chat' }, configAuthority);
});

afterEach(() => {
  store.close();
  home.mockRestore();
  fs.rmSync(directory, { recursive: true, force: true });
});

const setMode = (mode: TOwnerGateMode) => putValue(admin, OWNER_GATE_MODE_KEY, { value: mode }, configAuthority);
const base = (eventId: string, expectedRevision: number) => ({
  eventId, schemaVersion: 1 as const, workspaceId: 'ws-a', runId: 'run-a', expectedRevision, producerAt: 1_700_000_000_000, bindingGeneration: 1,
});
const startRun = () => applyMissionEventBatch('ws-a', [{ ...base('ev-start', 0), bindingGeneration: 0, type: 'run.started', payload: { objective: 'Pay merchant 1', tabId: 'tab-orch' } }],
  { tabId: 'tab-orch', identity: 'launch' });
const question = (itemId: string) => ({
  itemId, kind: 'question', title: 'Send the funding file?', context: 'The bank needs the file by noon.', storyIds: [],
  options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'run', canContinue: false,
});
const review = { humanNeed: 'decision', humanReason: 'Only the owner sends to the bank.', handling: 'The party could not decide it.', reviewerTabId: 'tab-orch' };
const open = (eventId: string, itemId: string, ownerItem?: unknown): TMissionProducerEvent => ({
  ...base(eventId, 0), type: 'attention.opened',
  payload: { ...question(itemId), humanReview: review, ...(ownerItem === undefined ? {} : { ownerItem }) },
} as unknown as TMissionProducerEvent);
const ask = (event: TMissionProducerEvent, sender: { workspaceId: string; tabId: string | null; identity?: string | null }) =>
  applyMissionEventBatch('ws-a', [event], sender.tabId ? { tabId: sender.tabId, identity: 'launch' } : null, { ownerGate: { sender } });
const itemOf = (itemId: string) => store.snapshot().items.find((item) => item.id === itemId);
const ownerRow = (itemId: string) => {
  const db = new Database(path.join(directory, 'mission.sqlite'), { readonly: true });
  try {
    return db.prepare('SELECT * FROM mission_owner_items WHERE item_id = ?').get(itemId) as Record<string, unknown> | undefined;
  } finally {
    db.close();
  }
};
const record = (name: string, last: string): string => {
  const file = path.join(directory, name);
  fs.writeFileSync(file, `# Party on ticket #4112\n\nSME: the rules page is silent.\n${last}\n`);
  return file;
};
const ACT = { kind: 'act', act: 'send-to-party', proof: 'ticket #4112 step 2 shows the bank reply', party: 'Banking Circle' };

describe('the owner gate on items for the owner (rule 5)', () => {
  it('the owner chat opens an act with its kind and proof: no finding, and the gate records it', async () => {
    await setMode('block');
    await startRun();
    const result = await ask(open('ev-1', 'item-1', ACT), CHAT);
    expect(result).not.toHaveProperty('ownerGate');
    expect(itemOf('item-1')).toMatchObject({ state: 'open' });
    expect(itemOf('item-1')).not.toHaveProperty('ownerItem');
    expect(ownerRow('item-1')).toMatchObject({
      kind: 'act', act: 'send-to-party', proof: ACT.proof, party: 'Banking Circle', party_key: 'banking circle',
      sender_workspace_id: 'ws-a', sender_tab_id: 'tab-chat', mode: 'block', findings_json: '[]', event_id: 'ev-1',
    });
  });

  it('the owner chat opens a question whose party record ends "needs the owner"', async () => {
    await setMode('block');
    await startRun();
    const file = record('party-4112.md', 'needs the owner: may we send the file today, yes or no?');
    await ask(open('ev-1', 'item-1', { kind: 'question', record: file }), CHAT);
    expect(itemOf('item-1')?.state).toBe('open');
    expect(ownerRow('item-1')).toMatchObject({ kind: 'question', record: file, act: null, proof: null });
  });

  describe.each(['warn', 'block'] as const)('in %s mode', (mode) => {
    beforeEach(async () => {
      await setMode(mode);
      await startRun();
    });

    const expectRule = async (event: TMissionProducerEvent, sender: typeof CHAT | typeof SEAT, rules: string[], itemId = 'item-1') => {
      if (mode === 'block') {
        const refused = ask(event, sender);
        await expect(refused).rejects.toMatchObject({
          status: 403, code: 'owner-gate-refused', message: expect.stringMatching(/^REFUSED item /),
          detail: { ownerGate: rules.map((rule) => expect.objectContaining({ rule, itemId, measured: expect.any(String), expected: expect.any(String) })) },
        });
        expect(itemOf(itemId)).toBeUndefined();
        expect(ownerRow(itemId)).toBeUndefined();
        return (await refused.catch((err: unknown) => err)) as { message: string; current?: { id: string } };
      }
      const result = await ask(event, sender);
      expect(result.ownerGate).toEqual(rules.map((rule) => expect.objectContaining({ rule, itemId, eventId: event.eventId })));
      expect(itemOf(itemId)?.state).toBe('open');
      expect(ownerRow(itemId)).toMatchObject({ mode: 'warn', findings_json: expect.stringContaining(rules[0]) });
      return { message: result.ownerGate!.map((f) => f.message).join('; ') };
    };

    it('sender: a seat that is not the owner chat; the refusal names the sender and the chat', async () => {
      const { message } = await expectRule(open('ev-1', 'item-1', ACT), SEAT, ['sender']);
      expect(message).toContain('sender tab-seat in ws-a (launch identity); expected the owner\'s chat tab-chat in ws-a');
    });

    it('sender: the admin token is no tab', async () => {
      const { message } = await expectRule(open('ev-1', 'item-1', ACT), { workspaceId: 'ws-a', tabId: null, identity: 'admin' } as unknown as typeof CHAT, ['sender']);
      expect(message).toContain('no tab (the request carried no tab credential)');
    });

    it('kind: an item with no kind is not classed', async () => {
      const { message } = await expectRule(open('ev-1', 'item-1'), CHAT, ['kind']);
      expect(message).toContain('the item is not classed (no ownerItem; expected ownerItem.kind act or question)');
    });

    it('act and proof: an act with neither its kind nor its proof', async () => {
      await expectRule(open('ev-1', 'item-1', { kind: 'act' }), CHAT, ['act', 'proof']);
    });

    it('record: a question with no record, and one whose record ends "Decision"', async () => {
      await expectRule(open('ev-1', 'item-1', { kind: 'question' }), CHAT, ['record']);
      const file = record('decided.md', 'Decision: send on Monday');
      const { message } = await expectRule(open('ev-2', 'item-2', { kind: 'question', record: file }), CHAT, ['record'], 'item-2');
      expect(message).toContain(`record ${file}: last line "Decision: send on Monday"`);
    });

    it('party: a second open item for the same outside party names the open one', async () => {
      await setMode('warn');
      await ask(open('ev-1', 'item-1', ACT), CHAT);
      await setMode(mode);
      const second = await expectRule(open('ev-2', 'item-2', { ...ACT, party: ' banking  circle ' }), CHAT, ['party'], 'item-2');
      expect(second.message).toContain('an item for this outside party is already open: item-1');
      if (mode === 'block') expect(second.current).toMatchObject({ id: 'item-1' });
    });

    it('every broken rule is named at once', async () => {
      await expectRule(open('ev-1', 'item-1', { kind: 'act', act: 'press' }), SEAT, ['sender', 'proof']);
    });

    it('a promotion from candidate to open is gated as an open is', async () => {
      await setMode('off');
      await ask({ ...base('ev-c', 0), type: 'attention.opened', payload: question('item-1') } as unknown as TMissionProducerEvent, SEAT);
      expect(itemOf('item-1')?.state).toBe('candidate');
      await setMode(mode);
      const promote = { ...base('ev-p', 1), type: 'attention.updated', payload: { ...question('item-1'), humanReview: review } } as unknown as TMissionProducerEvent;
      if (mode === 'block') {
        await expect(ask(promote, SEAT)).rejects.toMatchObject({ code: 'owner-gate-refused', detail: { ownerGate: [expect.objectContaining({ rule: 'sender' }), expect.objectContaining({ rule: 'kind' })] } });
        expect(itemOf('item-1')?.state).toBe('candidate');
      } else {
        const result = await ask(promote, SEAT);
        expect(result.ownerGate?.map((f) => f.rule)).toEqual(['sender', 'kind']);
        expect(itemOf('item-1')?.state).toBe('open');
      }
    });
  });

  it('a closed item frees its party: the next item for it opens', async () => {
    await setMode('block');
    await startRun();
    await ask(open('ev-1', 'item-1', ACT), CHAT);
    await applyMissionEventBatch('ws-a', [{ ...base('ev-x', 1), type: 'attention.cancelled', payload: { itemId: 'item-1', reason: 'sent outside MC' } }], null);
    await ask(open('ev-2', 'item-2', ACT), CHAT);
    expect(itemOf('item-2')?.state).toBe('open');
  });

  it('off: nothing is checked and nothing is recorded', async () => {
    await setMode('off');
    await startRun();
    const result = await ask(open('ev-1', 'item-1'), SEAT);
    expect(result).not.toHaveProperty('ownerGate');
    expect(itemOf('item-1')?.state).toBe('open');
    expect(ownerRow('item-1')).toBeUndefined();
  });

  it('unset mode reads warn: the seat\'s item opens and carries the refusal block mode would make', async () => {
    await startRun();
    const result = await ask(open('ev-1', 'item-1', ACT), SEAT);
    expect(result.ownerGate).toEqual([expect.objectContaining({ rule: 'sender' })]);
    expect(itemOf('item-1')?.state).toBe('open');
  });

  it('a candidate (no review) is not an item for the owner: never gated', async () => {
    await setMode('block');
    await startRun();
    const result = await ask({ ...base('ev-1', 0), type: 'attention.opened', payload: question('item-1') } as unknown as TMissionProducerEvent, SEAT);
    expect(result).not.toHaveProperty('ownerGate');
    expect(itemOf('item-1')?.state).toBe('candidate');
  });

  it('a server producer\'s own event (no gate asked) is not gated, even in block mode', async () => {
    await setMode('block');
    await startRun();
    await applyMissionEventBatch('ws-a', [open('ev-1', 'item-1')], null);
    expect(itemOf('item-1')?.state).toBe('open');
  });

  it('ownerItem is not a question field: the stored question does not hold it', async () => {
    await setMode('warn');
    await startRun();
    await ask(open('ev-1', 'item-1', ACT), CHAT);
    const db = new Database(path.join(directory, 'mission.sqlite'), { readonly: true });
    const row = db.prepare('SELECT question_json FROM attention_items WHERE id = ?').get('item-1') as { question_json: string };
    db.close();
    expect(JSON.parse(row.question_json)).not.toHaveProperty('ownerItem');
  });
});
