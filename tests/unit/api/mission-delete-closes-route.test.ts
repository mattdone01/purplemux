import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MissionControlError } from '@/lib/mission-control-errors';

// mc-receipts R3 (design §8.2): the read the workspace delete dialog makes. Human session only; reads only.

const human = vi.hoisted(() => ({ require: vi.fn() }));
const store = vi.hoisted(() => ({ deleteCloses: vi.fn() }));

vi.mock('@/lib/mission-control-http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mission-control-http')>();
  return { ...actual, requireMissionHuman: human.require };
});
vi.mock('@/lib/mission-control-store', () => ({ getMissionControlStore: () => store }));

import handler from '@/pages/api/mission-control/delete-closes';

const call = async (method: string, query: Record<string, unknown>) => {
  const state = { status: 0, body: undefined as unknown, headers: {} as Record<string, unknown> };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
    setHeader(name: string, value: unknown) { state.headers[name] = value; return this; },
  } as unknown as NextApiResponse;
  await handler({ method, query, headers: {} } as unknown as NextApiRequest, res);
  return state;
};

beforeEach(() => {
  human.require.mockReset();
  human.require.mockResolvedValue('owner');
  store.deleteCloses.mockReset();
  store.deleteCloses.mockReturnValue({ workspaceId: 'ws-a', questions: [{ itemId: 'q-1', title: 'Pick a port' }], answers: [] });
});

describe('GET /api/mission-control/delete-closes', () => {
  it('answers the store\'s read for the workspace', async () => {
    const result = await call('GET', { workspaceId: ' ws-a ' });
    expect(result.status).toBe(200);
    expect(store.deleteCloses).toHaveBeenCalledWith('ws-a');
    expect(result.body).toEqual({ workspaceId: 'ws-a', questions: [{ itemId: 'q-1', title: 'Pick a port' }], answers: [] });
  });

  it('no session is refused 401 and reads nothing', async () => {
    human.require.mockRejectedValue(new MissionControlError(401, 'unauthorized', 'Authentication required'));
    const result = await call('GET', { workspaceId: 'ws-a' });
    expect(result.status).toBe(401);
    expect(store.deleteCloses).not.toHaveBeenCalled();
  });

  it.each([
    [{}, 'workspaceId is null; it must be one workspace id'],
    [{ workspaceId: ['ws-a', 'ws-b'] }, 'workspaceId is ["ws-a","ws-b"]; it must be one workspace id'],
    [{ workspaceId: '  ' }, 'workspaceId is "  "; it must be one workspace id'],
  ])('a bad workspaceId (%j) is refused 400 with what it measured', async (query, message) => {
    const result = await call('GET', query);
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain(JSON.stringify(message).slice(1, -1));
    expect(store.deleteCloses).not.toHaveBeenCalled();
  });

  it('a write method is refused 405', async () => {
    const result = await call('POST', { workspaceId: 'ws-a' });
    expect(result.status).toBe(405);
    expect(result.headers.Allow).toBe('GET');
  });
});
