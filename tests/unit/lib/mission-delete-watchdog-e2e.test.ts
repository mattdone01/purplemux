import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IEnqueueRequest } from '@/lib/inbox-store';
import type { MissionControlStore } from '@/lib/mission-control-store';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IInboxItem } from '@/types/inbox';
import type { TMissionProducerEvent } from '@/types/mission-control';

// mc-receipts R2b r2 finding 1, end to end: a real `deleteWorkspace` writes the G3 record, then one real receipt
// watchdog pass reads it. Only a delete the owner confirmed in the dialog (`closeMissionWork: true`) lets the watchdog
// close the workspace's items; an implicit delete leaves them answered and orphaned, with one orphaned line. Every row
// here is invented.

const mockHome = vi.hoisted(() => ({ value: '' }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', () => ({
  createSession: vi.fn(async () => {}),
  assertLocalSessionsKnown: vi.fn(async () => {}),
  hasSession: vi.fn(async () => true),
  killSession: vi.fn(async () => ({ reaper: 'linux', envMarker: 'present', killed: [], survivors: [] })),
  assertRemoteHostsAnswer: vi.fn(async () => {}),
  listSessions: vi.fn(async (): Promise<string[]> => []),
  resolveExistingDir: vi.fn(async (cwd?: string) => cwd),
  sendKeys: vi.fn(async () => {}),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/providers/claude', () => ({ claudeProvider: {} }));

const g = globalThis as Record<string, unknown>;
const ownerChat: TRoleResolution = {
  role: 'owner-chat', status: 'held', holder: { workspaceId: 'ws-oc', workspaceName: 'Owner chat', tabId: 'tab-oc', tabName: 'Owner', live: true }, source: 'test',
};
const scrumMaster: TRoleResolution = {
  role: 'scrum-master', status: 'held', holder: { workspaceId: 'ws-sm', workspaceName: 'Scrum Master', tabId: 'tab-sm', tabName: 'SM', live: true }, source: 'test',
};

let mc: MissionControlStore;
let lines: Array<IEnqueueRequest<'mission'>>;

beforeEach(async () => {
  vi.resetModules();
  delete g.__ptMissionControlStore;
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-delete-watchdog-'));
  mc = (await import('@/lib/mission-control-store')).getMissionControlStore();
  lines = [];
});

afterEach(async () => {
  mc.close();
  delete g.__ptMissionControlStore;
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

const identity = { tabId: 'tab-orch', providerId: 'claude' as const, sessionId: 's-1', runtimeGeneration: 'l-1' };
const ORCH = { tabId: 'tab-orch', identity: 'launch', tabName: 'Orchestrator' };

/** A workspace with a run and one owner answer per item id; `pinned` acknowledges and pins the first. */
const seedWorkspace = async (name: string, itemIds: string[], pinned = false): Promise<string> => {
  const workspaces = await import('@/lib/workspace-store');
  const dir = path.join(mockHome.value, `proj-${name}`);
  await fs.mkdir(dir);
  const ws = await workspaces.createWorkspace(dir, name);
  const env = (eventId: string, expectedRevision: number, bindingGeneration = 1) =>
    ({ eventId, schemaVersion: 1 as const, workspaceId: ws.id, runId: `run-${name}`, expectedRevision, producerAt: Date.now(), bindingGeneration });
  mc.applyEvents([{ ...env(`ev-start-${name}`, 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: 'tab-orch' } }], new Map([[`ev-start-${name}`, identity]]));
  for (const itemId of itemIds) {
    mc.applyEvents([{
      ...env(`ev-open-${itemId}`, 0), type: 'attention.opened',
      payload: {
        itemId, kind: 'question', title: `Invented ${itemId}`, context: 'Invented.', storyIds: [],
        options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
        humanReview: { humanNeed: 'decision', humanReason: 'Only the owner chooses.', handling: 'Checked.', reviewerTabId: 'tab-orch' },
      },
    }], new Map([[`ev-open-${itemId}`, { resolvedIdentity: identity, configuredOrchestratorTabId: 'tab-orch' }]]));
    mc.submitAnswer(itemId, { submissionId: `sub-${itemId}`, expectedRevision: 1, optionIds: ['yes'], text: '', actionCompleted: false }, 'user');
  }
  if (pinned) {
    const answerId = mc.attentionItem(itemIds[0])?.answerId as string;
    const events: TMissionProducerEvent[] = [
      { ...env('ev-pin-ack', 2), type: 'answer.acknowledged', payload: { answerId, receipt: 'received; held under a pin' } },
    ];
    mc.applyEvents(events, new Map(events.map((event) => [event.eventId, { resolvedIdentity: null, configuredOrchestratorTabId: null, caller: ORCH }])));
    const pin: TMissionProducerEvent[] = [{
      ...env('ev-pin', 2), type: 'answer.pinned', payload: { answerId, until: Date.now() + 7 * 86_400_000, tool: 'invented-tool', reason: 'waits for the invented release' },
    }];
    mc.applyEvents(pin, new Map(pin.map((event) => [event.eventId, { resolvedIdentity: null, configuredOrchestratorTabId: null, caller: ORCH }])));
  }
  return ws.id;
};

/** One receipt watchdog pass over the real stores: the workspace store's strict read, G3's records, the real Mission Control. */
const watchdogPass = async (): Promise<void> => {
  const { MissionReceiptWatchdog } = await import('@/lib/mission-receipt-watchdog');
  const { readWorkspaceIdsStrict } = await import('@/lib/workspace-store');
  const { readWorkspaceDeletionsStrict } = await import('@/lib/workspace-deletions');
  const watchdog = new MissionReceiptWatchdog({
    now: () => Date.now(),
    store: () => mc,
    switches: async () => ({ enabled: true, phoneFallback: true }),
    receivers: async () => ({ listed: new Set(await readWorkspaceIdsStrict()), orchestratorOf: () => null, isLive: () => false }),
    role: async (role) => (role === 'owner-chat' ? ownerChat : scrumMaster),
    enqueue: async (request) => {
      lines.push(request);
      return { item: { id: `inbox-${lines.length}` } as IInboxItem, created: true };
    },
    inboxItems: async () => [],
    push: async () => {},
    workspaceName: async () => null,
    deletions: readWorkspaceDeletionsStrict,
    setInterval: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearInterval: () => {},
  });
  await watchdog.tick();
};

const itemRow = (itemId: string) => {
  const raw = new Database(path.join(mockHome.value, '.purplemux', 'mission-control.sqlite'), { readonly: true });
  const row = raw.prepare('SELECT revision, state, updated_at, resolution, answer_id FROM attention_items WHERE id = ?').get(itemId);
  const changes = raw.prepare('SELECT revision, changes_json, at FROM mission_item_changes WHERE item_id = ?').all(itemId);
  const marks = raw.prepare('SELECT kind, closed_as, at FROM mission_answer_marks WHERE item_id = ? ORDER BY at, kind').all(itemId);
  raw.close();
  return { row, changes, marks };
};

describe('an implicit delete and the next watchdog pass (R2b r2 #1)', () => {
  it('leaves the items answered and orphaned, the run open, and types one orphaned line', async () => {
    const wsId = await seedWorkspace('Invented-Implicit', ['imp-1', 'imp-2']);
    const workspaces = await import('@/lib/workspace-store');
    expect(await workspaces.deleteWorkspace(wsId)).toBe(true);
    const { readWorkspaceDeletionsStrict } = await import('@/lib/workspace-deletions');
    expect(await readWorkspaceDeletionsStrict()).toEqual([{ id: wsId, name: 'Invented-Implicit', deletedAt: expect.any(Number), recordedBy: 'delete' }]);
    await watchdogPass();
    await watchdogPass();
    expect([mc.attentionItem('imp-1')?.state, mc.attentionItem('imp-2')?.state]).toEqual(['answered', 'answered']);
    expect(mc.snapshot().runs.find((run) => run.workspaceId === wsId)?.state).not.toBe('cancelled');
    const gone = { listed: new Set<string>(), orchestratorOf: () => null, isLive: () => false };
    expect(mc.watchAnswers(Date.now(), gone).filter((answer) => answer.workspaceId === wsId).map((answer) => answer.receipt.state)).toEqual(['orphaned', 'orphaned']);
    expect(lines.filter((line) => line.dedupeKey.startsWith('mission:orphaned:'))).toEqual([expect.objectContaining({
      targetTabId: 'tab-oc', dedupeKey: `mission:orphaned:${wsId}`, fields: expect.objectContaining({ event: 'orphaned', workspaceId: wsId, count: 2, noReceipt: 2 }),
    })]);
    expect(lines.filter((line) => line.dedupeKey.startsWith('mission:ws-deleted:'))).toEqual([]);
  });

  it('a pinned owner item in an implicitly deleted workspace keeps its row, revision, updated_at, marks and change rows', async () => {
    const wsId = await seedWorkspace('Invented-Pinned', ['prod-standing-yes-7d-1204', 'pin-other'], true);
    const before = itemRow('prod-standing-yes-7d-1204');
    expect(before.row).toMatchObject({ state: 'answered' });
    const workspaces = await import('@/lib/workspace-store');
    expect(await workspaces.deleteWorkspace(wsId)).toBe(true);
    await watchdogPass();
    await watchdogPass();
    expect(itemRow('prod-standing-yes-7d-1204')).toEqual(before);
    expect(mc.attentionItem('pin-other')?.state).toBe('answered');
  });
});

describe('a confirmed delete whose close failed, and the next watchdog pass (R2b r2 #1)', () => {
  it('the record carries the confirmation, and the pass closes the items and the run', async () => {
    const wsId = await seedWorkspace('Invented-Confirmed', ['conf-1']);
    // The delete's own close fails once: the store is busy.
    const spy = vi.spyOn(mc, 'closeDeletedWorkspace').mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    const workspaces = await import('@/lib/workspace-store');
    expect(await workspaces.deleteWorkspace(wsId, { closeMissionWork: true })).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(mc.attentionItem('conf-1')?.state).toBe('answered');
    const { readWorkspaceDeletionsStrict } = await import('@/lib/workspace-deletions');
    expect(await readWorkspaceDeletionsStrict()).toEqual([{
      id: wsId, name: 'Invented-Confirmed', deletedAt: expect.any(Number), recordedBy: 'delete', closeMissionWork: true,
    }]);
    await watchdogPass();
    expect(mc.attentionItem('conf-1')).toMatchObject({ state: 'cancelled', resolution: expect.stringMatching(/^Workspace Invented-Confirmed deleted .+ AEDT by the owner$/) });
    expect(mc.snapshot().runs.find((run) => run.workspaceId === wsId)?.state).toBe('cancelled');
    expect(lines.map((line) => line.dedupeKey)).toContain(`mission:ws-deleted:${wsId}`);
    expect(lines.filter((line) => line.dedupeKey.startsWith('mission:orphaned:'))).toEqual([]);
  });
});
