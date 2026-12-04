import fs from 'fs';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// mc-receipts R2b r1 finding 2: a workspace delete closes Mission Control work only with the delete dialog's explicit
// confirmation, `closeMissionWork: true` in the DELETE body. The web's auto-delete of an empty workspace sends none.

const fx = vi.hoisted(() => ({ deleteWorkspace: vi.fn(async (_id: string, _options?: { closeMissionWork?: boolean }) => true) }));

vi.mock('@/lib/human-mutation', () => ({ authorizeHumanMutation: vi.fn(async () => true) }));
vi.mock('@/lib/workspace-store', () => ({
  WorkspaceStoreUnreadableError: class extends Error {},
  deleteWorkspace: fx.deleteWorkspace,
  renameWorkspace: vi.fn(),
  setWorkspaceGroup: vi.fn(),
  updateWorkspaceOrchestration: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));

const call = async (body: unknown) => {
  const { default: handler } = await import('@/pages/api/workspace/[workspaceId]');
  const state = { statusCode: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.statusCode = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
    end() { return this; },
    setHeader() { return this; },
  };
  await handler({ method: 'DELETE', query: { workspaceId: 'ws-a' }, body, headers: {} } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return state;
};

beforeEach(() => {
  fx.deleteWorkspace.mockClear();
});

describe('DELETE /api/workspace/<id> and closeMissionWork', () => {
  it.each([
    ['no body', undefined, false],
    ['an empty body', '', false],
    ['a body without the field', {}, false],
    ['closeMissionWork: false', { closeMissionWork: false }, false],
    ['closeMissionWork: true', { closeMissionWork: true }, true],
  ] as const)('%s deletes with closeMissionWork %s', async (_label, body, expected) => {
    expect((await call(body)).statusCode).toBe(204);
    expect(fx.deleteWorkspace).toHaveBeenCalledWith('ws-a', { closeMissionWork: expected });
  });

  it.each([
    [{ closeMissionWork: 'yes' }, 'closeMissionWork must be true or false, got "yes"'],
    [{ closeMissionWork: 1 }, 'closeMissionWork must be true or false, got 1'],
    [['closeMissionWork'], 'the DELETE body must be a JSON object, got an array'],
    [42, 'the DELETE body must be a JSON object, got number'],
  ])('refuses %j with 400 naming what it got, and deletes nothing', async (body, error) => {
    const state = await call(body);
    expect(state).toEqual({ statusCode: 400, body: { error, code: 'invalid-body' } });
    expect(fx.deleteWorkspace).not.toHaveBeenCalled();
  });
});

describe('the web client', () => {
  it('sends the body only when asked: the dialog\'s delete carries closeMissionWork, a bare delete carries none', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { default: useWorkspaceStore } = await import('@/hooks/use-workspace-store');
      expect(await useWorkspaceStore.getState().deleteWorkspace('ws-a')).toBe(true);
      expect(await useWorkspaceStore.getState().deleteWorkspace('ws-b', { closeMissionWork: true })).toBe(true);
      expect(fetchMock.mock.calls).toEqual([
        ['/api/workspace/ws-a', { method: 'DELETE' }],
        ['/api/workspace/ws-b', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{"closeMissionWork":true}' }],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // The node test run has no DOM to click the dialog or mount the effect: the two call sites are read from source.
  it('the delete dialog sends closeMissionWork: true; the auto-delete of an empty workspace sends nothing', () => {
    const sidebar = fs.readFileSync(path.resolve('src/components/layout/sidebar.tsx'), 'utf8');
    expect(sidebar.match(/deleteWorkspace\([^)]*\)/g)).toEqual(['deleteWorkspace(id, { closeMissionWork: true })']);
    const auto = fs.readFileSync(path.resolve('src/hooks/use-auto-delete-empty-workspace.ts'), 'utf8');
    expect(auto.match(/deleteWorkspace\([^)]*\)/g)).toEqual(['deleteWorkspace(deletedId)', 'deleteWorkspace(deletedId)']);
    expect(auto).not.toContain('closeMissionWork');
  });
});
