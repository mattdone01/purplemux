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
const launch = vi.hoisted(() => ({
  launchAgentInTab: vi.fn(async (_target: { sessionName: string }, _options?: Record<string, unknown>): Promise<Record<string, unknown>> => ({ kind: 'command', resumed: true })),
  confirmCodexLaunch: vi.fn(async (_ws: string, _tab: string, generation: string) => ({ ok: true, generation, phase: 'active' })),
}));
// The order of the dispatch lock against the reads and writes a retry makes (#152 r2).
const order = vi.hoisted(() => [] as string[]);
const dispatch = vi.hoisted(() => ({
  withAgentDispatchThen: vi.fn(async <T, U>(_ws: string, tab: { id: string }, work: (check: () => void) => Promise<T>, after: (typed: T) => Promise<U>) => {
    order.push(`lock ${tab.id}`);
    const typed = await work(() => {});
    order.push(`unlock ${tab.id}`);
    return after(typed);
  }),
}));
const lifecycle = vi.hoisted(() => ({ isSessionRestarting: vi.fn((_name: string) => false), sessionRestartsBegun: vi.fn((_name: string) => 0) }));
const sideHolder = vi.hoisted(() => ({ side: null as unknown }));

vi.mock('@/lib/tmux', () => tmux);
vi.mock('@/lib/agent-launch', () => launch);
vi.mock('@/lib/agent-dispatch-policy', () => dispatch);
vi.mock('@/lib/tab-lifecycle', () => lifecycle);
vi.mock('@/lib/agent-side', () => ({ agentSide: () => sideHolder.side }));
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
const processes = vi.hoisted(() => ({ readChildPids: vi.fn(), getProcessArgs: vi.fn() }));
const logs = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('@/lib/process-utils', () => processes);
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ trace: () => {}, debug: () => {}, info: () => {}, warn: logs.warn, error: () => {}, fatal: () => {} }) }));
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

  it('a node pane whose processes cannot be listed gets no session and no keys, and the log says why (S5b2-2d 4c)', async () => {
    tmux.sessionPresence.mockResolvedValue('present');
    tmux.getPaneCurrentCommand.mockResolvedValueOnce('node');
    tmux.getSessionPanePid.mockResolvedValueOnce(4242);
    processes.readChildPids.mockResolvedValueOnce(null);
    const { executeAutoResume } = await import('@/lib/auto-resume');

    await executeAutoResume([target('tab-a')]);

    expect(processes.readChildPids).toHaveBeenCalledWith(4242);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();
    expect(logs.warn).toHaveBeenCalledWith('auto-resume skipped: the processes of pt-ws-gate-pane-a-tab-a could not be listed');
  });
});

const attachable = (live: boolean) => {
  const listeners = new Set<() => void>();
  return {
    side: {
      kind: 'runner',
      live: live ? {} : null,
      onAttach: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
    hello: () => { for (const listener of [...listeners]) listener(); },
    listening: () => listeners.size,
  };
};

/** A promise and its resolve, for a read the test holds open. */
const held = <T>() => {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { release = resolve; });
  return { promise, release };
};

const fresh = () => {
  vi.clearAllMocks();
  order.length = 0;
  sideHolder.side = null;
  lifecycle.isSessionRestarting.mockReturnValue(false);
  tmux.sessionPresence.mockReset().mockResolvedValue('absent');
  Reflect.deleteProperty(globalThis, '__ptUnknownChain');
  Reflect.deleteProperty(globalThis, '__ptAutoResumeClaims');
  boot.workspaces = [{ id: 'ws-gate' }];
  boot.tabs = [{ id: 'tab-u', sessionName: 'pt-ws-gate-pane-a-tab-u', panelType: 'claude-code', name: 'u', order: 0 }];
};

afterEach(() => {
  boot.workspaces = [];
  boot.tabs = [];
  vi.useRealTimers();
});

describe('the retry chain (#152 r1 (3), r2)', () => {
  beforeEach(fresh);

  it('with no runner, each pass waits for the next hello, never a timer, and stops once nothing is unknown', async () => {
    const runner = attachable(false);
    const sleep = vi.fn(async () => {});
    const resume = vi.fn(async (left: ReturnType<typeof target>[]) => (resume.mock.calls.length === 1 ? left : []));
    const { mergeUnknownTargets, newUnknownChain } = await import('@/lib/auto-resume');
    const chain = newUnknownChain();

    const done = mergeUnknownTargets(chain, [target('tab-u')], { runner: () => runner.side, sleep, resume });
    await Promise.resolve();
    expect(resume).not.toHaveBeenCalled();
    expect(runner.listening()).toBe(1);
    runner.hello();
    await vi.waitFor(() => expect(resume).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(runner.listening()).toBe(1));
    runner.hello();
    await done;
    expect(resume).toHaveBeenCalledTimes(2);
    expect(chain.pending.size).toBe(0);
    expect(chain.gaveUp).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
    expect(runner.listening()).toBe(0);
  });

  it('with a live runner (a timeout, a full connection), each pass waits 10 s, at most 3 passes', async () => {
    const runner = attachable(true);
    const sleep = vi.fn(async (_ms: number) => {});
    const resume = vi.fn(async (left: ReturnType<typeof target>[]) => left);
    const { mergeUnknownTargets, newUnknownChain, UNKNOWN_RETRY_MS, UNKNOWN_RETRY_PASSES } = await import('@/lib/auto-resume');
    const chain = newUnknownChain();

    await mergeUnknownTargets(chain, [target('tab-u')], { runner: () => runner.side, sleep, resume });
    expect(chain.gaveUp).toEqual([target('tab-u')]);
    expect(chain.pending.size).toBe(0);
    expect(UNKNOWN_RETRY_PASSES).toBe(3);
    expect(resume).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[UNKNOWN_RETRY_MS], [UNKNOWN_RETRY_MS], [UNKNOWN_RETRY_MS]]);
    expect(UNKNOWN_RETRY_MS).toBe(10_000);
  });

  it('nothing unknown: no wait and no pass', async () => {
    const sleep = vi.fn(async () => {});
    const resume = vi.fn(async () => []);
    const { mergeUnknownTargets, newUnknownChain } = await import('@/lib/auto-resume');
    const chain = newUnknownChain();
    await mergeUnknownTargets(chain, [], { runner: () => null, sleep, resume });
    expect(chain.running).toBeNull();
    expect(sleep).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it('a merge into a running chain starts no second chain: one pass asks both targets, and the passes renew', async () => {
    const wait = held<void>();
    const sleep = vi.fn(() => wait.promise);
    const resume = vi.fn(async (_left: ReturnType<typeof target>[]) => []);
    const { mergeUnknownTargets, newUnknownChain, UNKNOWN_RETRY_PASSES } = await import('@/lib/auto-resume');
    const chain = newUnknownChain();
    const deps = { runner: () => null, sleep, resume };

    const first = mergeUnknownTargets(chain, [target('tab-a')], deps);
    chain.passesLeft = 1;
    const second = mergeUnknownTargets(chain, [target('tab-b')], deps);
    expect(second).toBe(first);
    expect(chain.passesLeft).toBe(UNKNOWN_RETRY_PASSES);
    wait.release();
    await first;
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0][0].map((t) => t.tabId)).toEqual(['tab-a', 'tab-b']);
  });

  it('a retry pass reads the layouts again: a tab gone since the boot is neither resumed nor its session made', async () => {
    const { resumeUnknownAgain } = await import('@/lib/auto-resume');
    expect(await resumeUnknownAgain([target('tab-gone')])).toEqual([]);
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();
  });

  it('a retry pass reads the presence, creates and types inside the tab\'s dispatch lock', async () => {
    tmux.sessionPresence.mockImplementation(async () => { order.push('presence'); return 'absent'; });
    tmux.createSession.mockImplementation(async () => { order.push('create'); });
    launch.launchAgentInTab.mockImplementation(async (_t, options) => { order.push(`launch held=${options?.targetLockHeld}`); return { kind: 'command', resumed: true }; });
    const { resumeUnknownAgain } = await import('@/lib/auto-resume');

    expect(await resumeUnknownAgain([target('tab-u')])).toEqual([]);
    expect(order).toEqual(['lock tab-u', 'presence', 'create', 'launch held=true', 'unlock tab-u']);
  });

  it('a Codex resume under the lock is confirmed after the lock, as the restart confirms its own', async () => {
    tmux.sessionPresence.mockResolvedValue('present');
    launch.launchAgentInTab.mockResolvedValue({ kind: 'codex', resumed: true, outcome: { ok: true, generation: 'gen-7', phase: 'submitted' } });
    launch.confirmCodexLaunch.mockImplementation(async (_ws, _tab, generation) => { order.push(`confirm ${generation}`); return { ok: true, generation, phase: 'active' }; });
    const { resumeUnknownAgain } = await import('@/lib/auto-resume');

    await resumeUnknownAgain([target('tab-u')]);
    expect(order).toEqual(['lock tab-u', 'unlock tab-u', 'confirm gen-7']);
    expect(launch.confirmCodexLaunch).toHaveBeenCalledWith('ws-gate', 'tab-u', 'gen-7');
  });

  it('a boot pass returns its unknown targets for the retry', async () => {
    tmux.sessionPresence.mockImplementation(async (name: string) => (name.endsWith('tab-u') ? 'unknown' : 'present'));
    const { executeAutoResume } = await import('@/lib/auto-resume');
    expect((await executeAutoResume([target('tab-u'), target('tab-p')])).map((t) => t.tabId)).toEqual(['tab-u']);
  });
});

describe('the retry and the other passes that resume a tab (#152 r2)', () => {
  beforeEach(fresh);

  it('race 1: a boot and a reset that both leave a tab unknown make one chain, and the tab gets one resume line', async () => {
    vi.useFakeTimers();
    tmux.sessionPresence.mockResolvedValueOnce('unknown').mockResolvedValueOnce('unknown').mockResolvedValue('present');
    const { autoResumeOnStartup, UNKNOWN_RETRY_MS } = await import('@/lib/auto-resume');

    await autoResumeOnStartup(true);
    await autoResumeOnStartup(true);
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(UNKNOWN_RETRY_MS * 4);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(3);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it('race 2: a retry during an open tab restart neither creates the session nor types, and leaves the tab to the restart', async () => {
    lifecycle.isSessionRestarting.mockImplementation((name: string) => name === 'pt-ws-gate-pane-a-tab-u');
    const { resumeUnknownAgain } = await import('@/lib/auto-resume');

    expect(await resumeUnknownAgain([target('tab-u')])).toEqual([]);
    expect(order).toEqual(['lock tab-u', 'unlock tab-u']);
    expect(tmux.sessionPresence).not.toHaveBeenCalled();
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();
  });

  it('a retry pass leaves a tab a reset pass holds now, and asks it again next pass', async () => {
    const presence = held<'absent'>();
    tmux.sessionPresence.mockImplementationOnce(() => presence.promise);
    const { executeAutoResume, resumeUnknownAgain } = await import('@/lib/auto-resume');

    const reset = executeAutoResume([target('tab-u')]);
    await vi.waitFor(() => expect(tmux.sessionPresence).toHaveBeenCalledTimes(1));
    expect((await resumeUnknownAgain([target('tab-u')])).map((t) => t.tabId)).toEqual(['tab-u']);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(1);
    presence.release('absent');
    await reset;
    expect(tmux.createSession).toHaveBeenCalledTimes(1);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1);
  });

  it('a reset pass leaves a tab a retry pass holds now: no second presence read, no create, no second resume line', async () => {
    const presence = held<'absent'>();
    tmux.sessionPresence.mockImplementationOnce(() => presence.promise);
    const { executeAutoResume, resumeUnknownAgain } = await import('@/lib/auto-resume');

    const retry = resumeUnknownAgain([target('tab-u')]);
    await vi.waitFor(() => expect(tmux.sessionPresence).toHaveBeenCalledTimes(1));
    expect(await executeAutoResume([target('tab-u')])).toEqual([]);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(1);
    presence.release('absent');
    expect(await retry).toEqual([]);
    expect(tmux.createSession).toHaveBeenCalledTimes(1);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1);
  });

  it('a retry pass releases its claim on success: a later reset pass reads the tab', async () => {
    tmux.sessionPresence.mockResolvedValue('present');
    const { executeAutoResume, resumeUnknownAgain } = await import('@/lib/auto-resume');

    expect(await resumeUnknownAgain([target('tab-u')])).toEqual([]);
    await executeAutoResume([target('tab-u')]);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(2);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(2);
  });

  it('a retry pass releases its claim on a throw: the tab stays pending, and a later reset pass reads it', async () => {
    dispatch.withAgentDispatchThen.mockRejectedValueOnce(new Error('mapping store unreadable'));
    tmux.sessionPresence.mockResolvedValue('present');
    const { executeAutoResume, resumeUnknownAgain } = await import('@/lib/auto-resume');

    expect((await resumeUnknownAgain([target('tab-u')])).map((t) => t.tabId)).toEqual(['tab-u']);
    await executeAutoResume([target('tab-u')]);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(1);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1);
  });

  it('a retry pass releases its claim before the Codex confirm: a reset in that wait reads the tab (r3)', async () => {
    tmux.sessionPresence.mockResolvedValue('present');
    launch.launchAgentInTab.mockResolvedValueOnce({ kind: 'codex', resumed: true, outcome: { ok: true, generation: 'gen-9', phase: 'submitted' } });
    const confirm = held<{ ok: true; generation: string; phase: 'active' }>();
    launch.confirmCodexLaunch.mockImplementationOnce(() => confirm.promise);
    const { executeAutoResume, resumeUnknownAgain } = await import('@/lib/auto-resume');

    const retry = resumeUnknownAgain([target('tab-u')]);
    await vi.waitFor(() => expect(launch.confirmCodexLaunch).toHaveBeenCalledTimes(1));
    await executeAutoResume([target('tab-u')]);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(2);
    confirm.release({ ok: true, generation: 'gen-9', phase: 'active' });
    expect(await retry).toEqual([]);
  });

  it('a retry pass that released its claim never drops the claim a reset pass took after it', async () => {
    tmux.sessionPresence.mockResolvedValue('present');
    launch.launchAgentInTab.mockResolvedValueOnce({ kind: 'codex', resumed: true, outcome: { ok: true, generation: 'gen-9', phase: 'submitted' } });
    const confirm = held<{ ok: true; generation: string; phase: 'active' }>();
    launch.confirmCodexLaunch.mockImplementationOnce(() => confirm.promise);
    const resetPresence = held<'present'>();
    const { executeAutoResume, resumeUnknownAgain } = await import('@/lib/auto-resume');

    const retry = resumeUnknownAgain([target('tab-u')]);
    await vi.waitFor(() => expect(launch.confirmCodexLaunch).toHaveBeenCalledTimes(1));
    tmux.sessionPresence.mockImplementationOnce(() => resetPresence.promise);
    const reset = executeAutoResume([target('tab-u')]);
    await vi.waitFor(() => expect(tmux.sessionPresence).toHaveBeenCalledTimes(2));
    confirm.release({ ok: true, generation: 'gen-9', phase: 'active' });
    await retry;
    // The reset pass still holds the tab: a second retry pass leaves it.
    expect((await resumeUnknownAgain([target('tab-u')])).map((t) => t.tabId)).toEqual(['tab-u']);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(2);
    resetPresence.release('present');
    await reset;
  });

  it('a reset pass settles a tab the chain still holds pending: the chain drops it and asks nothing', async () => {
    vi.useFakeTimers();
    tmux.sessionPresence.mockResolvedValueOnce('unknown').mockResolvedValue('present');
    const { autoResumeOnStartup, UNKNOWN_RETRY_MS } = await import('@/lib/auto-resume');

    await autoResumeOnStartup(true);
    await autoResumeOnStartup(true);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(UNKNOWN_RETRY_MS * 4);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(2);
  });
});

describe('autoResumeOnStartup and its unknown targets (#152 r1 (3))', () => {
  beforeEach(fresh);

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

  it('the hello before the boot pass ends reaches no retry: the chain listens only once the pass returned', async () => {
    const runner = attachable(false);
    sideHolder.side = runner.side;
    const presence = held<'unknown'>();
    tmux.sessionPresence.mockImplementationOnce(() => presence.promise).mockResolvedValue('present');
    const { autoResumeOnStartup, localAutoResumeDone } = await import('@/lib/auto-resume');

    await autoResumeOnStartup();
    await vi.waitFor(() => expect(tmux.sessionPresence).toHaveBeenCalledTimes(1));
    expect(runner.listening()).toBe(0);
    runner.hello();
    presence.release('unknown');
    await localAutoResumeDone();
    expect(runner.listening()).toBe(1);
    expect(tmux.sessionPresence).toHaveBeenCalledTimes(1);
    runner.hello();
    await vi.waitFor(() => expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1));
    expect(runner.listening()).toBe(0);
  });
});
