import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The S5d r1 gate: a tmux reset over an unknown session list resets nothing and says so (503), so the reset page never
// shows "done" for a kill and a re-init that may not have run.

const fx = vi.hoisted(() => ({
  listSessions: vi.fn(async (): Promise<string[] | null> => []),
  killServer: vi.fn(async () => {}),
  scanSessions: vi.fn(async () => {}),
  applyConfig: vi.fn(async () => {}),
  initWorkspaceStore: vi.fn(async () => {}),
  autoResumeOnStartup: vi.fn(async () => {}),
  rescan: vi.fn(async () => {}),
}));
vi.mock('@/lib/human-mutation', () => ({ authorizeHumanMutation: async () => true }));
vi.mock('@/lib/tmux', () => ({ listSessions: fx.listSessions, killServer: fx.killServer, scanSessions: fx.scanSessions, applyConfig: fx.applyConfig }));
vi.mock('@/lib/orchestration-mapping-lock', () => ({ withOrchestrationReset: (work: () => Promise<unknown>) => work() }));
vi.mock('@/lib/workspace-store', () => ({ initWorkspaceStore: fx.initWorkspaceStore }));
vi.mock('@/lib/auto-resume', () => ({ autoResumeOnStartup: fx.autoResumeOnStartup }));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ rescan: fx.rescan }) }));

const reset = async () => {
  const { default: handler } = await import('@/pages/api/tmux/reset');
  const out = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { out.status = code; return res; },
    json(body: unknown) { out.body = body; return res; },
    setHeader() { return res; },
  } as unknown as NextApiResponse;
  await handler({ method: 'POST' } as NextApiRequest, res);
  return out;
};

describe('POST /api/tmux/reset and the session list', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('refuses an unknown list with 503 before any kill or re-init', async () => {
    fx.listSessions.mockResolvedValueOnce(null);
    expect(await reset()).toEqual({
      status: 503,
      body: { error: 'tmux-state-unknown', reason: 'the session list is unknown; nothing was reset' },
    });
    for (const step of [fx.killServer, fx.scanSessions, fx.applyConfig, fx.initWorkspaceStore, fx.autoResumeOnStartup, fx.rescan]) {
      expect(step).not.toHaveBeenCalled();
    }
  });

  it('resets a known empty list and answers killed 0', async () => {
    fx.listSessions.mockResolvedValueOnce([]);
    expect(await reset()).toEqual({ status: 200, body: { killed: 0 } });
    expect(fx.killServer).toHaveBeenCalledTimes(1);
    expect(fx.rescan).toHaveBeenCalledTimes(1);
  });

  it('resets a known list and answers its count', async () => {
    fx.listSessions.mockResolvedValueOnce(['pt-a', 'pt-b', 'pt-c']);
    expect(await reset()).toEqual({ status: 200, body: { killed: 3 } });
    expect(fx.killServer).toHaveBeenCalledTimes(1);
    expect(fx.initWorkspaceStore).toHaveBeenCalledWith(true);
  });
});
