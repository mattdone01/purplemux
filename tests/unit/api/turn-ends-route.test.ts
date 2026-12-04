import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnEndError } from '@/lib/turn-end-service';
import { callRoute } from './leases-harness';

// `purplemux done` (ADR-0044): each refusal answers its status and code, with its details (#196 r1 (7)).

const done = vi.hoisted(() => vi.fn());
const caller = { workspaceId: 'ws-1', tabId: 'tab-w1', verified: true, admin: false };

vi.mock('@/lib/turn-end-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/turn-end-service')>()),
  getTurnEndService: async () => ({ done }),
}));
vi.mock('@/lib/lease-http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/lease-http')>()),
  requireCaller: async () => caller,
}));

const post = async (body: Record<string, unknown>) => callRoute((await import('@/pages/api/cli/turn-ends')).default, { method: 'POST', body });

beforeEach(() => {
  done.mockReset();
});

describe('POST /api/cli/turn-ends', () => {
  it('passes the named fields only, and answers the row', async () => {
    done.mockResolvedValue({ verdict: 'DONE' });
    expect(await post({ verdict: 'DONE', cwd: '/w', gateLog: '/w/g.log', extra: 1 })).toMatchObject({ status: 200, body: { row: { verdict: 'DONE' } } });
    expect(done).toHaveBeenCalledWith(caller, { verdict: 'DONE', cwd: '/w', gateLog: '/w/g.log', story: undefined, head: undefined, reason: undefined });
  });

  it('answers a check that could not run with 409, its code and the failures', async () => {
    const failures = [{ check: 'range', measured: 'm', expected: 'e', unavailable: true as const }];
    done.mockRejectedValue(new TurnEndError('turn-end-check-unavailable', 'not checked', { failures }));
    expect(await post({ verdict: 'DONE' })).toEqual({ status: 409, headers: {}, body: { failures, error: 'not checked', code: 'turn-end-check-unavailable' } });
  });

  it.each([['turn-end-invalid', 400], ['turn-end-refused', 422], ['turn-end-no-turn', 409], ['forbidden', 403]] as const)('answers %s with %i', async (code, status) => {
    done.mockRejectedValue(new TurnEndError(code, `why ${code}`));
    expect(await post({})).toMatchObject({ status, body: { error: `why ${code}`, code } });
  });
});
