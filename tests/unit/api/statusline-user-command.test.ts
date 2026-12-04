import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentExecRequest } from '@/lib/agent-side/types';

// S5a: the user's statusLine command runs through the agent side. Its stdout is the answer also when it exits
// non-zero (as before); a command that cannot start rejects.

vi.mock('@/lib/cli-token', () => ({ verifyCliToken: () => true, verifyTokenValue: () => true }));
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

describe('runUserCommand', () => {
  afterEach(() => setAgentSide(LOCAL_AGENT_SIDE));

  it('passes the input on stdin and answers stdout', async () => {
    const { runUserCommand } = await import('@/pages/api/status/statusline');
    expect(await runUserCommand('cat; printf "|done"', '{"a":1}')).toBe('{"a":1}|done');
  });

  it('answers stdout when the command exits non-zero', async () => {
    const { runUserCommand } = await import('@/pages/api/status/statusline');
    expect(await runUserCommand('printf partial; printf why >&2; exit 3', '')).toBe('partial');
  });

  it('answers the partial stdout when a signal ends the command (S5a r1 F2)', async () => {
    const { runUserCommand } = await import('@/pages/api/status/statusline');
    expect(await runUserCommand('printf partial; kill -TERM $$', '')).toBe('partial');
  });

  it('runs as sh -c through the agent side', async () => {
    const calls: IAgentExecRequest[] = [];
    setAgentSide({ ...LOCAL_AGENT_SIDE, exec: async (request) => { calls.push(request); return { stdout: 'line', stderr: '' }; } });
    const { runUserCommand } = await import('@/pages/api/status/statusline');
    expect(await runUserCommand('my-status', 'in')).toBe('line');
    expect(calls).toEqual([{ file: 'sh', args: ['-c', 'my-status'], input: 'in', timeoutMs: 5_000, maxBuffer: 1024 * 1024 }]);
  });

  it('rejects when the command cannot start (no exit code)', async () => {
    setAgentSide({ ...LOCAL_AGENT_SIDE, exec: async () => { throw Object.assign(new Error('spawn sh ENOENT'), { code: 'ENOENT' }); } });
    const { runUserCommand } = await import('@/pages/api/status/statusline');
    await expect(runUserCommand('x', '')).rejects.toThrow('ENOENT');
  });
});
