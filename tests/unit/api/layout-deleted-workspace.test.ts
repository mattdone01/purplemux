import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// G3 r1 #1: a UI layout fetch for a workspace the store does not list is a 404 that names it, never a new layout.

const deps = vi.hoisted(() => {
  class WorkspaceNotListedError extends Error {
    readonly code = 'workspace-not-found' as const;
    constructor(readonly workspaceId: string) {
      super(`workspace ${workspaceId} is not in the workspace store; no layout or session is made for it`);
    }
  }
  return { getLayout: vi.fn(), WorkspaceNotListedError };
});
vi.mock('@/lib/layout-store', () => ({ getLayout: deps.getLayout, patchLayout: vi.fn(), WorkspaceNotListedError: deps.WorkspaceNotListedError }));
vi.mock('@/lib/workspace-store', () => ({ getWorkspaceById: vi.fn(async () => undefined), getActiveWorkspaceId: vi.fn() }));
vi.mock('@/lib/mission-control-http', () => ({ requireMissionHuman: vi.fn(async () => undefined), sendMissionError: vi.fn() }));
vi.mock('@/lib/workspace-layout-read', () => ({ readWorkspaceLayout: vi.fn() }));

const call = async () => {
  const { default: handler } = await import('@/pages/api/layout');
  const result = { code: 0, body: undefined as unknown };
  const res = { status(code: number) { result.code = code; return this; }, json(body: unknown) { result.body = body; return this; } } as unknown as NextApiResponse;
  await handler({ method: 'GET', query: { workspace: 'ws-lxdAlh' }, headers: {} } as unknown as NextApiRequest, res);
  return result;
};

describe('GET /api/layout for a deleted workspace (G3)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('answers 404 with the workspace id', async () => {
    deps.getLayout.mockRejectedValue(new deps.WorkspaceNotListedError('ws-lxdAlh'));
    expect(await call()).toEqual({
      code: 404,
      body: { error: 'workspace ws-lxdAlh is not in the workspace store; no layout or session is made for it', code: 'workspace-not-found', workspaceId: 'ws-lxdAlh' },
    });
  });

  it('any other failure stays a 500', async () => {
    deps.getLayout.mockRejectedValue(new Error('disk full'));
    expect((await call()).code).toBe(500);
  });
});

describe('resolveFirstPaneId (G3)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('is null for a workspace the store does not list, and makes nothing', async () => {
    deps.getLayout.mockRejectedValue(new deps.WorkspaceNotListedError('ws-gone'));
    const { resolveFirstPaneId } = await import('@/lib/cli-utils');
    expect(await resolveFirstPaneId('ws-gone')).toBeNull();
  });

  it('passes any other failure on', async () => {
    deps.getLayout.mockRejectedValue(new Error('unreadable'));
    const { resolveFirstPaneId } = await import('@/lib/cli-utils');
    await expect(resolveFirstPaneId('ws-x')).rejects.toThrow('unreadable');
  });

  it('is the first pane of a listed workspace', async () => {
    deps.getLayout.mockResolvedValue({ root: { type: 'pane', id: 'pane-1', tabs: [], activeTabId: null }, activePaneId: 'pane-1' });
    const { resolveFirstPaneId } = await import('@/lib/cli-utils');
    expect(await resolveFirstPaneId('ws-live')).toBe('pane-1');
  });
});
