import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MissionControlStore } from '@/lib/mission-control-store';
import type { TMissionClosedAs } from '@/types/mission-control';

// R8 follow-up: an answered item that close-deleted or a workspace delete closed reads state `cancelled`, which alone
// misstates it (the owner did answer). The store serves the close on the item and the history row as `closedAs`: the
// closed mark of the item's current answer, else the item's own close; null while the item is open or has no answer.
// Real stores; every row here is invented.

const mockHome = vi.hoisted(() => ({ value: '' }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));

const g = globalThis as Record<string, unknown>;
let mc: MissionControlStore;

beforeEach(async () => {
  started = false;
  vi.resetModules();
  delete g.__ptMissionControlStore;
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-closed-as-'));
  mc = (await import('@/lib/mission-control-store')).getMissionControlStore();
});

afterEach(async () => {
  mc.close();
  delete g.__ptMissionControlStore;
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

const identity = { tabId: 'tab-orch', providerId: 'claude' as const, sessionId: 's-1', runtimeGeneration: 'l-1' };
const WS = 'ws-invented';
const env = (eventId: string, expectedRevision: number, bindingGeneration = 1) =>
  ({ eventId, schemaVersion: 1 as const, workspaceId: WS, runId: 'run-invented', expectedRevision, producerAt: Date.now(), bindingGeneration });

let started = false;

/** One more question in the run; `extra` adds payload fields (a class, a default, a follow-up link). */
const open = (itemId: string, extra: Record<string, unknown> = {}): void => {
  if (!started) {
    mc.applyEvents([{ ...env('ev-start', 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: 'tab-orch' } }], new Map([['ev-start', identity]]));
    started = true;
  }
  mc.applyEvents([{
    ...env(`ev-open-${itemId}`, 0), type: 'attention.opened',
    payload: {
      itemId, kind: 'question', title: `Invented ${itemId}`, context: 'Invented.', storyIds: [],
      options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
      humanReview: { humanNeed: 'decision', humanReason: 'Only the owner chooses.', handling: 'Checked.', reviewerTabId: 'tab-orch' },
      ...extra,
    },
  } as Parameters<MissionControlStore['applyEvents']>[0][number]], new Map([[`ev-open-${itemId}`, { resolvedIdentity: identity, configuredOrchestratorTabId: 'tab-orch' }]]));
};

const answer = (itemId: string): void => {
  const expectedRevision = mc.attentionItem(itemId)?.revision as number;
  mc.submitAnswer(itemId, { submissionId: `sub-${itemId}`, expectedRevision, optionIds: ['yes'], text: '', actionCompleted: false }, 'user');
};

/** A run with one item per id; each item in `answered` holds one owner answer. */
const seed = (itemIds: string[], answered: string[]): void => {
  for (const itemId of itemIds) {
    open(itemId);
    if (answered.includes(itemId)) answer(itemId);
  }
};

const closeDeleted = (closedAs: 'record' | 'workspace-deleted', itemIds: string[]): void => {
  mc.closeDeletedWorkspace({
    workspaceId: WS, name: 'Invented', closedAs, record: 'Invented record: the work moved to another workspace',
    closer: { tabId: 'tab-desk', identity: 'owner-chat' }, itemIds, at: Date.now(),
  });
};

/**
 * Every face the store serves an item on: the item read, the snapshot (whole and workspace-scoped), the item detail and
 * the history row.
 */
const served = (itemId: string): Array<{ face: string; state: string | undefined; closedAs: TMissionClosedAs | null | undefined }> => {
  const item = mc.attentionItem(itemId);
  const fromSnapshot = mc.snapshot().items.find((candidate) => candidate.id === itemId);
  const fromScoped = mc.snapshot([], WS).items.find((candidate) => candidate.id === itemId);
  const detail = mc.itemDetail(itemId, false);
  const row = mc.thread.history({ q: '', state: 'all', workspaceId: null, before: null, limit: 50 }, () => null).rows.find((candidate) => candidate.id === itemId);
  return [
    { face: 'item', state: item?.state, closedAs: item?.closedAs },
    { face: 'snapshot', state: fromSnapshot?.state, closedAs: fromSnapshot?.closedAs },
    { face: 'workspace snapshot', state: fromScoped?.state, closedAs: fromScoped?.closedAs },
    { face: 'detail', state: detail?.item.state, closedAs: detail?.item.closedAs },
    { face: 'history', state: row?.state, closedAs: row?.closedAs },
  ];
};

const everywhere = (state: string, closedAs: TMissionClosedAs | null) => ['item', 'snapshot', 'workspace snapshot', 'detail', 'history']
  .map((face) => ({ face, state, closedAs }));

describe('closedAs on the item and the history row (R8 follow-up)', () => {
  it('an answered item that close-deleted closed with a record reads cancelled and closedAs record', () => {
    seed(['rec-1'], ['rec-1']);
    closeDeleted('record', ['rec-1']);
    expect(served('rec-1')).toEqual(everywhere('cancelled', 'record'));
  });

  it('an answered item that a workspace delete closed reads closedAs workspace-deleted', () => {
    seed(['del-1'], ['del-1']);
    closeDeleted('workspace-deleted', ['del-1']);
    expect(served('del-1')).toEqual(everywhere('cancelled', 'workspace-deleted'));
  });

  it('an open question the same close cancelled has no answer, so it has no closedAs', () => {
    seed(['ans-1', 'opn-1'], ['ans-1']);
    closeDeleted('record', ['ans-1', 'opn-1']);
    expect(served('opn-1')).toEqual(everywhere('cancelled', null));
    expect(served('ans-1')).toEqual(everywhere('cancelled', 'record'));
  });

  it('an answered item the agent cancelled reads closedAs cancelled', () => {
    seed(['can-1'], ['can-1']);
    const revision = mc.attentionItem('can-1')?.revision as number;
    mc.applyEvents([{ ...env('ev-cancel-can-1', revision), type: 'attention.cancelled', payload: { itemId: 'can-1', reason: 'Invented: done elsewhere' } }]);
    expect(served('can-1')).toEqual(everywhere('cancelled', 'cancelled'));
  });

  it('an answered item the agent resolved reads closedAs resolved', () => {
    seed(['res-1'], ['res-1']);
    const revision = mc.attentionItem('res-1')?.revision as number;
    const answerId = mc.attentionItem('res-1')?.answerId as string;
    mc.applyEvents([{ ...env('ev-ack-res-1', revision), type: 'answer.acknowledged', payload: { answerId } }]);
    mc.applyEvents([{ ...env('ev-resolve-res-1', revision), type: 'attention.resolved', payload: { itemId: 'res-1', resolution: 'Invented: shipped' } }]);
    expect(served('res-1')).toEqual(everywhere('resolved', 'resolved'));
  });

  it('an answered item that a close file closed reads closedAs record', () => {
    seed(['fil-1'], ['fil-1']);
    const answerId = mc.attentionItem('fil-1')?.answerId as string;
    const outcome = mc.applyCloseRow(
      { id: 'invented-close-1', closedBy: { role: 'owner-chat', workspaceId: 'ws-oc', tabId: 'tab-oc', name: 'Invented owner chat' }, source: 'invented source' },
      { row: 1, itemId: 'fil-1', workspaceId: WS, answerId, record: 'Invented record: the tab closed' }, Date.now(), new Set(),
    );
    expect(outcome.outcome).toBe('closed');
    expect(served('fil-1')).toEqual(everywhere('cancelled', 'record'));
  });

  it('a followedBy link says how the newer item closed after its answer, on the item read and both snapshots', () => {
    seed(['old-1'], ['old-1']);
    open('new-1', { followsUp: 'old-1' });
    const followedBy = () => [
      mc.attentionItem('old-1')?.followedBy,
      mc.snapshot().items.find((candidate) => candidate.id === 'old-1')?.followedBy,
      mc.snapshot([], WS).items.find((candidate) => candidate.id === 'old-1')?.followedBy,
      mc.itemDetail('old-1', false)?.item.followedBy,
    ];
    expect(followedBy()).toEqual(Array(4).fill({ itemId: 'new-1', title: 'Invented new-1', state: 'open', closedAs: null }));
    answer('new-1');
    closeDeleted('workspace-deleted', ['new-1']);
    expect(followedBy()).toEqual(Array(4).fill({ itemId: 'new-1', title: 'Invented new-1', state: 'cancelled', closedAs: 'workspace-deleted' }));
  });

  it('an autoAnswered row says how the item closed after the rule answered it (itemClosedAs)', () => {
    open('auto-1', { class: 'bookkeeping', defaultOptionId: 'yes' });
    // The rule answers an item only after its window (30 minutes here) since the item's last revision.
    mc.submitSystemAnswer('auto-1', 1, { minutes: 30, version: 1 }, Date.now() + 31 * 60_000);
    const row = (workspaceId?: string) => mc.snapshot([], workspaceId).autoAnswered?.find((entry) => entry.itemId === 'auto-1');
    expect([row(), row(WS)].map((entry) => [entry?.itemState, entry?.itemClosedAs])).toEqual([['answered', null], ['answered', null]]);
    closeDeleted('record', ['auto-1']);
    expect([row(), row(WS)].map((entry) => [entry?.itemState, entry?.itemClosedAs])).toEqual([['cancelled', 'record'], ['cancelled', 'record']]);
  });

  it('an open item and an answered item that is not closed have no closedAs', () => {
    seed(['opn-2', 'ans-2'], ['ans-2']);
    expect(served('opn-2')).toEqual(everywhere('open', null));
    expect(served('ans-2')).toEqual(everywhere('answered', null));
  });
});
