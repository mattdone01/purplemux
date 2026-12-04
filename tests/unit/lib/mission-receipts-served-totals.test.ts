import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

import { MissionControlStore, type IMissionCallerTab } from '@/lib/mission-control-store';
import type { ICaller } from '@/lib/caller';
import type { IMissionReceiverView } from '@/lib/mission-receipts';
import type { IMissionBinding, IMissionQuestion, TMissionProducerEvent } from '@/types/mission-control';

// mc-receipts R8 review r1 on the real store: the slim owner snapshot never cuts a not-done answer of a live workspace
// (F4), and it serves the orphaned answers' totals per workspace, so the fold line counts every one of them (F1).

const T0 = Date.UTC(2026, 11, 3, 22, 0, 0);
const MIN = 60_000;
const binding: IMissionBinding = { tabId: 'tab-orch', providerId: 'claude', sessionId: 'session-1', generation: 1, runtimeGeneration: 'launch-1' };
const identity = { tabId: binding.tabId, providerId: binding.providerId, sessionId: binding.sessionId, runtimeGeneration: binding.runtimeGeneration };
const reviewAuthority = { resolvedIdentity: identity, configuredOrchestratorTabId: binding.tabId };
const ORCH: IMissionCallerTab = { tabId: 'tab-orch', identity: 'launch', tabName: 'Orchestrator' };
const question: IMissionQuestion = {
  kind: 'question', title: 'Choose a rollout', context: 'The migration needs one rollout strategy.', storyIds: [],
  options: [{ id: 'gradual', label: 'Gradual' }, { id: 'direct', label: 'Direct' }],
  recommendation: 'gradual', blockingScope: 'story', canContinue: true,
};
const humanReview = { humanNeed: 'decision' as const, humanReason: 'Only the owner chooses.', handling: 'Checked the plan.', reviewerTabId: binding.tabId };

let directory = '';
let store: MissionControlStore;
const started = new Set<string>();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-mc-served-totals-'));
  vi.spyOn(os, 'homedir').mockReturnValue(directory);
  store = new MissionControlStore(path.join(directory, 'mission.sqlite'));
  started.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

const envelope = (workspaceId: string, eventId: string, expectedRevision: number, bindingGeneration = 1) => ({
  eventId, schemaVersion: 1 as const, workspaceId, runId: `run-${workspaceId}`, expectedRevision, producerAt: Date.now(), bindingGeneration,
});
const as = (events: TMissionProducerEvent[]) =>
  store.applyEvents(events, new Map(events.map((event) => [event.eventId, { resolvedIdentity: null, configuredOrchestratorTabId: null, caller: ORCH }])));

/** An owner answer to a new item in `workspaceId`, one minute after the clock; the item is answered at revision 2. */
const answer = (workspaceId: string, itemId: string): string => {
  if (!started.has(workspaceId)) {
    const start: TMissionProducerEvent = { ...envelope(workspaceId, `ev-start-${workspaceId}`, 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: binding.tabId } };
    store.applyEvents([start], new Map([[start.eventId, identity]]));
    started.add(workspaceId);
  }
  vi.setSystemTime(Date.now() + MIN);
  const open: TMissionProducerEvent = { ...envelope(workspaceId, `ev-open-${itemId}`, 0), type: 'attention.opened', payload: { itemId, ...question, humanReview } };
  store.applyEvents([open], new Map([[open.eventId, reviewAuthority]]));
  return store.submitAnswer(itemId, { submissionId: `sub-${itemId}`, expectedRevision: 1, optionIds: ['gradual'], text: '', actionCompleted: false }, 'user').answer.id;
};
const acknowledge = (workspaceId: string, answerId: string) =>
  as([{ ...envelope(workspaceId, `ack-${answerId}`, 2), type: 'answer.acknowledged', payload: { answerId, receipt: 'received' } }]);
/** Answer, acknowledge and resolve: a done item. */
const done = (workspaceId: string, itemId: string) => {
  acknowledge(workspaceId, answer(workspaceId, itemId));
  as([{ ...envelope(workspaceId, `resolve-${itemId}`, 2), type: 'attention.resolved', payload: { itemId, resolution: 'Done.' } }]);
};
const listing = (...listed: string[]): IMissionReceiverView => ({ listed: new Set(listed), orchestratorOf: () => null, isLive: () => true });
const ownerSnapshot = (receivers: IMissionReceiverView | null) => store.snapshot([], undefined, { closedLimit: 20, receivers });
const servedIds = (receivers: IMissionReceiverView | null) => new Set(ownerSnapshot(receivers).items.map((item) => item.id));

describe('F4: the slim owner snapshot never cuts a not-done answer of a live workspace', () => {
  it('25 received, not done answers older than 30 newer done items: all 25 served', () => {
    const notDone = Array.from({ length: 25 }, (_, index) => `item-received-${index}`);
    for (const itemId of notDone) acknowledge('ws-live', answer('ws-live', itemId));
    const doneItems = Array.from({ length: 30 }, (_, index) => `item-done-${index}`);
    for (const itemId of doneItems) {
      done('ws-live', itemId);
    }
    const served = servedIds(listing('ws-live'));
    expect(notDone.filter((itemId) => !served.has(itemId))).toEqual([]);
    // The cap still holds for the done items: the newest 20 of the 30.
    expect(doneItems.filter((itemId) => served.has(itemId))).toEqual(doneItems.slice(10));
    expect(ownerSnapshot(listing('ws-live')).receivedNotDoneTotal).toBe(25);
  });

  it('a pinned not-done answer is served; a resolved item and an orphaned answer still count toward the cap', () => {
    const pinnedAnswer = answer('ws-live', 'item-pinned');
    acknowledge('ws-live', pinnedAnswer);
    as([{ ...envelope('ws-live', 'pin-1', 2), type: 'answer.pinned', payload: { answerId: pinnedAnswer, until: Date.now() + 86_400_000, tool: 'release-tool' } }]);
    answer('ws-gone', 'item-orphan-old');
    done('ws-live', 'item-resolved-old');
    for (let index = 0; index < 20; index += 1) {
      done('ws-live', `item-done-${index}`);
    }
    const served = servedIds(listing('ws-live'));
    expect(served.has('item-pinned')).toBe(true);
    // 20 newer done items fill the cap: the older orphaned answer and the older resolved item are cut.
    expect(served.has('item-orphan-old')).toBe(false);
    expect(served.has('item-resolved-old')).toBe(false);
  });

  it('with the listing unknown (listed null), no answer is orphaned and none is cut', () => {
    answer('ws-gone', 'item-a');
    for (let index = 0; index < 20; index += 1) {
      done('ws-live', `item-done-${index}`);
    }
    const unknown: IMissionReceiverView = { listed: null, orchestratorOf: () => null, isLive: () => true };
    expect(servedIds(unknown).has('item-a')).toBe(true);
    expect(ownerSnapshot(unknown)).toMatchObject({ orphanedTotal: 0, orphanedByWorkspace: [] });
  });
});

describe('F1: the owner snapshot serves the orphaned answers per workspace, from the whole store', () => {
  const GONE = { 'ws-zOfVyu': 79, 'ws-ldhziO': 46, 'ws-lxdAlh': 38, 'ws-L7eUOX': 37, 'ws-2x5at2': 4, 'ws-o9gb_Q': 1 };

  it('205 orphaned answers over 6 deleted workspaces behind 20 newer done items: 0 served, totals 205 and 6', () => {
    for (const [workspaceId, count] of Object.entries(GONE)) {
      for (let index = 0; index < count; index += 1) answer(workspaceId, `item-${workspaceId}-${index}`);
    }
    for (let index = 0; index < 20; index += 1) {
      done('ws-live', `item-done-${index}`);
    }
    const snapshot = ownerSnapshot(listing('ws-live'));
    expect(snapshot.items.filter((item) => item.workspaceId !== 'ws-live')).toEqual([]);
    expect(snapshot.orphanedTotal).toBe(205);
    // Code-unit order: an upper-case letter sorts before every lower-case one, and a digit before both.
    expect(snapshot.orphanedByWorkspace).toEqual([
      { workspaceId: 'ws-2x5at2', count: 4 },
      { workspaceId: 'ws-L7eUOX', count: 37 },
      { workspaceId: 'ws-ldhziO', count: 46 },
      { workspaceId: 'ws-lxdAlh', count: 38 },
      { workspaceId: 'ws-o9gb_Q', count: 1 },
      { workspaceId: 'ws-zOfVyu', count: 79 },
    ]);
  });

  it('no orphaned answer: an empty list and a zero total', () => {
    answer('ws-live', 'item-a');
    expect(ownerSnapshot(listing('ws-live'))).toMatchObject({ orphanedTotal: 0, orphanedByWorkspace: [] });
  });
});

describe('R8c: the fleet totals the owner-chat holder reads (orphanedTotals)', () => {
  it('count every orphaned answer in the store, equal to the owner snapshot; a live workspace\'s own snapshot counts 0', () => {
    for (const [workspaceId, count] of Object.entries({ 'ws-gone-a': 3, 'ws-gone-b': 2 })) {
      for (let index = 0; index < count; index += 1) answer(workspaceId, `item-${workspaceId}-${index}`);
    }
    answer('ws-live', 'item-live');
    const view = listing('ws-live');
    const fleet = store.orphanedTotals(Date.now(), view);
    expect(fleet).toEqual({ orphanedTotal: 5, orphanedByWorkspace: [{ workspaceId: 'ws-gone-a', count: 3 }, { workspaceId: 'ws-gone-b', count: 2 }] });
    expect(fleet).toEqual({ orphanedTotal: ownerSnapshot(view).orphanedTotal, orphanedByWorkspace: ownerSnapshot(view).orphanedByWorkspace });
    // The CLI snapshot reads one live workspace: before R8c, this 0 was all any caller saw.
    expect(store.snapshot([], 'ws-live', { receivers: view })).toMatchObject({ orphanedTotal: 0, orphanedByWorkspace: [] });
  });

  it('a done answer of a deleted workspace is not orphaned; with the listing unknown, none is', () => {
    done('ws-gone-a', 'item-done');
    answer('ws-gone-a', 'item-open');
    expect(store.orphanedTotals(Date.now(), listing('ws-live'))).toEqual({ orphanedTotal: 1, orphanedByWorkspace: [{ workspaceId: 'ws-gone-a', count: 1 }] });
    expect(store.orphanedTotals(Date.now(), { listed: null, orchestratorOf: () => null, isLive: () => true })).toEqual({ orphanedTotal: 0, orphanedByWorkspace: [] });
  });
});

describe('C1: a missing workspaces.json is an unknown read, never "every workspace is gone"', () => {
  const view = async () => {
    vi.resetModules();
    const { buildReceiverView } = await import('@/lib/mission-receivers');
    const { readWorkspacesStrict } = await import('@/lib/workspace-store');
    return buildReceiverView({
      workspaces: async () => (await readWorkspacesStrict()).workspaces,
      layoutTabs: async () => [],
      status: () => undefined,
    });
  };
  const writeListing = (...ids: string[]) =>
    fs.writeFileSync(path.join(directory, '.purplemux', 'workspaces.json'), JSON.stringify({ workspaces: ids.map((id) => ({ id, name: id })) }));

  beforeEach(() => fs.mkdirSync(path.join(directory, '.purplemux'), { recursive: true }));

  it('file absent: listed is null, so no answer is orphaned and the close paths read the listing as unknown', async () => {
    answer('ws-a', 'item-a');
    const receivers = await view();
    expect(receivers.listed).toBeNull();
    expect(ownerSnapshot(receivers).answers[0].receipt?.state).not.toBe('orphaned');
    expect(ownerSnapshot(receivers).orphanedTotal).toBe(0);
    const { readListedWorkspaceIds } = await import('@/lib/mission-receivers');
    await expect(readListedWorkspaceIds()).rejects.toThrow(/Workspace registry unavailable/);
  });

  // R8 review r2, L2: each close path reads the listing strictly, so an absent file refuses, never "every workspace
  // is gone". The real deps of each path, on a temp HOME.
  it('file absent: the close file\'s real deps reject the listing read', async () => {
    vi.resetModules();
    const { defaultCloseFileDeps } = await import('@/lib/mission-close-files');
    await expect(defaultCloseFileDeps(() => store).listedWorkspaces()).rejects.toThrow(/Workspace registry unavailable/);
  });

  it('file absent: close-deleted\'s real deps answer 503 for the list and the close, and close nothing', async () => {
    answer('ws-a', 'item-a');
    vi.resetModules();
    const { closeDeletedDeps } = await import('@/pages/api/cli/mission-control/close-deleted');
    const { answerCloseDeleted, answerCloseDeletedList } = await import('@/lib/mission-close-deleted-http');
    const admin = {
      scope: { type: 'admin' }, workspaceId: null, tabId: null, tabName: null, verified: true, identity: 'launch', admin: true,
    } as unknown as ICaller;
    const list = await answerCloseDeletedList(closeDeletedDeps(), admin, { workspaceId: 'ws-a' });
    const close = await answerCloseDeleted(closeDeletedDeps(), admin, { workspaceId: 'ws-a', record: 'An invented record.' });
    for (const refused of [list, close]) {
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ code: 'storage-unavailable' });
    }
    expect(fs.existsSync(path.join(directory, '.purplemux', 'workspaces.json'))).toBe(false);
  });

  it('file present without the workspace: its answer is orphaned; with it: not', async () => {
    answer('ws-a', 'item-a');
    writeListing('ws-b');
    expect(ownerSnapshot(await view()).answers[0].receipt?.state).toBe('orphaned');
    writeListing('ws-a', 'ws-b');
    expect(ownerSnapshot(await view()).answers[0].receipt?.state).not.toBe('orphaned');
    const { readListedWorkspaceIds } = await import('@/lib/mission-receivers');
    await expect(readListedWorkspaceIds()).resolves.toEqual(['ws-a', 'ws-b']);
  });
});
