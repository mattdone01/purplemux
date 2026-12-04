import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const boot = vi.hoisted(() => ({ workspaces: [] as Array<{ id: string }>, tabs: [] as Array<Record<string, unknown>> }));
vi.mock('@/lib/workspace-store', () => ({ getWorkspaces: vi.fn(async () => ({ workspaces: boot.workspaces })) }));
vi.mock('@/lib/layout-store', () => ({
  readLayoutFile: async () => ({ root: {} }),
  resolveLayoutFile: (id: string) => `/nonexistent/${id}.json`,
  collectAllTabs: () => boot.tabs,
}));
vi.mock('@/lib/providers', () => ({
  getProviderByPanelType: (type: string) => (type === 'claude-code'
    ? { id: 'claude', displayName: 'Claude', preflight: async () => ({ installed: true }), readSessionId: () => '3f0c2b1e-7a44-4c1d-9e0f-1a2b3c4d5e6f' }
    : null),
  getProviderByProcessName: () => null,
}));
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

describe('retryUnknownTargets (#152 r1 (3))', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const attachable = (live: boolean) => {
    const listeners = new Set<() => void>();
    return {
      side: {
        live: live ? {} : null,
        onAttach: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      },
      hello: () => { for (const listener of [...listeners]) listener(); },
      listening: () => listeners.size,
    };
  };

  it('with no runner, each pass waits for the next hello, never a timer, and stops once nothing is unknown', async () => {
    const runner = attachable(false);
    const sleep = vi.fn(async () => {});
    const resume = vi.fn(async (left: ReturnType<typeof target>[]) => (resume.mock.calls.length === 1 ? left : []));
    const { retryUnknownTargets } = await import('@/lib/auto-resume');

    const done = retryUnknownTargets([target('tab-u')], { runner: () => runner.side, sleep, resume });
    await Promise.resolve();
    expect(resume).not.toHaveBeenCalled();
    expect(runner.listening()).toBe(1);
    runner.hello();
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(runner.listening()).toBe(1));
    runner.hello();
    expect(await done).toEqual([]);
    expect(resume).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
    expect(runner.listening()).toBe(0);
  });

  it('with a live runner (a timeout, a full connection), each pass waits 10 s, at most 3 passes', async () => {
    const runner = attachable(true);
    const sleep = vi.fn(async (_ms: number) => {});
    const resume = vi.fn(async (left: ReturnType<typeof target>[]) => left);
    const { retryUnknownTargets, UNKNOWN_RETRY_MS, UNKNOWN_RETRY_PASSES } = await import('@/lib/auto-resume');

    expect(await retryUnknownTargets([target('tab-u')], { runner: () => runner.side, sleep, resume })).toEqual([target('tab-u')]);
    expect(UNKNOWN_RETRY_PASSES).toBe(3);
    expect(resume).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[UNKNOWN_RETRY_MS], [UNKNOWN_RETRY_MS], [UNKNOWN_RETRY_MS]]);
    expect(UNKNOWN_RETRY_MS).toBe(10_000);
  });

  it('nothing unknown: no wait and no pass', async () => {
    const sleep = vi.fn(async () => {});
    const resume = vi.fn(async () => []);
    const { retryUnknownTargets } = await import('@/lib/auto-resume');
    expect(await retryUnknownTargets([], { runner: () => null, sleep, resume })).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('a retry pass reads the layouts again: a tab gone since the boot is neither resumed nor its session made', async () => {
    tmux.sessionPresence.mockResolvedValue('absent');
    const { resumeUnknownAgain } = await import('@/lib/auto-resume');
    expect(await resumeUnknownAgain([target('tab-gone')])).toEqual([]);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();
  });

  it('a boot pass returns its unknown targets for the retry', async () => {
    tmux.sessionPresence.mockImplementation(async (name: string) => (name.endsWith('tab-u') ? 'unknown' : 'present'));
    const { executeAutoResume } = await import('@/lib/auto-resume');
    expect((await executeAutoResume([target('tab-u'), target('tab-p')])).map((t) => t.tabId)).toEqual(['tab-u']);
  });
});

describe('autoResumeOnStartup and its unknown targets (#152 r1 (3))', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    boot.workspaces = [{ id: 'ws-gate' }];
    boot.tabs = [{ id: 'tab-u', sessionName: 'pt-ws-gate-pane-a-tab-u', panelType: 'claude-code', name: 'u', order: 0 }];
  });
  afterEach(() => {
    boot.workspaces = [];
    boot.tabs = [];
    vi.useRealTimers();
  });

  it('a boot pass that left a target unknown asks it again later, and resumes it once tmux answers', async () => {
    vi.useFakeTimers();
    tmux.sessionPresence.mockResolvedValueOnce('unknown').mockResolvedValue('present');
    const { autoResumeOnStartup, UNKNOWN_RETRY_MS } = await import('@/lib/auto-resume');

    await autoResumeOnStartup(true);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(1);
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(UNKNOWN_RETRY_MS);
    await vi.waitFor(() => expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1));
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(2);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });
});
