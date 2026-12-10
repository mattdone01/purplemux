import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { broadcastMissionUpdate, resetMissionSnapshotCacheForTests } from '@/lib/mission-control-broadcast';

const state = vi.hoisted(() => ({
  scope: { type: 'admin' } as Record<string, unknown>,
  holder: null as null | { workspaceId: string; tabId: string },
  stamp: '1:10:1',
  cursor: 10,
  generatedAt: 1_000,
  snapshotCalls: 0,
  lastOptions: undefined as unknown,
}));

vi.mock('@/lib/workspace-token', () => ({ resolveCliScope: () => state.scope }));
vi.mock('@/lib/cli-utils', () => ({ canAccessWorkspace: async () => true }));
vi.mock('@/lib/workspace-store', () => ({ getWorkspaceById: async (id: string) => ({ id }) }));
vi.mock('@/lib/role-holders', () => ({
  defaultRoleHolderDeps: async () => ({}),
  resolveRole: async () => (state.holder
    ? { role: 'owner-chat', status: 'held', source: 's', holder: { ...state.holder, workspaceName: null, tabName: null, live: true } }
    : { role: 'owner-chat', status: 'unheld', reason: 'unset', detail: 'unset', source: 's', workspaceId: null }),
}));
vi.mock('@/lib/mission-control-runtime', () => ({
  getMissionOrphanedTotals: async () => ({ orphanedTotal: 7, orphanedByWorkspace: [{ workspaceId: 'ws-gone', count: 7 }] }),
  getMissionSnapshot: async (_workspaceId: string, options?: unknown) => {
    state.snapshotCalls += 1;
    state.lastOptions = options;
    return {
      schemaVersion: 1,
      cursor: state.cursor,
      generatedAt: state.generatedAt,
      workspaces: [],
      runs: [],
      items: [{ id: 'i1', binding: { tabId: 'tab-a', sessionId: 'secret-session' } }],
      answers: [{ id: 'a1', answeredBy: 'human', mission_answer_auth: { jti: 'j' } }],
      deliveries: [],
      recentEvents: [],
      bootstrap: null,
      orphanedTotal: 0,
      orphanedByWorkspace: [],
    };
  },
}));
vi.mock('@/lib/mission-control-store', () => ({
  getMissionControlStore: () => ({
    changeStamp: () => state.stamp,
    thread: { attachmentsOfAnswers: () => new Map([['a1', [{ id: 'f', filename: 'f.png', size: 1, mime: 'image/png', createdAt: 0, url: '/u', path: '/host/f.png' }]]]) },
    humanInboxPolicy: () => 'normal',
  }),
}));

const callRoute = async (query: Record<string, string> = { workspaceId: 'ws-a' }, headers: Record<string, string> = {}) => {
  const { default: handler } = await import('@/pages/api/cli/mission-control/index');
  const out = { status: 0, body: undefined as unknown, rawBuffer: null as Buffer | null, ended: false, headers: {} as Record<string, unknown> };
  const res = {
    setHeader(name: string, value: unknown) { out.headers[name] = value; return res; },
    status(code: number) { out.status = code; return res; },
    send(buf: Buffer) { out.rawBuffer = buf; out.body = JSON.parse(buf.toString('utf-8')); return res; },
    json(body: unknown) { out.body = body; return res; },
    end() { out.ended = true; return res; },
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', query, headers } as unknown as NextApiRequest, res);
  return out;
};

describe('GET /api/cli/mission-control caching, ETag 304, and closedLimit', () => {
  beforeEach(() => {
    resetMissionSnapshotCacheForTests();
    state.scope = { type: 'admin' };
    state.holder = null;
    state.stamp = '1:10:1';
    state.cursor = 10;
    state.generatedAt = 1_000;
    state.snapshotCalls = 0;
    state.lastOptions = undefined;
  });

  afterEach(() => {
    resetMissionSnapshotCacheForTests();
  });

  it('caches repeated requests on the same store stamp, serves pre-serialized buffers and 304, and busts on stamp or broadcast change', async () => {
    const first = await callRoute();
    expect(first.status).toBe(200);
    expect(first.rawBuffer).toBeInstanceOf(Buffer);
    expect(state.snapshotCalls).toBe(1);
    const etag = first.headers.ETag as string;
    expect(etag).toMatch(/^W\/"[a-f0-9]{24}"$/);

    // Second hit with same stamp serves from cache without calling getMissionSnapshot again.
    const second = await callRoute();
    expect(second.status).toBe(200);
    expect(second.rawBuffer).toBe(first.rawBuffer);
    expect(state.snapshotCalls).toBe(1);

    // Conditional request returns 304 with zero rebuilds.
    const notModified = await callRoute({ workspaceId: 'ws-a' }, { 'if-none-match': etag });
    expect(notModified.status).toBe(304);
    expect(notModified.ended).toBe(true);
    expect(state.snapshotCalls).toBe(1);

    // Store write stamp advancing immediately invalidates cache.
    state.stamp = '1:11:1';
    state.cursor = 11;
    const afterWrite = await callRoute({ workspaceId: 'ws-a' }, { 'if-none-match': etag });
    expect(afterWrite.status).toBe(200);
    expect((afterWrite.body as { cursor: number }).cursor).toBe(11);
    expect(afterWrite.headers.ETag).not.toBe(etag);
    expect(state.snapshotCalls).toBe(2);

    // broadcastMissionUpdate also invalidates immediately even if stamp were unchanged.
    broadcastMissionUpdate({ cursor: 12 });
    state.cursor = 12;
    const afterBroadcast = await callRoute();
    expect((afterBroadcast.body as { cursor: number }).cursor).toBe(12);
    expect(state.snapshotCalls).toBe(3);
  });

  it('isolates cached payloads across service tokens, regular tabs, and owner-chat fleet scope', async () => {
    state.scope = { type: 'service', name: 'board' };
    const svc = await callRoute();
    expect((svc.body as { answers: Array<{ attachments: Array<{ path?: string }> }> }).answers[0].attachments[0].path).toBeUndefined();

    state.scope = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-a', tabVerified: true };
    const tab = await callRoute();
    expect((tab.body as { answers: Array<{ attachments: Array<{ path?: string }> }> }).answers[0].attachments[0].path).toBe('/host/f.png');
    expect((tab.body as { orphanedScope: string }).orphanedScope).toBe('workspace');

    state.holder = { workspaceId: 'ws-a', tabId: 'tab-chat' };
    state.scope = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-chat', tabVerified: true };
    const chat = await callRoute();
    expect((chat.body as { orphanedScope: string; orphanedTotal: number }).orphanedScope).toBe('fleet');
    expect((chat.body as { orphanedTotal: number }).orphanedTotal).toBe(7);
    expect(state.snapshotCalls).toBe(3);
  });

  it('passes optional closedLimit through and rejects invalid closedLimit with 400', async () => {
    const ok = await callRoute({ workspaceId: 'ws-a', closedLimit: '25' });
    expect(ok.status).toBe(200);
    expect(state.lastOptions).toEqual({ closedLimit: 25 });

    const bad = await callRoute({ workspaceId: 'ws-a', closedLimit: '-5' });
    expect(bad.status).toBe(400);
    const badText = await callRoute({ workspaceId: 'ws-a', closedLimit: 'abc' });
    expect(badText.status).toBe(400);
  });
});
