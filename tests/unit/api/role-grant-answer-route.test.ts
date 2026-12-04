import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// mc-receipts R7: the human answer route runs the role-grant step after it stores the answer, never inside that
// transaction; a replay runs it too (the step writes nothing twice). Any other item does not. Every id is invented.

const calls = vi.hoisted(() => ({ settled: [] as string[], proposals: [] as string[], order: [] as string[] }));
const stored = vi.hoisted(() => ({ replayed: false, itemId: 'role-grant-0123456789abcdef01234567' }));
vi.mock('@/lib/mission-control-http', () => ({
  requireMissionHuman: async () => 'user',
  requireMissionHumanSession: async () => ({ actor: 'user', sessionId: null, client: { remoteAddr: null, userAgent: null, device: 'unknown' } }),
  requireMissionSameOrigin: () => undefined,
  setMissionHeaders: () => undefined,
  sendMissionError: (res: NextApiResponse, err: unknown) => res.status(500).json({ error: String(err) }),
}));
vi.mock('@/lib/mission-control-validation', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/mission-control-validation')>(),
  parseMissionAnswer: (body: unknown) => body,
}));
vi.mock('@/lib/mission-control-store', () => ({
  getMissionControlStore: () => ({
    submitAnswer: (itemId: string) => {
      calls.order.push('stored');
      return { replayed: stored.replayed, item: { id: itemId, workspaceId: 'ws-desk', context: '' }, answer: { optionIds: ['yes'], actor: 'user' } };
    },
  }),
}));
vi.mock('@/lib/role-grant-service', () => ({ settleRoleGrantSoon: (itemId: string) => { calls.order.push('step'); calls.settled.push(itemId); } }));
vi.mock('@/lib/so-proposal-service', () => ({ settleProposalSoon: (itemId: string) => { calls.proposals.push(itemId); } }));
vi.mock('@/lib/curator-routing-service', () => ({ curatorOnMissionAnswer: async () => undefined }));

const call = async (itemId: string) => {
  const out = { status: 0 };
  const res = { setHeader() { return this; }, status(code: number) { out.status = code; return this; }, json() { return this; } } as unknown as NextApiResponse;
  const { default: handler } = await import('@/pages/api/mission-control/items/[itemId]/answers');
  await handler({ method: 'POST', query: { itemId }, body: {}, headers: {} } as unknown as NextApiRequest, res);
  return out;
};

beforeEach(() => {
  calls.settled = [];
  calls.proposals = [];
  calls.order = [];
  stored.replayed = false;
});

describe('the answer route runs the role-grant step after the answer is stored', () => {
  it('a role-grant- item: the step runs after the store, on a fresh answer and on a replay; no proposal step', async () => {
    expect((await call(stored.itemId)).status).toBe(201);
    await vi.waitFor(() => expect(calls.settled).toEqual([stored.itemId]));
    expect(calls.order).toEqual(['stored', 'step']);
    stored.replayed = true;
    expect((await call(stored.itemId)).status).toBe(200);
    await vi.waitFor(() => expect(calls.settled).toEqual([stored.itemId, stored.itemId]));
    expect(calls.proposals).toEqual([]);
  });

  it('any other item: no role-grant step', async () => {
    await call('so-proposal-0123456789abcdef01234567');
    await call('nd-0123');
    await vi.waitFor(() => expect(calls.proposals).toEqual(['so-proposal-0123456789abcdef01234567']));
    expect(calls.settled).toEqual([]);
  });
});
