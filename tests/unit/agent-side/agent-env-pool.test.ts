import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #219 r1 (4): the runner's threadpool key (its unit and its bin set UV_THREADPOOL_SIZE) is the runner's own sizing. A
// child never takes it from the side's environment: a node child would start every thread of it at its first pool call.

vi.mock('@/lib/shell-env', () => ({ buildShellEnv: () => ({ PATH: '/usr/bin:/bin', UV_THREADPOOL_SIZE: '128', SHELL_ONLY: 'yes' }) }));

const { agentEnvOf, SIDE_ONLY_ENV } = await import('@/lib/agent-side/env');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.UV_THREADPOOL_SIZE;
  process.env.UV_THREADPOOL_SIZE = '128';
});
afterEach(() => {
  if (saved === undefined) delete process.env.UV_THREADPOOL_SIZE;
  else process.env.UV_THREADPOOL_SIZE = saved;
});

describe('a child of the agent side never takes the side\'s threadpool size', () => {
  it('names the key', () => {
    expect(SIDE_ONLY_ENV).toEqual(['UV_THREADPOOL_SIZE']);
  });

  it('is absent from every base: the side\'s own environment, the login shell\'s, and a named list that asks for it', () => {
    expect(agentEnvOf(undefined, undefined)).not.toHaveProperty('UV_THREADPOOL_SIZE');
    expect(agentEnvOf('own', {})).not.toHaveProperty('UV_THREADPOOL_SIZE');
    const shell = agentEnvOf('shell', {});
    expect(shell).not.toHaveProperty('UV_THREADPOOL_SIZE');
    expect(shell.SHELL_ONLY).toBe('yes');
    expect(agentEnvOf({ only: ['UV_THREADPOOL_SIZE', 'PATH'] }, {})).toEqual({ PATH: process.env.PATH });
    // The rest of the side's environment still reaches the child.
    expect(agentEnvOf(undefined, undefined).PATH).toBe(process.env.PATH);
  });

  it('a request\'s own change can still set it', () => {
    expect(agentEnvOf(undefined, { UV_THREADPOOL_SIZE: '8' }).UV_THREADPOOL_SIZE).toBe('8');
  });

  it('an exec through the local side runs with no UV_THREADPOOL_SIZE', async () => {
    const done = await LOCAL_AGENT_SIDE.exec({ file: '/usr/bin/env', args: [], timeoutMs: 10_000, maxBuffer: 1 << 20, encoding: 'utf-8' });
    const names = String(done.stdout).split('\n').map((line) => line.split('=')[0]);
    expect(names).toContain('PATH');
    expect(names).not.toContain('UV_THREADPOOL_SIZE');
  });
});
