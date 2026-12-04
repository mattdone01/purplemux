import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Token scoping: GET /api/cli/mission-control with a service token serves the snapshot without its sign-in
// fields, its tokens and the attachments' host paths; a tab's read is unchanged.

const scope = vi.hoisted(() => ({ value: null as Record<string, unknown> | null }));
vi.mock('@/lib/workspace-token', () => ({ resolveCliScope: () => scope.value }));
vi.mock('@/lib/cli-utils', () => ({ canAccessWorkspace: async () => true }));
vi.mock('@/lib/workspace-store', () => ({ getWorkspaceById: async (id: string) => ({ id }) }));
const role = vi.hoisted(() => ({ holder: null as null | { workspaceId: string; tabId: string } }));
vi.mock('@/lib/role-holders', () => ({
  defaultRoleHolderDeps: async () => ({}),
  resolveRole: async () => (role.holder
    ? { role: 'owner-chat', status: 'held', source: 's', holder: { ...role.holder, workspaceName: null, tabName: null, live: true } }
    : { role: 'owner-chat', status: 'unheld', reason: 'unset', detail: 'unset', source: 's', workspaceId: null }),
}));
vi.mock('@/lib/mission-control-runtime', () => ({
  getMissionOrphanedTotals: async () => ({ orphanedTotal: 205, orphanedByWorkspace: [{ workspaceId: 'ws-gone', count: 205 }] }),
  getMissionSnapshot: async () => ({
    orphanedTotal: 0,
    orphanedByWorkspace: [],
    items: [{ id: 'i1', binding: { tabId: 'tab-a', sessionId: 'claude-uuid' } }],
    answers: [{ id: 'a1', answeredBy: 'human', mission_answer_auth: { jti: 'j', device: 'phone', address: '100.64.0.1' } }],
  }),
}));
vi.mock('@/lib/mission-control-store', () => ({
  getMissionControlStore: () => ({
    thread: { attachmentsOfAnswers: () => new Map([['a1', [{ id: 'f', filename: 'f.png', size: 1, mime: 'image/png', createdAt: 0, url: '/u', path: '/home/x/f.png' }]]]) },
    humanInboxPolicy: () => 'normal',
  }),
}));

const read = async () => {
  const { default: handler } = await import('@/pages/api/cli/mission-control/index');
  const out = { status: 0, body: undefined as unknown };
  const res = {
    setHeader() { return res; },
    status(code: number) { out.status = code; return res; },
    json(body: unknown) { out.body = body; return res; },
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', query: { workspaceId: 'ws-a' }, headers: {} } as unknown as NextApiRequest, res);
  return out;
};

describe('GET /api/cli/mission-control', () => {
  beforeEach(() => { scope.value = null; role.holder = null; });

  it('serves a service token the snapshot without sign-in fields, tokens or host paths', async () => {
    scope.value = { type: 'service', name: 'owner-page' };
    expect(await read()).toEqual({ status: 200, body: {
      orphanedTotal: 0,
      orphanedByWorkspace: [],
      orphanedScope: 'workspace',
      items: [{ id: 'i1', binding: { tabId: 'tab-a' } }],
      answers: [{ id: 'a1', answeredBy: 'human', attachments: [{ id: 'f', filename: 'f.png', size: 1, mime: 'image/png', createdAt: 0, url: '/u' }] }],
      humanInboxPolicy: 'normal',
    } });
  });

  it('serves a tab the snapshot as before, host paths included', async () => {
    scope.value = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-a', tabVerified: true };
    const { body } = await read() as { body: { answers: Array<Record<string, unknown>>; items: Array<{ binding: Record<string, unknown> }> } };
    expect(body.answers[0].mission_answer_auth).toEqual({ jti: 'j', device: 'phone', address: '100.64.0.1' });
    expect(body.answers[0].attachments).toEqual([expect.objectContaining({ path: '/home/x/f.png' })]);
    expect(body.items[0].binding.sessionId).toBe('claude-uuid');
  });

  it('R8c: the owner-chat holder\'s tab reads the fleet\'s orphaned totals; any other tab reads its workspace\'s', async () => {
    role.holder = { workspaceId: 'ws-a', tabId: 'tab-chat' };
    scope.value = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-chat', tabVerified: true };
    expect((await read()).body).toMatchObject({ orphanedTotal: 205, orphanedByWorkspace: [{ workspaceId: 'ws-gone', count: 205 }], orphanedScope: 'fleet' });
    scope.value = { type: 'workspace', workspaceId: 'ws-a', tabId: 'tab-a', tabVerified: true };
    expect((await read()).body).toMatchObject({ orphanedTotal: 0, orphanedByWorkspace: [], orphanedScope: 'workspace' });
  });
});
