import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueueInState } from '@/lib/inbox-store';
import { renderInboxLine, InboxFieldError } from '@/lib/inbox-templates';
import { MissionCommentDelivery, type TCommentTargetState } from '@/lib/mission-comment-delivery';
import { MissionControlStore } from '@/lib/mission-control-store';
import type { IInboxItem, IInboxState } from '@/types/inbox';
import type { IMissionBinding, TMissionProducerEvent } from '@/types/mission-control';

const scratch: string[] = [];
afterEach(() => {
  for (const directory of scratch.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const binding: IMissionBinding = { tabId: 'tab-asker', providerId: 'claude', sessionId: 'session-1', generation: 1, runtimeGeneration: null };
const identity = { tabId: binding.tabId, providerId: binding.providerId, sessionId: binding.sessionId, runtimeGeneration: null };

const newStore = (): MissionControlStore => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'purplemux-comment-'));
  scratch.push(directory);
  const store = new MissionControlStore(path.join(directory, 'mission.sqlite'));
  const start: TMissionProducerEvent = {
    eventId: 'event-start', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
    producerAt: 1_700_000_000_000, bindingGeneration: 0, type: 'run.started', payload: { objective: 'Deliver', tabId: binding.tabId },
  };
  store.applyEvents([start], new Map([[start.eventId, identity]]));
  const opened: TMissionProducerEvent = {
    eventId: 'event-open', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
    producerAt: 1_700_000_000_100, bindingGeneration: 1, type: 'attention.opened',
    payload: {
      itemId: 'item-a', kind: 'question', title: 'Send the note to the bank', context: 'Context', storyIds: [],
      options: [{ id: 'yes', label: 'Yes' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
      humanReview: { humanNeed: 'decision', humanReason: 'Only the owner can send it.', handling: 'Checked.', reviewerTabId: binding.tabId },
    },
  };
  store.applyEvents([opened], new Map([[opened.eventId, { resolvedIdentity: identity, configuredOrchestratorTabId: binding.tabId }]]));
  return store;
};

const world = (store: MissionControlStore, live: Record<string, TCommentTargetState>, orchestrator: string | null = 'tab-orch') => {
  let inbox: IInboxState = { items: [] };
  let clock = Date.now();
  let seq = 0;
  const enqueue = vi.fn(async (request: Parameters<typeof enqueueInState>[1]) => {
    const result = enqueueInState(inbox, request, clock, () => `i-${++seq}`);
    inbox = result.state;
    return { item: result.item, created: result.created };
  });
  const delivery = new MissionCommentDelivery({
    thread: () => store.thread,
    now: () => clock,
    observe: async (_ws, tabId) => live[tabId] ?? 'not-live',
    orchestratorTabId: async () => orchestrator,
    enqueue: enqueue as never,
  });
  return {
    delivery,
    enqueue,
    items: () => inbox.items,
    setItem: (id: string, patch: Partial<IInboxItem>) => {
      inbox = { items: inbox.items.map((item) => (item.id === id ? { ...item, ...patch } : item)) };
    },
    map: () => new Map(inbox.items.map((item) => [item.id, item])),
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

const comment = (store: MissionControlStore, submissionId = 'o-1') =>
  store.addComment('item-a', { submissionId, text: 'Priya replied: approved', attachmentIds: [] }, 'owner', 'owner').comment;

describe('owner comment delivery (ADR-0051 §4)', () => {
  it('queues a pointer notice for the asking tab when it is live', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live', 'tab-orch': 'live' });
    const posted = comment(store);
    await w.delivery.handOff();
    expect(w.items()).toHaveLength(1);
    const [item] = w.items();
    expect(item).toMatchObject({ kind: 'mission', targetWorkspaceId: 'ws-a', targetTabId: 'tab-asker', dedupeKey: `mission:comment:${posted.id}` });
    expect(item.line).toContain(`purplemux mission thread ${posted.id} -w ws-a`);
    expect(item.line).not.toContain('Priya');
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'asker', tabId: 'tab-asker' });
    store.close();
  });

  it('goes to the orchestrator when the asking tab is gone', async () => {
    const store = newStore();
    const w = world(store, { 'tab-orch': 'live' });
    const posted = comment(store);
    await w.delivery.handOff();
    expect(w.items()[0].targetTabId).toBe('tab-orch');
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'orchestrator', tabId: 'tab-orch' });
    store.close();
  });

  it('holds the comment when no tab is live, and tries again after 60 s', async () => {
    const store = newStore();
    const live: Record<string, TCommentTargetState> = {};
    const w = world(store, live, null);
    const posted = comment(store);
    await w.delivery.handOff();
    expect(w.items()).toEqual([]);
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'no-live-target', route: null });

    live['tab-asker'] = 'live';
    w.advance(30_000);
    await w.delivery.handOff();
    expect(w.items()).toEqual([]);
    w.advance(30_000);
    await w.delivery.handOff();
    expect(w.items()).toHaveLength(1);
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'asker' });
    store.close();
  });

  it('treats a tab whose liveness is unknown as not live when it picks a target', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': { unknown: 'host-unreachable' }, 'tab-orch': 'live' });
    comment(store);
    await w.delivery.handOff();
    expect(w.items()[0].targetTabId).toBe('tab-orch');
    store.close();
  });

  it('settles the comment from the notice: delivered, or held with the inbox reason', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live' });
    const first = comment(store, 'o-1');
    const second = comment(store, 'o-2');
    await w.delivery.handOff();
    const [one, two] = w.items();
    w.delivery.sync(w.map());
    expect(store.thread.comment(first.id, false)?.delivery?.state).toBe('queued');
    w.setItem(one.id, { state: 'delivered', deliveredAt: 1_800_000_000_500 });
    w.setItem(two.id, { state: 'held', heldReason: 'refusal-budget' });
    w.delivery.sync(w.map());
    expect(store.thread.comment(first.id, false)?.delivery).toMatchObject({ state: 'delivered', deliveredAt: 1_800_000_000_500 });
    expect(store.thread.comment(second.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'refusal-budget' });
    store.close();
  });

  it('holds a comment whose notice is missing from the inbox', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live' });
    const posted = comment(store);
    await w.delivery.handOff();
    w.delivery.sync(new Map());
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'inbox-item-missing' });
    store.close();
  });

  it('preflight: types only a notice its comment waits on, for a live tab, and re-routes a tab that went away', async () => {
    const store = newStore();
    const live: Record<string, TCommentTargetState> = { 'tab-asker': 'live', 'tab-orch': 'live' };
    const w = world(store, live);
    const posted = comment(store);
    await w.delivery.handOff();
    const [item] = w.items();
    expect(await w.delivery.preflight(item)).toEqual({ ok: true });
    expect(await w.delivery.preflight({ ...item, id: 'i-other' })).toEqual({ ok: false, reason: 'mission-record-not-waiting' });

    live['tab-asker'] = { unknown: 'remote' };
    expect(await w.delivery.preflight(item)).toEqual({ ok: false, retry: true, reason: 'comment-target-unknown:remote' });

    live['tab-asker'] = 'not-live';
    expect(await w.delivery.preflight(item)).toEqual({ ok: false, reason: 'comment-target-not-live' });
    expect(store.thread.comment(posted.id, false)?.delivery?.state).toBe('pending');
    await w.delivery.handOff();
    expect(w.items().at(-1)?.targetTabId).toBe('tab-orch');
    store.close();
  });

  it('never delivers an agent comment', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live' });
    store.addComment('item-a', { submissionId: 'a-1', text: 'reply', attachmentIds: [] }, 'agent', 'ws-a/tab-asker');
    await w.delivery.handOff();
    expect(w.enqueue).not.toHaveBeenCalled();
    store.close();
  });
});

describe('the comment notice line (ADR-0012 grammar)', () => {
  it('carries only server-made fields', () => {
    const { line } = renderInboxLine('mission', {
      event: 'comment', commentId: '0f8fad5b-d9cb-469f-a165-70867728950e', workspaceId: 'ws-a', repliedAt: 1_800_000_000_000,
    });
    expect(line).toBe('[purplemux mission 0f8fad5b-d9cb-469f-a165-70867728950e] the owner replied on a Mission Control item at'
      + ' 2027-01-15T08:00:00Z — read the item and its whole thread: purplemux mission thread 0f8fad5b-d9cb-469f-a165-70867728950e -w ws-a');
  });

  it('refuses a comment id that is not server-made', () => {
    expect(() => renderInboxLine('mission', { event: 'comment', commentId: 'question-1; rm -rf', workspaceId: 'ws-a', repliedAt: 1 }))
      .toThrowError(InboxFieldError);
  });
});
