import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// S5e review r1 F5: a workspace delete removes the workspace's files in the agent home that the layout folder held in a
// single-user install: its prompt and its seats folder. (claude-home and grok-home have their own removers.)

const homes = vi.hoisted(() => ({ server: '', agent: '' }));

vi.mock('@/lib/homes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/homes')>()),
  serverHome: () => homes.server,
  agentHome: () => homes.agent,
  serverStateDir: () => path.join(homes.server, '.purplemux'),
}));
vi.mock('@/lib/tmux', () => ({
  createSession: vi.fn(async () => {}),
  hasSession: vi.fn(async () => true),
  hasSessionOrUnreachable: vi.fn(async () => true),
  killSession: vi.fn(async () => {}),
  resolveExistingDir: vi.fn(async (cwd?: string) => cwd),
  sendKeys: vi.fn(async () => {}),
  assertRemoteHostsAnswer: vi.fn(async () => {}),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's5e-delete-')));
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

const write = (file: string): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  return file;
};

describe('removeLayoutFile under two homes', () => {
  it('removes the server layout folder, and the prompt and seats in the agent home; other workspaces stay', async () => {
    homes.server = path.join(base, 'srv');
    homes.agent = path.join(base, 'agt');
    const { removeLayoutFile } = await import('@/lib/layout-store');
    const layout = write(path.join(homes.server, '.purplemux', 'workspaces', 'ws-d', 'layout.json'));
    const prompt = write(path.join(homes.agent, '.purplemux', 'workspaces', 'ws-d', 'claude-prompt.md'));
    const seat = write(path.join(homes.agent, '.purplemux', 'workspaces', 'ws-d', 'seats', 'seat-a', 'handoff.md'));
    const other = write(path.join(homes.agent, '.purplemux', 'workspaces', 'ws-keep', 'claude-prompt.md'));
    await removeLayoutFile('ws-d');
    expect(fs.existsSync(path.dirname(layout))).toBe(false);
    expect(fs.existsSync(prompt)).toBe(false);
    expect(fs.existsSync(path.dirname(path.dirname(seat)))).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
  });

  it('the agent home files go through the agent side (S5c-2): in service-user mode, the runner removes them', async () => {
    const { removeLayoutFile } = await import('@/lib/layout-store');
    const { setAgentSide } = await import('@/lib/agent-side');
    const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
    const calls: unknown[] = [];
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, rm: async (...args) => { calls.push(args); } } });
    write(path.join(homes.server, '.purplemux', 'workspaces', 'ws-s', 'layout.json'));
    const prompt = write(path.join(homes.agent, '.purplemux', 'workspaces', 'ws-s', 'claude-prompt.md'));
    await removeLayoutFile('ws-s');
    const dir = path.join(homes.agent, '.purplemux', 'workspaces', 'ws-s');
    expect(calls).toEqual([[path.join(dir, 'claude-prompt.md'), { force: true }], [path.join(dir, 'seats'), { recursive: true, force: true }]]);
    expect(fs.existsSync(prompt)).toBe(true);
  });

  it('a refused removal in the agent home still leaves the store done: the sync goes out (r2 N1)', async () => {
    const { removeLayoutFile } = await import('@/lib/layout-store');
    const { broadcastSync } = await import('@/lib/sync-server');
    write(path.join(homes.server, '.purplemux', 'workspaces', 'ws-r', 'layout.json'));
    const real = fs.promises.rm;
    const rm = vi.spyOn(fs.promises, 'rm').mockImplementation(async (target, options) => {
      if (String(target).startsWith(homes.agent)) throw Object.assign(new Error('refused'), { code: 'EACCES' });
      return real(target, options);
    });
    vi.mocked(broadcastSync).mockClear();
    await expect(removeLayoutFile('ws-r')).resolves.toBeUndefined();
    expect(broadcastSync).toHaveBeenCalledWith({ type: 'layout', workspaceId: 'ws-r' });
    rm.mockRestore();
  });
});
