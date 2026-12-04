import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough, Readable } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signSessionToken } from '@/lib/auth';
import { MissionControlStore } from '@/lib/mission-control-store';
import type { TMissionProducerEvent } from '@/types/mission-control';
import { setAuthCredentials } from '@/lib/auth-secret-holder';

const holder = vi.hoisted(() => ({ store: null as unknown as MissionControlStore }));
const runtime = vi.hoisted(() => ({ tick: vi.fn(async () => undefined) }));
const scope = vi.hoisted(() => ({ resolveCliScope: vi.fn(), canAccessWorkspace: vi.fn() }));
const replyAlerts = vi.hoisted(() => ({ alertMissionReply: vi.fn(async () => null) }));

vi.mock('@/lib/mission-control-store', async (original) => ({
  ...(await original<typeof import('@/lib/mission-control-store')>()),
  getMissionControlStore: () => holder.store,
}));
vi.mock('@/lib/mission-control-runtime', () => ({ getMissionControlRuntime: () => runtime }));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaces: async () => ({ workspaces: [{ id: 'ws-a', name: 'Alpha' }], groups: [] }),
}));
vi.mock('@/lib/workspace-token', () => ({ resolveCliScope: scope.resolveCliScope }));
vi.mock('@/lib/mission-reply-alerts', () => replyAlerts);
vi.mock('@/lib/cli-utils', async (original) => ({
  ...(await original<typeof import('@/lib/cli-utils')>()),
  canAccessWorkspace: scope.canAccessWorkspace,
}));

const { setMissionAttachmentRoot } = await import('@/lib/mission-thread-service');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF = Buffer.from('%PDF-1.7 body');
const scratch: string[] = [];
let token = '';

const identity = { tabId: 'tab-asker', providerId: 'claude', sessionId: 's-1', runtimeGeneration: null };

beforeEach(async () => {
  setAuthCredentials({ passwordHash: 'unused-in-this-test', secret: 'mission-control-test-secret-at-least-32-bytes' });
  token = await signSessionToken();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'purplemux-thread-routes-'));
  scratch.push(directory);
  setMissionAttachmentRoot(path.join(directory, 'attachments'));
  holder.store = new MissionControlStore(path.join(directory, 'mission.sqlite'));
  const start: TMissionProducerEvent = {
    eventId: 'event-start', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
    producerAt: 1_700_000_000_000, bindingGeneration: 0, type: 'run.started', payload: { objective: 'Deliver', tabId: 'tab-asker' },
  };
  holder.store.applyEvents([start], new Map([[start.eventId, identity]]));
  const opened: TMissionProducerEvent = {
    eventId: 'event-open', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-a', expectedRevision: 0,
    producerAt: 1_700_000_000_100, bindingGeneration: 1, type: 'attention.opened',
    payload: {
      itemId: 'item-a', kind: 'question', title: 'Send the note to Priya', context: 'Context', storyIds: [],
      options: [{ id: 'yes', label: 'Yes' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
      humanReview: { humanNeed: 'decision', humanReason: 'Only the owner can send it.', handling: 'Checked.', reviewerTabId: 'tab-asker' },
    },
  };
  holder.store.applyEvents([opened], new Map([[opened.eventId, { resolvedIdentity: identity, configuredOrchestratorTabId: 'tab-asker' }]]));
  scope.resolveCliScope.mockReturnValue({ type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-asker' });
  scope.canAccessWorkspace.mockImplementation(async (s: { workspaceId?: string }, ws: string) => s.workspaceId === ws);
  runtime.tick.mockClear();
  replyAlerts.alertMissionReply.mockClear();
});

afterEach(() => {
  holder.store.close();
  setMissionAttachmentRoot(undefined);
  for (const directory of scratch.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

interface IResult { statusCode: number; body: unknown; headers: Record<string, unknown>; raw: Buffer }

/** A response that also takes a piped stream. */
const call = async (
  route: string,
  request: { method: string; query?: Record<string, string>; headers?: Record<string, string>; body?: unknown; raw?: Buffer },
): Promise<IResult> => {
  const { default: handler } = await import(route);
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => chunks.push(chunk));
  const state: IResult = { statusCode: 0, body: undefined, headers: {}, raw: Buffer.alloc(0) };
  let finished: () => void = () => undefined;
  const done = new Promise<void>((resolve) => { finished = resolve; });
  sink.on('end', () => finished());
  const res = Object.assign(sink, {
    status(code: number) { state.statusCode = code; return res; },
    json(payload: unknown) { state.body = payload; finished(); return res; },
    setHeader(name: string, value: unknown) { state.headers[name] = value; return res; },
  }) as unknown as NextApiResponse;
  const req = Object.assign(request.raw ? Readable.from([request.raw]) : Readable.from([]), {
    method: request.method,
    query: request.query ?? {},
    headers: { host: 'purplemux.test', ...request.headers },
    body: request.body,
  }) as unknown as NextApiRequest;
  await handler(req, res);
  await done;
  state.raw = Buffer.concat(chunks);
  return state;
};

const human = (extra: Record<string, string> = {}) => ({ cookie: `session-token=${token}`, ...extra });
const humanMutation = (extra: Record<string, string> = {}) => human({ origin: 'http://purplemux.test', ...extra });

const upload = (data: Buffer, filename: string) => call('@/pages/api/mission-control/attachments/index', {
  method: 'POST', headers: humanMutation({ 'x-pmux-filename': encodeURIComponent(filename), 'content-length': String(data.length) }), raw: data,
});

describe('owner routes (ADR-0051)', () => {
  it('serves history only to a signed-in owner, with workspace names, and refuses a bad state', async () => {
    holder.store.addComment('item-a', { submissionId: 'c-0', text: 'note', attachmentIds: [] }, 'owner', 'owner');
    expect((await call('@/pages/api/mission-control/history', { method: 'GET' })).statusCode).toBe(401);
    const all = await call('@/pages/api/mission-control/history', { method: 'GET', headers: human(), query: { state: 'all' } });
    expect(all.statusCode).toBe(200);
    expect(all.body).toMatchObject({ schemaVersion: 1, total: 1, nextCursor: null, rows: [{ id: 'item-a', workspaceName: 'Alpha', replyCount: 1 }] });
    const bad = await call('@/pages/api/mission-control/history', { method: 'GET', headers: human(), query: { state: 'nope' } });
    expect(bad.statusCode).toBe(400);
  });

  it('serves the item detail, and 404 for an unknown item', async () => {
    const found = await call('@/pages/api/mission-control/items/[itemId]/index', { method: 'GET', headers: human(), query: { itemId: 'item-a' } });
    expect(found.statusCode).toBe(200);
    expect(found.body).toMatchObject({ schemaVersion: 1, item: { id: 'item-a' }, comments: [], workspaceName: 'Alpha', readAt: null });
    const missing = await call('@/pages/api/mission-control/items/[itemId]/index', { method: 'GET', headers: human(), query: { itemId: 'nope' } });
    expect(missing.statusCode).toBe(404);
  });

  it('takes a comment from the same origin only, replays a resend, and starts a delivery pass once', async () => {
    const route = '@/pages/api/mission-control/items/[itemId]/comments';
    const body = { submissionId: 'c-1', text: 'Priya said yes' };
    const crossSite = await call(route, { method: 'POST', query: { itemId: 'item-a' }, headers: human({ 'sec-fetch-site': 'cross-site' }), body });
    expect(crossSite.statusCode).toBe(403);
    const created = await call(route, { method: 'POST', query: { itemId: 'item-a' }, headers: humanMutation(), body });
    expect(created.statusCode).toBe(201);
    expect(created.body).toMatchObject({ replayed: false, comment: { author: 'owner', text: 'Priya said yes', delivery: { state: 'pending' } } });
    const replay = await call(route, { method: 'POST', query: { itemId: 'item-a' }, headers: humanMutation(), body });
    expect(replay.statusCode).toBe(200);
    expect(runtime.tick).toHaveBeenCalledTimes(1);
    const conflict = await call(route, { method: 'POST', query: { itemId: 'item-a' }, headers: humanMutation(), body: { ...body, text: 'other' } });
    expect(conflict.statusCode).toBe(409);
    const missing = await call(route, { method: 'POST', query: { itemId: 'nope' }, headers: humanMutation(), body: { submissionId: 'c-2', text: 'x' } });
    expect(missing.statusCode).toBe(404);
  });

  it('sends a held comment again, idempotently, and refuses an agent reply or a comment of another item', async () => {
    const posted = holder.store.addComment('item-a', { submissionId: 'c-9', text: 'Please confirm', attachmentIds: [] }, 'owner', 'owner').comment;
    const route = '@/pages/api/mission-control/items/[itemId]/comments/[commentId]/resend';
    const notHeld = await call(route, { method: 'POST', query: { itemId: 'item-a', commentId: posted.id }, headers: humanMutation() });
    expect(notHeld).toMatchObject({ statusCode: 200, body: { changed: false, comment: { delivery: { state: 'pending' } } } });
    expect(runtime.tick).not.toHaveBeenCalled();

    holder.store.thread.setCommentDelivery(posted.id, { state: 'held', reason: 'retry-window-ended', nextAttemptAt: null });
    const crossSite = await call(route, { method: 'POST', query: { itemId: 'item-a', commentId: posted.id }, headers: human({ 'sec-fetch-site': 'cross-site' }) });
    expect(crossSite.statusCode).toBe(403);
    const resent = await call(route, { method: 'POST', query: { itemId: 'item-a', commentId: posted.id }, headers: humanMutation() });
    expect(resent).toMatchObject({ statusCode: 200, body: { changed: true, comment: { delivery: { state: 'pending', reason: 'resent-by-owner' } } } });
    expect(runtime.tick).toHaveBeenCalledTimes(1);

    const wrongItem = await call(route, { method: 'POST', query: { itemId: 'item-b', commentId: posted.id }, headers: humanMutation() });
    expect(wrongItem.statusCode).toBe(404);
    const reply = holder.store.addComment('item-a', { submissionId: 'a-9', text: 'done', attachmentIds: [] }, 'agent', 'ws-a/tab-asker').comment;
    const agent = await call(route, { method: 'POST', query: { itemId: 'item-a', commentId: reply.id }, headers: humanMutation() });
    expect(agent.statusCode).toBe(409);
  });

  it('marks an item read, never in the future', async () => {
    const route = '@/pages/api/mission-control/items/[itemId]/read';
    const result = await call(route, { method: 'POST', query: { itemId: 'item-a' }, headers: humanMutation(), body: { at: Date.now() + 3_600_000 } });
    expect(result.statusCode).toBe(200);
    expect((result.body as { readAt: number }).readAt).toBeLessThanOrEqual(Date.now());
    expect((await call(route, { method: 'POST', query: { itemId: 'item-a' }, headers: humanMutation(), body: { at: 'x' } })).statusCode).toBe(400);
    expect((await call(route, { method: 'POST', query: { itemId: 'nope' }, headers: humanMutation(), body: {} })).statusCode).toBe(404);
  });

  it('stores an owner upload without a host path and serves an image inline with nosniff', async () => {
    const created = await upload(PNG, 'screen shot.png');
    expect(created.statusCode).toBe(201);
    const attachment = created.body as { id: string; filename: string; size: number; mime: string; url: string };
    expect(attachment).toMatchObject({ filename: 'screen shot.png', size: PNG.length, mime: 'image/png' });
    expect(attachment).not.toHaveProperty('path');
    const served = await call('@/pages/api/mission-control/attachments/[attachmentId]', { method: 'GET', headers: human(), query: { attachmentId: attachment.id } });
    expect(served.statusCode).toBe(200);
    expect(served.raw.equals(PNG)).toBe(true);
    expect(served.headers['Content-Type']).toBe('image/png');
    expect(served.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(String(served.headers['Content-Disposition'])).toMatch(/^inline; filename\*=UTF-8''screen%20shot\.png$/);
    expect((await call('@/pages/api/mission-control/attachments/[attachmentId]', { method: 'GET', query: { attachmentId: attachment.id } })).statusCode).toBe(401);
  });

  it('serves a document as a download', async () => {
    const created = await upload(PDF, 'statement.pdf');
    const { id } = created.body as { id: string };
    const served = await call('@/pages/api/mission-control/attachments/[attachmentId]', { method: 'GET', headers: human(), query: { attachmentId: id } });
    expect(String(served.headers['Content-Disposition'])).toMatch(/^attachment;/);
    expect(served.headers['Content-Type']).toBe('application/pdf');
  });

  it('refuses a file that is too large, of a type not allowed, whose content does not match, or empty, with the reason', async () => {
    const tooLarge = await call('@/pages/api/mission-control/attachments/index', {
      method: 'POST', headers: humanMutation({ 'x-pmux-filename': 'big.png', 'content-length': String(26 * 1024 * 1024) }), raw: PNG,
    });
    expect(tooLarge).toMatchObject({ statusCode: 413, body: { code: 'invalid-request', reason: 'too-large' } });
    expect(await upload(Buffer.from('MZ'), 'tool.exe')).toMatchObject({ statusCode: 400, body: { reason: 'type-not-allowed' } });
    expect(await upload(Buffer.from('<svg/>'), 'pic.svg')).toMatchObject({ statusCode: 400, body: { reason: 'type-not-allowed' } });
    expect(await upload(PDF, 'fake.png')).toMatchObject({ statusCode: 400, body: { reason: 'content-mismatch' } });
    expect(await upload(Buffer.from([0x61, 0x00]), 'notes.txt')).toMatchObject({ statusCode: 400, body: { reason: 'content-mismatch' } });
    expect(await upload(Buffer.alloc(0), 'empty.txt')).toMatchObject({ statusCode: 400, body: { reason: 'empty' } });
    expect(await upload(PNG, '')).toMatchObject({ statusCode: 400, body: { reason: 'name-missing' } });
  });

  it('answers a chunked upload past 25 MB with the too-large reason, not a reset socket', async () => {
    const chunked = await call('@/pages/api/mission-control/attachments/index', {
      method: 'POST', headers: humanMutation({ 'x-pmux-filename': 'big.png' }), raw: Buffer.concat([PNG, Buffer.alloc(25 * 1024 * 1024)]),
    });
    expect(chunked).toMatchObject({ statusCode: 413, body: { code: 'invalid-request', reason: 'too-large' }, headers: { Connection: 'close' } });
  });

  it('ends only the response when the file read fails after the stat', async () => {
    const { serveMissionAttachment } = await import('@/lib/mission-thread-service');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'purplemux-serve-'));
    scratch.push(directory);
    const sink = new PassThrough();
    const res = Object.assign(sink, { status: () => res, setHeader: () => res }) as unknown as NextApiResponse;
    const closed = new Promise<void>((resolve) => sink.on('close', () => resolve()));
    // A directory passes the stat and fails the read (EISDIR): the error must not escape as an uncaught one.
    serveMissionAttachment(res, {
      id: 'att-1', filename: 'x.pdf', size: 1, mime: 'application/pdf', createdAt: 1, url: '/x', path: directory,
      uploader: 'owner', workspaceId: null, itemId: null,
    });
    await closed;
    expect(sink.destroyed).toBe(true);
  });

  it('refuses an upload from another origin', async () => {
    const result = await call('@/pages/api/mission-control/attachments/index', {
      method: 'POST', headers: human({ 'x-pmux-filename': 'a.png', 'sec-fetch-site': 'cross-site' }), raw: PNG,
    });
    expect(result.statusCode).toBe(403);
  });
});

describe('CLI routes (ADR-0051)', () => {
  it('reads the thread by item id or by comment id, with host paths', async () => {
    const created = await upload(PNG, 'shot.png');
    const { id } = created.body as { id: string };
    const { comment } = holder.store.addComment('item-a', { submissionId: 'c-1', text: 'see', attachmentIds: [id] }, 'owner', 'owner');
    const byComment = await call('@/pages/api/cli/mission-control/items/[itemId]/thread', {
      method: 'GET', query: { itemId: comment.id, workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't' },
    });
    expect(byComment.statusCode).toBe(200);
    const detail = byComment.body as { item: { id: string }; comments: Array<{ attachments: Array<{ path: string }> }> };
    expect(detail.item.id).toBe('item-a');
    expect(detail.comments[0].attachments[0].path).toMatch(/shot\.png$/);
    expect(fs.existsSync(detail.comments[0].attachments[0].path)).toBe(true);
  });

  it('hides an item of another workspace as not found, and refuses an unscoped token', async () => {
    scope.resolveCliScope.mockReturnValue({ type: 'workspace', workspaceId: 'ws-b', tabId: 'tab-b' });
    const other = await call('@/pages/api/cli/mission-control/items/[itemId]/thread', {
      method: 'GET', query: { itemId: 'item-a', workspaceId: 'ws-b' }, headers: { 'x-pmux-token': 't' },
    });
    expect(other.statusCode).toBe(404);
    const forbidden = await call('@/pages/api/cli/mission-control/items/[itemId]/thread', {
      method: 'GET', query: { itemId: 'item-a', workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't' },
    });
    expect(forbidden.statusCode).toBe(403);
    scope.resolveCliScope.mockReturnValue(null);
    expect((await call('@/pages/api/cli/mission-control/items/[itemId]/thread', { method: 'GET', query: { itemId: 'item-a', workspaceId: 'ws-a' } })).statusCode).toBe(401);
  });

  it('takes an agent reply with its own upload, marks it unread, and refuses an admin token write', async () => {
    const uploaded = await call('@/pages/api/cli/mission-control/attachments/index', {
      method: 'POST', query: { workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't', 'x-pmux-filename': 'reply.txt' }, raw: Buffer.from('their reply'),
    });
    expect(uploaded.statusCode).toBe(201);
    const file = uploaded.body as { id: string; path: string };
    expect(file.path).toMatch(/reply\.txt$/);
    const reply = await call('@/pages/api/cli/mission-control/items/[itemId]/comments', {
      method: 'POST', query: { itemId: 'item-a', workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't' },
      body: { submissionId: 'a-1', text: 'Priya replied', attachmentIds: [file.id] },
    });
    expect(reply.statusCode).toBe(201);
    expect(reply.body).toMatchObject({ comment: { author: 'agent', actor: 'ws-a/tab-asker', delivery: null } });
    expect(holder.store.thread.unreadReplyItemCount()).toBe(1);
    // One `mission-reply` device alert per new agent reply (ADR-0051 §4); a replay sends none.
    expect(replyAlerts.alertMissionReply).toHaveBeenCalledTimes(1);
    expect(replyAlerts.alertMissionReply).toHaveBeenCalledWith({
      item: { id: 'item-a', workspaceId: 'ws-a', title: 'Send the note to Priya' },
      comment: expect.objectContaining({ author: 'agent', text: 'Priya replied' }),
      created: true,
      tabId: 'tab-asker',
    });
    const replay = await call('@/pages/api/cli/mission-control/items/[itemId]/comments', {
      method: 'POST', query: { itemId: 'item-a', workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't' },
      body: { submissionId: 'a-1', text: 'Priya replied', attachmentIds: [file.id] },
    });
    expect(replay.statusCode).toBe(200);
    expect(replyAlerts.alertMissionReply).toHaveBeenLastCalledWith(expect.objectContaining({ created: false }));

    scope.resolveCliScope.mockReturnValue({ type: 'admin' });
    const admin = await call('@/pages/api/cli/mission-control/items/[itemId]/comments', {
      method: 'POST', query: { itemId: 'item-a', workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't' }, body: { submissionId: 'a-2', text: 'x' },
    });
    expect(admin.statusCode).toBe(403);
  });

  it('downloads an attachment linked into the workspace, and hides an unlinked owner upload', async () => {
    const created = await upload(PNG, 'shot.png');
    const { id } = created.body as { id: string };
    const route = '@/pages/api/cli/mission-control/attachments/[attachmentId]';
    const before = await call(route, { method: 'GET', query: { attachmentId: id, workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't' } });
    expect(before.statusCode).toBe(404);
    holder.store.addComment('item-a', { submissionId: 'c-1', text: 'see', attachmentIds: [id] }, 'owner', 'owner');
    const after = await call(route, { method: 'GET', query: { attachmentId: id, workspaceId: 'ws-a' }, headers: { 'x-pmux-token': 't' } });
    expect(after.statusCode).toBe(200);
    expect(after.raw.equals(PNG)).toBe(true);
  });
});
