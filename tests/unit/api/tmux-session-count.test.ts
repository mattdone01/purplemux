import type { NextApiRequest, NextApiResponse } from 'next';
import { describe, expect, it, vi } from 'vitest';

// The S5d r1 gate: the status bar's session count is null when the list is unknown, so the bar shows a dash, never 0.

const fx = vi.hoisted(() => ({ listSessions: vi.fn(async (): Promise<string[] | null> => []) }));
vi.mock('@/lib/tmux', () => ({ listSessions: fx.listSessions }));

const read = async () => {
  const { default: handler } = await import('@/pages/api/system/tmux-sessions');
  const out = { status: 0, body: undefined as unknown };
  const res = { status(code: number) { out.status = code; return res; }, json(body: unknown) { out.body = body; return res; } } as unknown as NextApiResponse;
  await handler({ method: 'GET' } as NextApiRequest, res);
  return out;
};

describe('GET /api/system/tmux-sessions', () => {
  it('counts a known list, and serves null for an unknown one', async () => {
    fx.listSessions.mockResolvedValueOnce(['pt-a', 'pt-b']);
    expect(await read()).toEqual({ status: 200, body: { count: 2 } });
    fx.listSessions.mockResolvedValueOnce(null);
    expect(await read()).toEqual({ status: 200, body: { count: null } });
    fx.listSessions.mockResolvedValueOnce([]);
    expect(await read()).toEqual({ status: 200, body: { count: 0 } });
  });
});
