import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MissionAttachmentRefusal, checkMissionAttachment } from '@/lib/mission-attachment-files';
import { MissionControlError } from '@/lib/mission-control-errors';
import { MissionControlStore } from '@/lib/mission-control-store';
import {
  ORPHAN_ATTACHMENT_MS,
  answerSummary,
  decodeHistoryCursor,
  encodeHistoryCursor,
} from '@/lib/mission-thread-store';
import { parseMissionAnswer, parseMissionComment, parseMissionHistoryQuery } from '@/lib/mission-control-validation';
import type { IMissionBinding, IMissionHistoryQuery, IMissionQuestion, TMissionProducerEvent } from '@/types/mission-control';

const scratch: string[] = [];
const binding: IMissionBinding = {
  tabId: 'tab-orchestrator', providerId: 'codex', sessionId: 'session-current', generation: 1, runtimeGeneration: 'launch-1',
};
const identity = { tabId: binding.tabId, providerId: binding.providerId, sessionId: binding.sessionId, runtimeGeneration: binding.runtimeGeneration };
const humanReview = {
  humanNeed: 'decision' as const,
  humanReason: 'Only the human can choose the rollout strategy.',
  handling: 'The orchestrator checked the delivery constraints and delegated analysis.',
  reviewerTabId: binding.tabId,
};
const reviewAuthority = { resolvedIdentity: identity, configuredOrchestratorTabId: binding.tabId };

const question = (title: string, context = 'The migration needs one rollout strategy.'): IMissionQuestion => ({
  kind: 'question',
  title,
  context,
  storyIds: [],
  options: [{ id: 'gradual', label: 'Gradual' }, { id: 'direct', label: 'Direct' }],
  recommendation: 'gradual',
  blockingScope: 'story',
  canContinue: true,
});

let clock = 1_700_000_000_000;
beforeEach(() => {
  clock = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => {
    clock += 1_000;
    return clock;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of scratch.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const newStore = (): MissionControlStore => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'purplemux-thread-'));
  scratch.push(directory);
  const store = new MissionControlStore(path.join(directory, 'mission.sqlite'));
  const start: TMissionProducerEvent = {
    eventId: 'event-start', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
    producerAt: 1_700_000_000_000, bindingGeneration: 0, type: 'run.started', payload: { objective: 'Deliver', tabId: binding.tabId },
  };
  store.applyEvents([start], new Map([[start.eventId, identity]]));
  return store;
};

const open = (store: MissionControlStore, itemId: string, title = `Question ${itemId}`, context?: string): void => {
  const event: TMissionProducerEvent = {
    eventId: `event-open-${itemId}`, schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
    producerAt: 1_700_000_000_100, bindingGeneration: 1, type: 'attention.opened',
    payload: { itemId, ...question(title, context), humanReview },
  };
  store.applyEvents([event], new Map([[event.eventId, reviewAuthority]]));
};

const answer = (store: MissionControlStore, itemId: string, text = '', attachmentIds?: string[]) =>
  store.submitAnswer(itemId, {
    submissionId: `submission-${itemId}`, expectedRevision: store.attentionItem(itemId)!.revision,
    optionIds: ['gradual'], text, actionCompleted: false, ...(attachmentIds ? { attachmentIds } : {}),
  }, 'owner');

const cancel = (store: MissionControlStore, itemId: string): void => {
  store.applyEvents([{
    eventId: `event-cancel-${itemId}`, schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a',
    expectedRevision: store.attentionItem(itemId)!.revision, producerAt: 1_700_000_000_300, bindingGeneration: 1,
    type: 'attention.cancelled', payload: { itemId, reason: 'No longer needed' },
  }]);
};

const acknowledge = (store: MissionControlStore, answerId: string): void => {
  const itemId = store.answerById(answerId)!.itemId;
  store.applyEvents([{
    eventId: `event-ack-${answerId}`, schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a',
    expectedRevision: store.attentionItem(itemId)!.revision,
    producerAt: 1_700_000_000_400, bindingGeneration: 1, type: 'answer.acknowledged', payload: { answerId },
  }], new Map([[`event-ack-${answerId}`, identity]]));
};

const attach = (store: MissionControlStore, uploader: 'owner' | 'agent' = 'owner', workspaceId: string | null = null, createdAt = Date.now()) =>
  store.thread.createAttachment({
    filename: 'shot.png', mime: 'image/png', size: 10, path: `/tmp/${createdAt}-shot.png`, uploader,
    actor: uploader === 'owner' ? 'owner' : 'ws-a/tab-agent', workspaceId, createdAt,
  });

const query = (patch: Partial<IMissionHistoryQuery> = {}): IMissionHistoryQuery =>
  ({ q: '', state: 'closed', workspaceId: null, before: null, limit: 20, ...patch });

const noName = () => null;

describe('slim snapshot (ADR-0051 §1)', () => {
  it('keeps every open item, every answer not done, and only the 20 newest done items, with their answers and deliveries', () => {
    const store = newStore();
    // mc-receipts R8 review r1, F4: an acknowledged answer that is not done is never cut, however old.
    for (let index = 0; index < 3; index += 1) {
      const id = `received-${index}`;
      open(store, id);
      acknowledge(store, answer(store, id).answer.id);
    }
    for (let index = 0; index < 25; index += 1) {
      const id = `closed-${String(index).padStart(2, '0')}`;
      open(store, id);
      acknowledge(store, answer(store, id).answer.id);
      cancel(store, id);
    }
    open(store, 'open-1');
    const full = store.snapshot();
    const slim = store.snapshot([], undefined, { closedLimit: 20 });

    expect(full.items).toHaveLength(29);
    expect(full.historyTotal).toBeUndefined();
    expect(slim.items.map((item) => item.id)).toContain('open-1');
    expect(slim.items.filter((item) => item.state === 'answered').map((item) => item.id).sort()).toEqual(['received-0', 'received-1', 'received-2']);
    const closed = slim.items.filter((item) => item.state === 'cancelled');
    expect(closed).toHaveLength(20);
    expect(closed.map((item) => item.id)).not.toContain('closed-04');
    expect(closed[0].id).toBe('closed-24');
    expect(slim.answers).toHaveLength(23);
    expect(slim.deliveries).toHaveLength(23);
    expect(new Set(slim.answers.map((entry) => entry.itemId)))
      .toEqual(new Set(slim.items.filter((item) => item.state !== 'open').map((item) => item.id)));
    expect(slim.historyTotal).toBe(28);
    expect(slim.unreadReplyItems).toBe(0);
    // The cut lists carry their whole count, so no client shows 20 as all (review r1, finding 2).
    expect(slim.answeredTotal).toBe(3);
    expect(slim.acknowledgedUnresolvedTotal).toBe(3);
    expect(full.answeredTotal).toBeUndefined();
    expect(full.acknowledgedUnresolvedTotal).toBeUndefined();
    store.close();
  });

  it('keeps the shape an older phone parses: every key of the full snapshot, with the same types', () => {
    const store = newStore();
    open(store, 'item-a');
    const full = store.snapshot();
    const slim = store.snapshot([], undefined, { closedLimit: 20 });
    for (const key of Object.keys(full)) expect(slim).toHaveProperty(key);
    expect(Object.keys(slim.items[0]).sort()).toEqual(Object.keys(full.items[0]).sort());
    expect(slim.items[0].thread).toEqual({ comments: 0, attachments: 0, unreadReplies: 0, lastCommentAt: null });
    store.close();
  });

  it('keeps an answered item whose delivery is not acknowledged, outside the 20', () => {
    const store = newStore();
    open(store, 'in-motion');
    answer(store, 'in-motion');
    for (let index = 0; index < 3; index += 1) {
      open(store, `done-${index}`);
      cancel(store, `done-${index}`);
    }
    const slim = store.snapshot([], undefined, { closedLimit: 2 });
    expect(slim.items.map((item) => item.id).sort()).toEqual(['done-1', 'done-2', 'in-motion']);
    expect(slim.answers.map((entry) => entry.itemId)).toEqual(['in-motion']);
    expect(slim.historyTotal).toBe(4);
    // One answered item, still in motion: counted as answered, not as acknowledged.
    expect(slim.answeredTotal).toBe(1);
    expect(slim.acknowledgedUnresolvedTotal).toBe(0);
    store.close();
  });

  it('counts unread agent replies across the whole store, returned or not', () => {
    const store = newStore();
    for (let index = 0; index < 3; index += 1) {
      open(store, `old-${index}`);
      cancel(store, `old-${index}`);
    }
    store.addComment('old-0', { submissionId: 'agent-1', text: 'They replied', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    const slim = store.snapshot([], undefined, { closedLimit: 1 });
    expect(slim.items.map((item) => item.id)).toEqual(['old-2']);
    expect(slim.unreadReplyItems).toBe(1);
    expect(slim.unreadReplyThreads).toEqual([
      expect.objectContaining({
        itemId: 'old-0',
        workspaceId: 'ws-a',
        state: 'cancelled',
        unreadCount: 1,
        totalComments: 1,
        lastReplyText: 'They replied',
        answerSummary: null,
      }),
    ]);
    store.close();
  });

  it('marks pre-answer agent comments read on human submitAnswer, surfaces post-answer agent replies in unreadReplyThreads, and re-surfaces on subsequent agent replies', () => {
    const store = newStore();
    open(store, 'item-loop', 'Count run settings');
    // Pre-answer agent comment while item is still open
    store.addComment('item-loop', { submissionId: 'agent-pre', text: 'Extra context before answer', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    expect(store.snapshot([], undefined, { closedLimit: 20 }).unreadReplyItems).toBe(1);

    // Owner submits text as an answer -> pre-answer comment is now behind the owner
    answer(store, 'item-loop', 'What is a count run?');
    const afterAnswer = store.snapshot([], undefined, { closedLimit: 20 });
    expect(afterAnswer.unreadReplyItems).toBe(0);
    expect(afterAnswer.unreadReplyThreads).toEqual([]);

    // Agent replies in the thread after the answer -> item immediately reappears in unreadReplyThreads
    const firstReply = store.addComment('item-loop', { submissionId: 'agent-post-1', text: 'A count run is a read-only GitHub check.', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    const afterAgentReply = store.snapshot([], undefined, { closedLimit: 20 });
    expect(afterAgentReply.unreadReplyItems).toBe(1);
    expect(afterAgentReply.unreadReplyThreads).toEqual([
      expect.objectContaining({
        itemId: 'item-loop',
        title: 'Count run settings',
        state: 'answered',
        unreadCount: 1,
        totalComments: 2,
        lastReplyId: firstReply.comment.id,
        lastReplyText: 'A count run is a read-only GitHub check.',
        answerSummary: 'Gradual — What is a count run?',
      }),
    ]);

    // Marking read up to that reply clears it; a subsequent agent reply brings it back
    store.thread.markRead('item-loop', firstReply.comment.createdAt);
    expect(store.snapshot([], undefined, { closedLimit: 20 }).unreadReplyThreads).toEqual([]);

    store.addComment('item-loop', { submissionId: 'agent-post-2', text: 'Should we still build it?', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    const afterSecondReply = store.snapshot([], undefined, { closedLimit: 20 });
    expect(afterSecondReply.unreadReplyItems).toBe(1);
    expect(afterSecondReply.unreadReplyThreads?.[0]).toMatchObject({
      itemId: 'item-loop',
      unreadCount: 1,
      totalComments: 3,
      lastReplyText: 'Should we still build it?',
    });

    // Comments posted BEFORE an item is cancelled don't linger as unread; comments AFTER cancel still surface.
    open(store, 'item-cancelled');
    store.addComment('item-cancelled', { submissionId: 'agent-pre-cancel', text: 'Draft before withdrawal', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    cancel(store, 'item-cancelled');
    expect(store.snapshot([], undefined, { closedLimit: 20 }).unreadReplyThreads?.map((e) => e.itemId)).toEqual(['item-loop']);
    store.addComment('item-cancelled', { submissionId: 'agent-post-cancel', text: 'Update after cancel', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    expect(store.snapshot([], undefined, { closedLimit: 20 }).unreadReplyThreads?.map((e) => e.itemId)).toEqual(['item-cancelled', 'item-loop']);
    store.close();
  });

  it('guides agents to --follows-up when attention.opened collides with an already-answered item id', () => {
    const store = newStore();
    open(store, 'item-dup');
    answer(store, 'item-dup', 'Need more info');
    const repost: TMissionProducerEvent = {
      eventId: 'event-reopen-dup', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
      producerAt: 1_700_000_005_000, bindingGeneration: 1, type: 'attention.opened',
      payload: { itemId: 'item-dup', ...question('Reposted'), humanReview },
    };
    expect(() => store.applyEvents([repost], new Map([[repost.eventId, reviewAuthority]])))
      .toThrowError(/attention item already exists; to ask again on a answered item, open a new itemId with followsUp "item-dup"/);
    store.close();
  });
});

describe('history (ADR-0051 §2)', () => {
  it('pages closed items newest first with a cursor, and states the total', () => {
    const store = newStore();
    for (let index = 0; index < 5; index += 1) {
      open(store, `item-${index}`);
      cancel(store, `item-${index}`);
    }
    open(store, 'still-open');
    const first = store.thread.history(query({ limit: 2 }), noName);
    expect(first.total).toBe(5);
    expect(first.rows.map((row) => row.id)).toEqual(['item-4', 'item-3']);
    expect(first.nextCursor).not.toBeNull();
    const second = store.thread.history(query({ limit: 2, before: first.nextCursor }), noName);
    expect(second.rows.map((row) => row.id)).toEqual(['item-2', 'item-1']);
    const third = store.thread.history(query({ limit: 2, before: second.nextCursor }), noName);
    expect(third.rows.map((row) => row.id)).toEqual(['item-0']);
    expect(third.nextCursor).toBeNull();
    store.close();
  });

  it('searches the title, the context, the answer text and the thread text', () => {
    const store = newStore();
    open(store, 'by-title', 'Rotate the Banking Circle key');
    cancel(store, 'by-title');
    open(store, 'by-context', 'Plain title', 'The payout file for Acme is late');
    cancel(store, 'by-context');
    open(store, 'by-answer');
    answer(store, 'by-answer', 'Send it to Priya at the bank');
    open(store, 'by-thread');
    cancel(store, 'by-thread');
    store.addComment('by-thread', { submissionId: 'c-1', text: 'Priya replied: approved', attachmentIds: [] }, 'owner', 'owner');
    open(store, 'unrelated');
    cancel(store, 'unrelated');

    const ids = (q: string) => store.thread.history(query({ q }), noName).rows.map((row) => row.id).sort();
    expect(ids('banking circle')).toEqual(['by-title']);
    expect(ids('ACME')).toEqual(['by-context']);
    expect(ids('priya')).toEqual(['by-answer', 'by-thread']);
    expect(store.thread.history(query({ q: 'priya' }), noName).total).toBe(2);
    store.close();
  });

  it('finds an item by the label, description or consequence of its options, so a chosen option matches', () => {
    const store = newStore();
    const event: TMissionProducerEvent = {
      eventId: 'event-open-options', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
      producerAt: 1_700_000_000_100, bindingGeneration: 1, type: 'attention.opened',
      payload: {
        itemId: 'options', ...question('Plain title'), humanReview,
        options: [{ id: 'gradual', label: 'Use the Wise corridor', description: 'Cheaper by 40 bps' }, { id: 'direct', label: 'Direct' }],
      },
    };
    store.applyEvents([event], new Map([[event.eventId, reviewAuthority]]));
    answer(store, 'options');
    open(store, 'other');
    cancel(store, 'other');
    const ids = (q: string) => store.thread.history(query({ q }), noName).rows.map((row) => row.id);
    expect(ids('wise corridor')).toEqual(['options']);
    expect(ids('40 bps')).toEqual(['options']);
    store.close();
  });

  it('treats % and _ in the search text as plain characters', () => {
    const store = newStore();
    open(store, 'percent', 'Raise the fee to 5% today');
    cancel(store, 'percent');
    open(store, 'plain', 'Raise the fee to 5 today');
    cancel(store, 'plain');
    expect(store.thread.history(query({ q: '5%' }), noName).rows.map((row) => row.id)).toEqual(['percent']);
    expect(store.thread.history(query({ q: '_' }), noName).rows).toEqual([]);
    store.close();
  });

  it('filters by state and by workspace, and serves the row fields', () => {
    const store = newStore();
    open(store, 'answered-1');
    answer(store, 'answered-1', 'Go ahead');
    open(store, 'cancelled-1');
    cancel(store, 'cancelled-1');
    open(store, 'open-1');

    expect(store.thread.history(query({ state: 'answered' }), noName).rows.map((row) => row.id)).toEqual(['answered-1']);
    expect(store.thread.history(query({ state: 'open' }), noName).rows.map((row) => row.id)).toEqual(['open-1']);
    expect(store.thread.history(query({ state: 'all' }), noName).total).toBe(3);
    expect(store.thread.history(query({ workspaceId: 'ws-other' }), noName).total).toBe(0);

    const [row] = store.thread.history(query({ state: 'answered' }), (id) => (id === 'ws-a' ? 'Alpha' : null)).rows;
    expect(row).toMatchObject({
      id: 'answered-1', title: 'Question answered-1', state: 'answered', workspaceId: 'ws-a', workspaceName: 'Alpha',
      answerSummary: 'Gradual — Go ahead', replyCount: 0, attachmentCount: 0, unreadReplies: 0,
    });
    expect(row.answeredAt).toBeGreaterThan(row.askedAt);
    const [cancelled] = store.thread.history(query({ state: 'cancelled' }), noName).rows;
    expect(cancelled.answeredAt).toBeNull();
    expect(cancelled.answerSummary).toBeNull();
    store.close();
  });

  it('refuses a cursor it did not make', () => {
    expect(() => decodeHistoryCursor('not-a-cursor')).toThrowError(MissionControlError);
    expect(decodeHistoryCursor(encodeHistoryCursor(5, 'item-1'))).toEqual({ updatedAt: 5, id: 'item-1' });
  });

  it('summarizes an answer as option labels, then text, cut at 200 characters', () => {
    const questionJson = JSON.stringify(question('Q'));
    expect(answerSummary(questionJson, JSON.stringify({ optionIds: ['direct'], text: '' }))).toBe('Direct');
    expect(answerSummary(questionJson, JSON.stringify({ optionIds: [], text: '', actionCompleted: true }))).toBe('Done');
    const long = answerSummary(questionJson, JSON.stringify({ optionIds: [], text: 'x'.repeat(500) }));
    expect(long).toHaveLength(200);
    expect(answerSummary(questionJson, '{bad json')).toBeNull();
  });
});

describe('the reply thread (ADR-0051 §4)', () => {
  it('takes a comment on a cancelled item and leaves its state and revision alone', () => {
    const store = newStore();
    open(store, 'item-a');
    cancel(store, 'item-a');
    const before = store.attentionItem('item-a')!;
    const result = store.addComment('item-a', { submissionId: 's-1', text: 'Here is their reply', attachmentIds: [] }, 'owner', 'owner');
    expect(result.replayed).toBe(false);
    expect(result.comment).toMatchObject({ itemId: 'item-a', author: 'owner', text: 'Here is their reply', attachments: [] });
    expect(result.comment.delivery).toEqual({ state: 'pending', route: null, tabId: null, reason: null, deliveredAt: null });
    const after = store.attentionItem('item-a')!;
    expect(after.state).toBe('cancelled');
    expect(after.revision).toBe(before.revision);
    expect(after.updatedAt).toBe(before.updatedAt);
    store.close();
  });

  it('replays the same submission, and refuses the same submission with other content', () => {
    const store = newStore();
    open(store, 'item-a');
    const first = store.addComment('item-a', { submissionId: 's-1', text: 'One', attachmentIds: [] }, 'owner', 'owner');
    const again = store.addComment('item-a', { submissionId: 's-1', text: 'One', attachmentIds: [] }, 'owner', 'owner');
    expect(again).toEqual({ comment: first.comment, replayed: true });
    expect(() => store.addComment('item-a', { submissionId: 's-1', text: 'Two', attachmentIds: [] }, 'owner', 'owner'))
      .toThrowError(expect.objectContaining({ status: 409, code: 'conflict' }));
    expect(store.thread.comments('item-a', false)).toHaveLength(1);
    store.close();
  });

  it('refuses a comment on an unknown item with 404', () => {
    const store = newStore();
    expect(() => store.addComment('missing', { submissionId: 's-1', text: 'x', attachmentIds: [] }, 'owner', 'owner'))
      .toThrowError(expect.objectContaining({ status: 404, code: 'not-found' }));
    store.close();
  });

  it('marks an agent reply unread until the owner reads the item, and an owner comment reads it', () => {
    const store = newStore();
    open(store, 'item-a');
    store.addComment('item-a', { submissionId: 'a-1', text: 'Agent reply', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    const agentComment = store.thread.comments('item-a', false)[0];
    expect(agentComment.delivery).toBeNull();
    expect(store.thread.summaries(['item-a']).get('item-a')).toMatchObject({ comments: 1, unreadReplies: 1 });
    store.thread.markRead('item-a', Date.now());
    expect(store.thread.summaries(['item-a']).get('item-a')?.unreadReplies).toBe(0);
    store.addComment('item-a', { submissionId: 'a-2', text: 'Second reply', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    expect(store.thread.unreadReplyItemCount()).toBe(1);
    store.addComment('item-a', { submissionId: 'o-1', text: 'Thanks', attachmentIds: [] }, 'owner', 'owner');
    expect(store.thread.unreadReplyItemCount()).toBe(0);
    store.close();
  });

  it('serves the item detail: item, answers, deliveries, thread and read mark', () => {
    const store = newStore();
    open(store, 'item-a');
    answer(store, 'item-a', 'Send it');
    store.addComment('item-a', { submissionId: 'o-1', text: 'They said yes', attachmentIds: [] }, 'owner', 'owner');
    const detail = store.itemDetail('item-a', false)!;
    expect(detail.item.id).toBe('item-a');
    expect(detail.item.thread?.comments).toBe(1);
    expect(detail.answers).toHaveLength(1);
    expect(detail.answers[0].attachments).toEqual([]);
    expect(detail.deliveries).toHaveLength(1);
    expect(detail.comments.map((comment) => comment.text)).toEqual(['They said yes']);
    expect(detail.readAt).not.toBeNull();
    expect(store.itemDetail('missing', false)).toBeNull();
    store.close();
  });

  it('resolves a comment id to its item', () => {
    const store = newStore();
    open(store, 'item-a');
    const { comment } = store.addComment('item-a', { submissionId: 'o-1', text: 'x', attachmentIds: [] }, 'owner', 'owner');
    expect(store.thread.itemOfComment(comment.id)).toBe('item-a');
    expect(store.thread.itemOfComment('nope')).toBeNull();
    store.close();
  });

  it('lists owner comments due for delivery: pending, then held for no live tab once 60 s pass, for 24 h', () => {
    const store = newStore();
    open(store, 'item-a');
    const { comment } = store.addComment('item-a', { submissionId: 'o-1', text: 'x', attachmentIds: [] }, 'owner', 'owner');
    store.addComment('item-a', { submissionId: 'a-1', text: 'agent', attachmentIds: [] }, 'agent', 'ws-a/tab-agent');
    const due = store.thread.commentsToDeliver(Date.now(), 10);
    expect(due.map((entry) => entry.comment.id)).toEqual([comment.id]);
    expect(due[0].askerTabId).toBe(binding.tabId);

    const now = Date.now();
    expect(store.thread.setCommentDelivery(comment.id, { state: 'held', reason: 'no-live-target', nextAttemptAt: now + 60_000 }, 'pending')).toBe(true);
    expect(store.thread.commentsToDeliver(now + 59_000, 10)).toEqual([]);
    expect(store.thread.commentsToDeliver(now + 60_000, 10)).toHaveLength(1);
    expect(store.thread.commentsToDeliver(now + 25 * 3_600_000, 10)).toEqual([]);
    expect(store.thread.setCommentDelivery(comment.id, { state: 'queued' }, 'pending')).toBe(false);
    store.close();
  });
});

describe('attachments (ADR-0051 §5)', () => {
  it('strips control characters from the stored file name (review r1, nit 9)', () => {
    const checked = checkMissionAttachment(`report\n\u001b[31m\u0085.pdf`, Buffer.from('%PDF-1.7 body'));
    expect(checked.filename).toBe('report[31m.pdf');
    expect(() => checkMissionAttachment('\n\t', Buffer.from('%PDF-1.7'))).toThrowError(MissionAttachmentRefusal);
  });

  it('links owner uploads to an answer and serves them on the answer, the snapshot and the detail', () => {
    const store = newStore();
    open(store, 'item-a');
    const file = attach(store);
    const result = answer(store, 'item-a', 'see the shot', [file.id]);
    expect(result.answer.attachments).toEqual([expect.objectContaining({ id: file.id, filename: 'shot.png', url: `/api/mission-control/attachments/${file.id}` })]);
    expect(result.answer.attachments?.[0]).not.toHaveProperty('path');
    expect(store.snapshot().answers[0].attachments?.map((entry) => entry.id)).toEqual([file.id]);
    expect(store.itemDetail('item-a', true)!.answers[0].attachments?.[0].path).toBe(file.path);
    expect(store.thread.summaries(['item-a']).get('item-a')?.attachments).toBe(1);
    store.close();
  });

  it('refuses an unknown attachment, one already linked, one listed twice, and an owner upload linked by an agent', () => {
    const store = newStore();
    open(store, 'item-a');
    const file = attach(store);
    const comment = (submissionId: string, attachmentIds: string[], author: 'owner' | 'agent' = 'owner') =>
      () => store.addComment('item-a', { submissionId, text: 'x', attachmentIds }, author, author === 'owner' ? 'owner' : 'ws-a/tab-agent');
    expect(comment('s-0', ['missing'])).toThrowError(/not found/);
    expect(comment('s-1', [file.id, file.id])).toThrowError(/listed twice/);
    expect(comment('s-2', [file.id], 'agent')).toThrowError(/not uploaded by this poster/);
    comment('s-3', [file.id])();
    expect(comment('s-4', [file.id])).toThrowError(/already linked/);
    // A refused comment wrote nothing.
    expect(store.thread.comments('item-a', false).map((entry) => entry.attachments.length)).toEqual([1]);
    store.close();
  });

  it('lets an agent link only its own workspace uploads', () => {
    const store = newStore();
    open(store, 'item-a');
    const own = attach(store, 'agent', 'ws-a');
    const other = attach(store, 'agent', 'ws-b');
    expect(() => store.addComment('item-a', { submissionId: 'a-1', text: 'x', attachmentIds: [other.id] }, 'agent', 'ws-a/tab-agent'))
      .toThrowError(/not uploaded by this poster/);
    const { comment } = store.addComment('item-a', { submissionId: 'a-2', text: 'x', attachmentIds: [own.id] }, 'agent', 'ws-a/tab-agent');
    expect(comment.attachments.map((entry) => entry.id)).toEqual([own.id]);
    store.close();
  });

  it('rolls back the answer when an attachment is refused', () => {
    const store = newStore();
    open(store, 'item-a');
    expect(() => answer(store, 'item-a', 'x', ['missing'])).toThrowError(/not found/);
    expect(store.attentionItem('item-a')?.state).toBe('open');
    expect(store.snapshot().answers).toEqual([]);
    store.close();
  });

  it('prunes uploads that nothing links 7 days after the upload, and keeps linked ones', () => {
    const store = newStore();
    open(store, 'item-a');
    const old = Date.now();
    const orphan = attach(store, 'owner', null, old);
    const linked = attach(store, 'owner', null, old);
    store.addComment('item-a', { submissionId: 's-1', text: 'x', attachmentIds: [linked.id] }, 'owner', 'owner');
    expect(store.thread.pruneOrphanAttachments(old + ORPHAN_ATTACHMENT_MS - 1)).toEqual([]);
    expect(store.thread.pruneOrphanAttachments(old + ORPHAN_ATTACHMENT_MS + 1)).toEqual([orphan.path]);
    expect(store.thread.attachment(orphan.id)).toBeNull();
    expect(store.thread.attachment(linked.id)).not.toBeNull();
    store.close();
  });
});

describe('request parsers (ADR-0051)', () => {
  it('drops an empty attachment list so an answer hashes as an older client sent it', () => {
    const base = { submissionId: 's', expectedRevision: 1, optionIds: ['a'], text: '', actionCompleted: false };
    expect(parseMissionAnswer({ ...base, attachmentIds: [] })).toEqual(base);
    expect(parseMissionAnswer({ ...base, attachmentIds: ['f-1'] })).toEqual({ ...base, attachmentIds: ['f-1'] });
    expect(() => parseMissionAnswer({ ...base, attachmentIds: Array.from({ length: 11 }, (_, index) => `f-${index}`) })).toThrowError(MissionControlError);
  });

  it('needs text or an attachment on a comment', () => {
    expect(parseMissionComment({ submissionId: 's', text: ' hi ' })).toEqual({ submissionId: 's', text: 'hi', attachmentIds: [] });
    expect(parseMissionComment({ submissionId: 's', text: '', attachmentIds: ['f'] })).toEqual({ submissionId: 's', text: '', attachmentIds: ['f'] });
    expect(() => parseMissionComment({ submissionId: 's', text: '  ' })).toThrowError(/needs text or an attachment/);
    expect(() => parseMissionComment({ submissionId: 's', text: 'x', extra: 1 })).toThrowError(MissionControlError);
  });

  it('reads the history query with defaults and refuses a bad state or limit', () => {
    expect(parseMissionHistoryQuery({})).toEqual({ q: '', state: 'closed', workspaceId: null, before: null, limit: 20 });
    expect(parseMissionHistoryQuery({ q: ' key ', state: 'all', limit: '5', workspaceId: 'ws-a', other: 'x' }))
      .toEqual({ q: 'key', state: 'all', workspaceId: 'ws-a', before: null, limit: 5 });
    expect(() => parseMissionHistoryQuery({ state: 'nope' })).toThrowError(MissionControlError);
    expect(() => parseMissionHistoryQuery({ limit: '500' })).toThrowError(MissionControlError);
  });
});
