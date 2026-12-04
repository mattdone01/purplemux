import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The S5d r1 gate: through the runner, a session list that did not come back is unknown (null). The boot cross-check
// would read every agent tab as gone and make a second session for it, so it does nothing on null.

const mockHome = vi.hoisted(() => ({ value: '' }));
const tmux = vi.hoisted(() => ({ listSessions: vi.fn(async (): Promise<string[] | null> => []) }));
const layout = vi.hoisted(() => ({ crossCheckLayout: vi.fn(async () => false) }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', () => ({ listSessions: tmux.listSessions, killSession: vi.fn() }));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/providers/registry', () => ({ listProviders: () => [] }));
vi.mock('@/lib/grok-home', () => ({ removeWorkspaceGrokHome: vi.fn() }));
vi.mock('@/lib/workspace-home', () => ({ removeWorkspaceClaudeHome: vi.fn() }));
vi.mock('@/lib/workspace-token', () => ({ revokeWorkspaceToken: vi.fn() }));
vi.mock('@/lib/layout-store', () => ({
  createDefaultLayout: vi.fn(async (workspaceId: string) => ({ version: 1, workspaceId, root: null })),
  readLayoutFile: vi.fn(async () => ({ version: 1, root: { type: 'pane', id: 'pane-1', tabs: [] } })),
  writeLayoutFile: vi.fn(),
  resolveLayoutDir: () => path.join(mockHome.value, '.purplemux', 'layouts'),
  resolveLayoutFile: () => path.join(mockHome.value, '.purplemux', 'layouts', 'layout.json'),
  collectAllTabs: () => [],
  crossCheckLayout: layout.crossCheckLayout,
  updateTabAgentSessionId: vi.fn(),
}));

const boot = async () => {
  vi.resetModules();
  const { initWorkspaceStore } = await import('@/lib/workspace-store');
  await initWorkspaceStore(true);
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-ws-session-list-'));
  await fs.mkdir(path.join(mockHome.value, '.purplemux'), { recursive: true });
  await fs.writeFile(path.join(mockHome.value, '.purplemux', 'workspaces.json'), JSON.stringify({
    workspaces: [{ id: 'ws-a', name: 'A', directories: [mockHome.value] }], groups: [], sidebarCollapsed: false, sidebarWidth: 220,
  }));
  tmux.listSessions.mockReset();
  layout.crossCheckLayout.mockClear();
});

describe('the boot cross-check and the session list (S5d r1 gate)', () => {
  it('a known list is cross-checked against each layout', async () => {
    tmux.listSessions.mockResolvedValue(['pt-ws-a-pane-1-tab-x', 'pt-ws-b-pane-1-tab-y']);
    await boot();
    expect(layout.crossCheckLayout).toHaveBeenCalledWith(expect.anything(), ['pt-ws-a-pane-1-tab-x'], 'ws-a', mockHome.value);
  });

  it('an unknown list (null) cross-checks nothing: no session is made and none adopted', async () => {
    tmux.listSessions.mockResolvedValue(null);
    await boot();
    expect(layout.crossCheckLayout).not.toHaveBeenCalled();
  });
});
