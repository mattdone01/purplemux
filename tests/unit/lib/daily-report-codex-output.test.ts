import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #170 r1 finding 2: codex writes its -o file as the agents' user. The file lives in the agent home, and the server
// makes its folder, reads it and removes it only through agentSide().files: never with its own fs, never under the
// server's os.tmpdir().

const state = vi.hoisted(() => ({
  calls: [] as Array<[string, ...unknown[]]>,
  home: null as string | null,
  exec: async (): Promise<{ stdout: string; stderr: string }> => ({ stdout: 'from stdout', stderr: '' }),
  read: async (): Promise<string> => '  from the file  \n',
}));

vi.mock('@/lib/agent-side', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent-side')>()),
  agentSide: () => ({
    exec: (request: unknown) => {
      state.calls.push(['exec', request]);
      return state.exec();
    },
    files: {
      mkdir: async (...args: unknown[]) => {
        state.calls.push(['mkdir', ...args]);
      },
      read: (...args: unknown[]) => {
        state.calls.push(['read', ...args]);
        return state.read();
      },
      rm: async (...args: unknown[]) => {
        state.calls.push(['rm', ...args]);
      },
    },
  }),
}));

vi.mock('@/lib/preflight', () => ({ getShellPath: async () => '/usr/bin:/bin' }));

vi.mock('@/lib/homes', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/homes')>();
  return { ...real, agentHome: () => state.home ?? real.agentHome() };
});

const { callCodexCli } = await import('@/lib/stats/codex-summary');

const outputOf = (): string => {
  const request = state.calls.find(([kind]) => kind === 'exec')?.[1] as { args: string[] };
  return request.args[request.args.indexOf('-o') + 1];
};

describe.each([
  ['single-user mode', '', () => os.homedir()],
  ['service-user mode', 'agent', () => '/home/agent'],
])('the codex summary output file, %s', (_mode, agentUser, home) => {
  beforeEach(() => {
    state.calls = [];
    state.home = agentUser ? '/home/agent' : null;
    state.exec = async () => ({ stdout: 'from stdout', stderr: '' });
    state.read = async () => '  from the file  \n';
    vi.stubEnv('PMUX_AGENT_USER', agentUser);
  });
  afterEach(() => vi.unstubAllEnvs());

  it('lives in the agent home; its folder is made, then it is read and removed, all through the agent side', async () => {
    expect(await callCodexCli('input', 'system')).toBe('from the file');
    const output = outputOf();
    const dir = path.join(home(), '.purplemux', 'daily-report');
    expect(path.dirname(output)).toBe(dir);
    expect(path.dirname(output)).not.toBe(os.tmpdir());
    expect(state.calls.map(([kind]) => kind)).toEqual(['mkdir', 'exec', 'read', 'rm']);
    expect(state.calls[0]).toEqual(['mkdir', dir, { recursive: true, mode: 0o700 }]);
    expect(state.calls[2]).toEqual(['read', output, { maxBytes: 1024 * 1024 }]);
    expect(state.calls[3]).toEqual(['rm', output, { force: true }]);
  });

  it('an unreadable file gives stdout; the file is still removed', async () => {
    state.read = async () => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    };
    expect(await callCodexCli('input', 'system')).toBe('from stdout');
    expect(state.calls.at(-1)).toEqual(['rm', outputOf(), { force: true }]);
  });

  it('a failed run rejects with its stderr, and the file is removed', async () => {
    state.exec = async () => {
      throw Object.assign(new Error('exit 1'), { stderr: 'bad model' });
    };
    await expect(callCodexCli('input', 'system')).rejects.toThrow('codex exec failed: exit 1: bad model');
    expect(state.calls.map(([kind]) => kind)).toEqual(['mkdir', 'exec', 'rm']);
  });
});
