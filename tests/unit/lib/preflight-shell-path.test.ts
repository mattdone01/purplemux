import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentExecRequest } from '@/lib/agent-side/types';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { defaultShell, LOGIN_SHELL_BASE_PATH } from '@/lib/shell-env';

// later_S8a4_notes item (2): the login-shell PATH probe runs on the agent side. In service-user mode it runs the
// agents' login shell (the runner's $SHELL, else its passwd entry), never the server's own shell, and a failed probe
// falls back to the PATH floor, never the server's PATH.

const side = vi.hoisted(() => ({ requests: [] as unknown[], answer: async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: '', stderr: '' }) }));

vi.mock('@/lib/agent-side', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent-side')>()),
  agentSide: () => ({
    exec: (request: unknown) => {
      side.requests.push(request);
      return side.answer();
    },
  }),
}));

const { initShellPath, getShellPath } = await import('@/lib/preflight');

const probe = async (): Promise<{ path: string; request: IAgentExecRequest }> => {
  side.requests = [];
  await initShellPath();
  expect(side.requests).toHaveLength(1);
  return { path: await getShellPath(), request: side.requests[0] as IAgentExecRequest };
};

describe('the login-shell PATH probe', () => {
  beforeEach(() => {
    side.answer = async () => ({ stdout: '/home/agent/.local/bin:/usr/bin\n', stderr: '' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('in service-user mode runs the agent side\'s login shell, with no SHELL from the server', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const { path: found, request } = await probe();
    expect(found).toBe('/home/agent/.local/bin:/usr/bin');
    expect(request.file).toBe('/bin/sh');
    expect(request.args).toEqual(['-c', 's="${SHELL:-}"; [ -n "$s" ] || s="$(getent passwd "$(id -u)" | cut -d: -f7)"; exec "${s:-/bin/sh}" -ilc \'echo -n "$PATH"\'']);
    expect(request.envBase).toBe('shell');
    expect(request.env).toEqual({ DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTARTED: 'true' });
  });

  it('in service-user mode a failed probe falls back to the PATH floor, never the server\'s PATH', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    side.answer = async () => {
      throw Object.assign(new Error('no shell'), { code: 'ENOENT' });
    };
    expect((await probe()).path).toBe(LOGIN_SHELL_BASE_PATH);
    expect(LOGIN_SHELL_BASE_PATH).not.toBe(PRISTINE_ENV.PATH);
  });

  it('in single-user mode runs the server\'s own shell, and falls back to its PATH, as before', async () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    const shell = os.userInfo().shell || defaultShell();
    const { path: found, request } = await probe();
    expect(found).toBe('/home/agent/.local/bin:/usr/bin');
    expect(request.file).toBe(shell);
    expect(request.args).toEqual(['-ilc', 'echo -n "$PATH"']);
    expect(request.env).toEqual({ SHELL: shell, DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTARTED: 'true' });
    side.answer = async () => {
      throw new Error('no shell');
    };
    expect((await probe()).path).toBe(PRISTINE_ENV.PATH || '');
  });

  it('the service-user script, run by sh, execs the side\'s $SHELL with -ilc and the PATH echo', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    const { request } = await probe();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-shell-'));
    try {
      const shell = path.join(dir, 'agent-shell');
      fs.writeFileSync(shell, '#!/bin/sh\nprintf "%s|" "$@"\n', { mode: 0o755 });
      const env: NodeJS.ProcessEnv = { SHELL: shell, PATH: '/usr/bin:/bin', NODE_ENV: 'test' };
      const run = spawnSync(request.file, request.args, { env, encoding: 'utf-8' });
      expect(run.stdout).toBe('-ilc|echo -n "$PATH"|');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // #202 r1 (2): an interactive bash ignores the timeout's SIGTERM, prints the whole PATH, then exits 0.
  it.each(['agent', ''])('takes the PATH of a probe that exited 0 after its timeout (PMUX_AGENT_USER=%j)', async (user) => {
    vi.stubEnv('PMUX_AGENT_USER', user);
    side.answer = async () => {
      throw Object.assign(new Error('Command timed out after 5000 ms'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM', stdout: '/late/bin:/usr/bin\n', exitedZeroAfterTimeout: true });
    };
    expect((await probe()).path).toBe('/late/bin:/usr/bin');
  });

  it.each([
    ['a timeout that did not exit 0', { stdout: '/partial/bin' }],
    ['an exit 0 after the timeout with nothing printed', { stdout: '\n', exitedZeroAfterTimeout: true }],
  ])('falls back on %s', async (_name, over) => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    side.answer = async () => {
      throw Object.assign(new Error('Command timed out after 5000 ms'), { code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM', ...over });
    };
    expect((await probe()).path).toBe(LOGIN_SHELL_BASE_PATH);
  });
});
