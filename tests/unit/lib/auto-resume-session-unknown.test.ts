import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentProvider } from '@/lib/providers/types';

// The S5d r1 gate, part 2: the boot resume creates a session only on tmux's own word that it is absent. An unknown
// presence (the agent side did not answer) gets no second session and no resume keys.

const tmux = vi.hoisted(() => ({
  sessionPresence: vi.fn(async (_name: string): Promise<'present' | 'absent' | 'unknown'> => 'absent'),
  createSession: vi.fn(async () => {}),
  getPaneCurrentCommand: vi.fn(async (_name: string) => 'bash'),
  getSessionPanePid: vi.fn(),
}));
const launch = vi.hoisted(() => ({ launchAgentInTab: vi.fn(async (_target: { sessionName: string }) => ({ kind: 'command', resumed: true })) }));

vi.mock('@/lib/tmux', () => tmux);
vi.mock('@/lib/agent-launch', () => launch);
vi.mock('@/lib/workspace-store', () => ({ getWorkspaces: vi.fn(async () => ({ workspaces: [] })) }));
vi.mock('@/lib/process-utils', () => ({ getChildPids: vi.fn(), getProcessArgs: vi.fn() }));
vi.mock('@/lib/orchestration-activity', () => ({ recordOrchestrationLaunch: vi.fn(async () => {}) }));

const provider = { id: 'claude', displayName: 'Claude' } as unknown as IAgentProvider;
const target = (tabId: string) => ({
  workspaceId: 'ws-gate', tabId, tmuxSession: `pt-ws-gate-pane-a-${tabId}`, sessionId: '3f0c2b1e-7a44-4c1d-9e0f-1a2b3c4d5e6f', provider, launchOptions: {},
});

describe('executeAutoResume and an unknown session presence (S5d r1 gate)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('creates only the absent session, and sends resume keys to neither an unknown one nor any other skipped', async () => {
    const presence: Record<string, 'present' | 'absent' | 'unknown'> = {
      'pt-ws-gate-pane-a-tab-unknown': 'unknown', 'pt-ws-gate-pane-a-tab-absent': 'absent', 'pt-ws-gate-pane-a-tab-present': 'present',
    };
    tmux.sessionPresence.mockImplementation(async (name: string) => presence[name]);
    const { executeAutoResume } = await import('@/lib/auto-resume');

    await executeAutoResume([target('tab-unknown'), target('tab-absent'), target('tab-present')]);

    expect(tmux.createSession).toHaveBeenCalledTimes(1);
    expect(tmux.createSession).toHaveBeenCalledWith('pt-ws-gate-pane-a-tab-absent', 80, 24, undefined, { workspaceId: 'ws-gate', tabId: 'tab-absent' });
    expect(tmux.getPaneCurrentCommand.mock.calls.map(([name]) => name).sort()).toEqual(['pt-ws-gate-pane-a-tab-absent', 'pt-ws-gate-pane-a-tab-present']);
    expect(launch.launchAgentInTab.mock.calls.map(([t]) => t.sessionName).sort()).toEqual(['pt-ws-gate-pane-a-tab-absent', 'pt-ws-gate-pane-a-tab-present']);
  });

  it('an unknown presence on every target creates nothing and sends nothing', async () => {
    tmux.sessionPresence.mockResolvedValue('unknown');
    const { executeAutoResume } = await import('@/lib/auto-resume');

    await executeAutoResume([target('tab-a'), target('tab-b')]);

    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();
  });
});
