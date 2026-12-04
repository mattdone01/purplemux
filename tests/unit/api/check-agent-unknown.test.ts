import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ISessionInfo } from '@/types/timeline';

// #188 r1 (1): an agent that runs with a session the server could not read is a read failure (503), never "running with
// no session": a client that read none restarted the agent over a running session.

const fx = vi.hoisted(() => ({ running: true, info: null as unknown }));
vi.mock('@/lib/tmux', () => ({ hasSession: vi.fn(async () => true), getSessionPanePid: vi.fn(async () => 100) }));
vi.mock('@/lib/process-utils', () => ({ getChildPids: vi.fn(async () => [101]) }));
vi.mock('@/lib/providers', () => ({
  listProviders: () => [{
    id: 'claude', displayName: 'Claude', panelType: 'claude-code',
    isAgentRunning: async () => fx.running, detectActiveSession: async () => fx.info,
  }],
}));

const { default: handler } = await import('@/pages/api/check-agent');

const info = (over: Partial<ISessionInfo>): ISessionInfo => ({ status: 'running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null, ...over });
const get = async () => {
  const answer = { status: 0, body: undefined as unknown };
  const res = {
    status: (code: number) => { answer.status = code; return res; },
    json: (body: unknown) => { answer.body = body; return res; },
    setHeader: () => res,
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', query: { session: 'pt-x' } } as unknown as NextApiRequest, res);
  return answer;
};

beforeEach(() => { fx.running = true; });

describe('GET /api/check-agent', () => {
  it('answers 503 read-failed for a running agent whose session is unknown', async () => {
    fx.info = info({ status: 'unknown' });
    expect(await get()).toEqual({ status: 503, body: { error: 'read-failed', code: 'unreadable' } });
  });

  it('answers the session of a running agent, and none when no agent runs', async () => {
    fx.info = info({ sessionId: 's-1', jsonlPath: '/x/s-1.jsonl' });
    expect(await get()).toMatchObject({ status: 200, body: { running: true, sessionId: 's-1', resumable: true } });
    fx.running = false;
    expect(await get()).toMatchObject({ status: 200, body: { running: false, sessionId: null } });
  });
});
