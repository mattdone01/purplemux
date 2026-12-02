import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { dropForTabInState, enqueueInState, withdrawInState } from '@/lib/inbox-store';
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
  let enqueueFails = false;
  const enqueue = vi.fn(async (request: Parameters<typeof enqueueInState>[1]) => {
    if (enqueueFails) throw new Error('inbox file locked');
    const result = enqueueInState(inbox, request, clock, () => `i-${++seq}`);
    inbox = result.state;
    return { item: result.item, created: result.created };
  });
  const withdraw = vi.fn(async (id: string, reason: string) => {
    inbox = withdrawInState(inbox, id, reason, clock);
    return true;
  });
  const delivery = new MissionCommentDelivery({
    thread: () => store.thread,
    now: () => clock,
    observe: async (_ws, tabId) => live[tabId] ?? 'not-live',
    orchestratorTabId: async () => orchestrator,
    enqueue: enqueue as never,
    withdraw,
  });
  return {
    delivery,
    enqueue,
    withdraw,
    failEnqueue: (fails: boolean) => {
      enqueueFails = fails;
    },
    closeTab: (tabId: string) => {
      inbox = dropForTabInState(inbox, 'ws-a', tabId, 'target-tab-closed', clock).state;
    },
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
    await w.delivery.sync(w.map());
    expect(store.thread.comment(first.id, false)?.delivery?.state).toBe('queued');
    w.setItem(one.id, { state: 'delivered', deliveredAt: 1_800_000_000_500 });
    w.setItem(two.id, { state: 'held', heldReason: 'stranded-in-composer' });
    await w.delivery.sync(w.map());
    expect(store.thread.comment(first.id, false)?.delivery).toMatchObject({ state: 'delivered', deliveredAt: 1_800_000_000_500 });
    // A paste that may have run is never re-routed by itself: a second notice could type twice.
    expect(store.thread.comment(second.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'stranded-in-composer' });
    await w.delivery.handOff();
    expect(w.items()).toHaveLength(2);
    store.close();
  });

  it('holds a comment whose notice is missing from the inbox', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live' });
    const posted = comment(store);
    await w.delivery.handOff();
    await w.delivery.sync(new Map());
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

  it('re-routes to the orchestrator when the asking tab closes while the notice is queued (review r1, finding 1)', async () => {
    const store = newStore();
    const live: Record<string, TCommentTargetState> = { 'tab-asker': 'live', 'tab-orch': 'live' };
    const w = world(store, live);
    const posted = comment(store);
    await w.delivery.handOff();
    expect(w.items()[0].targetTabId).toBe('tab-asker');

    live['tab-asker'] = 'not-live';
    w.closeTab('tab-asker');
    await w.delivery.sync(w.map());
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'pending', reason: 'rerouted:inbox-dropped:target-tab-closed' });
    await w.delivery.handOff();
    expect(w.items()).toHaveLength(2);
    expect(w.items()[1]).toMatchObject({ targetTabId: 'tab-orch', state: 'queued' });
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'orchestrator', tabId: 'tab-orch' });
    store.close();
  });

  it('re-routes after a refusal-budget hold to another live tab, and withdraws the held notice', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live', 'tab-orch': 'live' });
    const posted = comment(store);
    await w.delivery.handOff();
    const [held] = w.items();
    w.setItem(held.id, { state: 'held', heldReason: 'busy (30 refusals)' });
    await w.delivery.sync(w.map());
    expect(w.withdraw).toHaveBeenCalledWith(held.id, 'mission-comment-rerouted');
    expect(w.items()[0].state).toBe('dropped');
    await w.delivery.handOff();
    // The asker is live but failed: the orchestrator goes first.
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'orchestrator' });
    store.close();
  });

  it('re-routes a target-not-agent hold, and comes back to the failed tab only when no other tab is live', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live' }, null);
    const posted = comment(store);
    await w.delivery.handOff();
    w.setItem(w.items()[0].id, { state: 'held', heldReason: 'target-not-agent' });
    await w.delivery.sync(w.map());
    await w.delivery.handOff();
    expect(w.items()).toHaveLength(2);
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'asker', tabId: 'tab-asker' });
    store.close();
  });

  it('keeps a transport-uncertain hold, and a failed notice past the 24 h window, held', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live', 'tab-orch': 'live' });
    const uncertain = comment(store, 'o-1');
    const late = comment(store, 'o-2');
    await w.delivery.handOff();
    const [one, two] = w.items();
    w.setItem(one.id, { state: 'held', heldReason: 'transport-uncertain:paste threw' });
    w.advance(86_400_000 + 1_000);
    w.setItem(two.id, { state: 'dropped', droppedReason: 'expired' });
    await w.delivery.sync(w.map());
    expect(store.thread.comment(uncertain.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'transport-uncertain:paste threw' });
    expect(store.thread.comment(late.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'inbox-dropped:expired' });
    await w.delivery.handOff();
    expect(w.items()).toHaveLength(2);
    store.close();
  });

  it('ends the retry promise after 24 h: a no-live-target hold becomes retry-window-ended', async () => {
    const store = newStore();
    const w = world(store, {}, null);
    const posted = comment(store);
    await w.delivery.handOff();
    expect(store.thread.comment(posted.id, false)?.delivery?.reason).toBe('no-live-target');
    w.advance(86_400_000 + 1_000);
    await w.delivery.handOff();
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'retry-window-ended' });
    store.close();
  });

  it('retries a failed enqueue after 60 s', async () => {
    const store = newStore();
    const w = world(store, { 'tab-asker': 'live' });
    const posted = comment(store);
    w.failEnqueue(true);
    await w.delivery.handOff();
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'held', reason: 'inbox-enqueue-failed:inbox file locked' });
    w.failEnqueue(false);
    w.advance(60_000);
    await w.delivery.handOff();
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'asker' });
    store.close();
  });

  it('Send again re-routes any held comment with a new window, and changes nothing on a comment that is not held', async () => {
    const store = newStore();
    const live: Record<string, TCommentTargetState> = {};
    const w = world(store, live, null);
    const posted = comment(store);
    await w.delivery.handOff();
    w.advance(86_400_000 + 1_000);
    await w.delivery.handOff();
    expect(store.thread.comment(posted.id, false)?.delivery?.reason).toBe('retry-window-ended');

    live['tab-asker'] = 'live';
    const resent = store.thread.resendComment(posted.id, Date.now() + 86_400_000);
    expect(resent).toMatchObject({ changed: true, comment: { delivery: { state: 'pending', reason: 'resent-by-owner' } } });
    expect(store.thread.resendComment(posted.id, Date.now())).toMatchObject({ changed: false, comment: { delivery: { state: 'pending' } } });
    await w.delivery.handOff();
    expect(store.thread.comment(posted.id, false)?.delivery).toMatchObject({ state: 'queued', route: 'asker' });
    expect(store.thread.resendComment(posted.id, Date.now())).toMatchObject({ changed: false, comment: { delivery: { state: 'queued' } } });
    expect(store.thread.resendComment('no-such-comment', Date.now())).toBeNull();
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
