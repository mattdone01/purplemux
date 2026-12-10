import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signSessionToken } from '@/lib/auth';
import { clearAuthCredentials, setAuthCredentials } from '@/lib/auth-secret-holder';
import { broadcastMissionUpdate, resetMissionSnapshotCacheForTests } from '@/lib/mission-control-broadcast';
import type { IMissionSnapshot } from '@/types/mission-control';

const runtime = vi.hoisted(() => ({
  getMissionOwnerSnapshot: vi.fn<() => Promise<IMissionSnapshot>>(),
}));

vi.mock('@/lib/mission-control-runtime', () => runtime);

const makeSnapshot = (cursor: number, generatedAt: number): IMissionSnapshot => ({
  schemaVersion: 1,
  cursor,
  generatedAt,
  workspaces: [],
  runs: [],
  items: [],
  answers: [],
  deliveries: [],
  recentEvents: [],
  bootstrap: null,
});

const fakeResponse = () => {
  const state = { statusCode: 0, body: undefined as unknown, ended: false, headers: {} as Record<string, unknown> };
  const res = {
    status(code: number) { state.statusCode = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
    end() { state.ended = true; return this; },
    setHeader(name: string, value: unknown) { state.headers[name] = value; return this; },
  } as unknown as NextApiResponse;
  return { state, res };
};

describe('GET /api/mission-control ETag and conditional 304', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetMissionSnapshotCacheForTests();
    setAuthCredentials({ passwordHash: 'hash', secret: 'mission-control-etag-test-secret-at-least-32-bytes' });
  });

  afterEach(() => {
    clearAuthCredentials();
    resetMissionSnapshotCacheForTests();
  });

  it('serves ETag with Cache-Control: no-store, returns 304 when unchanged, and 200 after a mutation', async () => {
    const { default: handler } = await import('@/pages/api/mission-control/index');
    const token = await signSessionToken();

    runtime.getMissionOwnerSnapshot.mockResolvedValueOnce(makeSnapshot(5, 1_000));
    const first = fakeResponse();
    await handler({ method: 'GET', headers: { cookie: `session-token=${token}` } } as unknown as NextApiRequest, first.res);
    expect(first.state.statusCode).toBe(200);
    expect(first.state.headers['Cache-Control']).toBe('no-store');
    const etag = first.state.headers.ETag as string;
    expect(etag).toMatch(/^W\/"[a-f0-9]{24}"$/);

    const conditional = fakeResponse();
    await handler({
      method: 'GET',
      headers: { cookie: `session-token=${token}`, 'if-none-match': etag },
    } as unknown as NextApiRequest, conditional.res);
    expect(conditional.state.statusCode).toBe(304);
    expect(conditional.state.ended).toBe(true);
    expect(conditional.state.body).toBeUndefined();
    expect(conditional.state.headers['Cache-Control']).toBe('no-store');
    expect(conditional.state.headers.ETag).toBe(etag);
    expect(runtime.getMissionOwnerSnapshot).toHaveBeenCalledTimes(1);

    // After a mutation invalidates the cache and cursor advances, the old ETag gets a fresh 200.
    broadcastMissionUpdate({ cursor: 6 });
    runtime.getMissionOwnerSnapshot.mockResolvedValueOnce(makeSnapshot(6, 2_000));
    const afterMutation = fakeResponse();
    await handler({
      method: 'GET',
      headers: { cookie: `session-token=${token}`, 'if-none-match': etag },
    } as unknown as NextApiRequest, afterMutation.res);
    expect(afterMutation.state.statusCode).toBe(200);
    expect((afterMutation.state.body as IMissionSnapshot).cursor).toBe(6);
    expect(afterMutation.state.headers.ETag).not.toBe(etag);
  });
});
