import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';

// The S5d r1 gate (the later list's localPanes line): when this host's pane list is unknown, a local tab keeps the
// pane state the last scan showed. Its agent is "cannot tell", never "gone": no forced idle, no inactive, no resolve.

const SESSION = 'pt-ws-1-pane-a-tab-l';
const state = vi.hoisted(() => ({ command: 'claude', tab: null as ITab | null, pane: true, unknown: false }));
const tmux = vi.hoisted(() => ({ getListeningPorts: vi.fn(async () => [3000]), readChildPids: vi.fn(async (_pid: number): Promise<number[] | null> => []) }));

const logged = vi.hoisted(() => ({ warnings: [] as string[] }));
vi.mock('@/lib/logger', () => {
  const warn = (...args: unknown[]) => { logged.warnings.push(String(args.at(-1))); };
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaces: vi.fn(async () => ({ workspaces: [{ id: 'ws-1', name: 'w', directories: ['/tmp'] }] })),
  getWorkspaceByIdCached: vi.fn(async () => undefined),
  getWorkspacesCached: vi.fn(async () => ({ workspaces: [] })),
}));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/layout-store')>()),
  resolveLayoutFile: () => '/nonexistent/layout.json',
  readLayoutFile: vi.fn(async () => ({ root: {} })),
  collectAllTabs: () => (state.tab ? [state.tab] : []),
  updateTabCliStatus: vi.fn(async () => {}),
  updateTabAgentSummary: vi.fn(async () => {}),
}));
vi.mock('@/lib/liveness-manager', () => ({
  getLivenessManager: () => ({ tick: vi.fn(async () => {}), removeTab: vi.fn(), statusForTab: vi.fn(async () => ({ probes: [], backgroundJobs: [] })) }),
}));
vi.mock('@/lib/lease-sweeper', () => ({ getLeaseSweeper: () => ({ sweep: vi.fn(async () => []) }), setLeaseAgentStateSource: vi.fn() }));
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux')>()),
  getAllPanesInfo: vi.fn(async () => Object.assign(
    state.pane && !state.unknown
      ? new Map([[SESSION, { pid: 4242, command: state.command, path: '/home/user/repo', windowActivity: 0 }]])
      : new Map(),
    { answeredRemoteHosts: new Set<string>(), ...(state.unknown ? { localUnknown: true } : {}) },
  )),
  getListeningPorts: tmux.getListeningPorts,
  getPaneTitle: vi.fn(async () => ''),
  getSessionCwd: vi.fn(async () => null),
}));
vi.mock('@/lib/process-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/process-utils')>()),
  readChildPids: tmux.readChildPids,
}));
vi.mock('@/lib/notification-dispatcher', () => ({
  createStatusSocketChannel: vi.fn(() => ({})),
  createWebPushChannel: vi.fn(() => ({})),
  getNotificationDispatcher: () => ({ dispatch: vi.fn(async () => {}), register: vi.fn() }),
}));
vi.mock('@/lib/fcm-channel', () => ({ registerFcmChannel: vi.fn() }));
vi.mock('@/lib/session-host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-host')>()),
  sessionHostOf: async () => null,
}));

await Promise.all([import('@/lib/providers'), import('@/lib/status-manager')]);

type TManager = {
  tabs: Map<string, ITabStatusEntry>;
  resolveUnknown: (id: string) => Promise<void>;
  scanAllTabs: () => Promise<void>;
  unreadLocalDeferred: Set<string>;
};

const T0 = new Date('2026-12-04T12:00:00Z').getTime();

describe('a local tab while this host\'s pane list is unknown (S5d r1 gate)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
  });
  afterEach(() => {
    vi.useRealTimers();
    state.command = 'claude'; state.pane = true; state.unknown = false; state.tab = null;
    tmux.readChildPids.mockImplementation(async () => []);
  });

  const setup = async (panelType: 'claude-code' | 'terminal', cliState: ITabStatusEntry['cliState']) => {
    state.tab = { id: 'tab-l', name: 'l', order: 0, sessionName: SESSION, panelType };
    const { StatusManager } = await import('@/lib/status-manager');
    const manager = new StatusManager(undefined, vi.fn(async () => true), vi.fn(async () => {}));
    manager.registerTab('tab-l', {
      cliState, workspaceId: 'ws-1', tabName: 'l', tmuxSession: SESSION, panelType,
      lastEvent: { name: 'prompt-submit', at: T0 - 30 * 60_000, seq: 1 }, eventSeq: 1,
    });
    const entry = (manager as unknown as TManager).tabs.get('tab-l')!;
    entry.paneTitle = 'claude|/home/user/repo';
    entry.currentProcess = 'claude';
    return { manager, entry, internal: manager as unknown as TManager };
  };

  it('keeps the session that a hook named while the list is unknown, and drops it once the poll sees the agent gone (later_connect_hook_session)', async () => {
    const B = '0f9e2c4a-bbbb-4222-8333-0000000000bb';
    state.unknown = true;
    const { manager, entry, internal } = await setup('claude-code', 'busy');
    manager.applyAgentHookMeta('claude', SESSION, { sessionId: B });
    // A move to unknown is no answer that the agent is gone.
    (manager as unknown as { applyCliState: (id: string, e: ITabStatusEntry, s: ITabStatusEntry['cliState']) => void }).applyCliState('tab-l', entry, 'unknown');
    await internal.resolveUnknown('tab-l');
    await manager.poll();
    expect(entry.cliState).toBe('unknown');
    expect(manager.hookSessionFor(SESSION, 'claude')).toEqual({ sessionId: B, jsonlPath: null });
    // The list reads again and the pane runs a shell: the resolve settles that the agent is gone.
    state.unknown = false;
    state.command = 'bash';
    await manager.poll();
    await vi.waitFor(() => expect(entry.cliState).not.toBe('unknown'));
    expect(manager.hookSessionFor(SESSION, 'claude')).toBeNull();
  });

  it('a hook that lands while the resolve reads the processes keeps its record: the read began before it (#221 r2 (2))', async () => {
    const B = '0f9e2c4a-bbbb-4222-8333-0000000000bb';
    const C = '0f9e2c4a-cccc-4222-8333-0000000000cc';
    const { manager, entry, internal } = await setup('claude-code', 'busy');
    manager.applyAgentHookMeta('claude', SESSION, { sessionId: B });
    (manager as unknown as { applyCliState: (id: string, e: ITabStatusEntry, s: ITabStatusEntry['cliState']) => void }).applyCliState('tab-l', entry, 'unknown');
    const { getProviderByPanelType } = await import('@/lib/providers');
    vi.spyOn(getProviderByPanelType('claude-code')!, 'agentRunState').mockImplementationOnce(async () => {
      manager.applyAgentHookMeta('claude', SESSION, { sessionId: C });
      return 'not-running';
    });
    await internal.resolveUnknown('tab-l');
    expect(entry.cliState).not.toBe('unknown');
    expect(manager.hookSessionFor(SESSION, 'claude')).toEqual({ sessionId: C, jsonlPath: null });
  });

  it('a busy tab keeps busy, its pane title and its process; the 10 min force never fires', async () => {
    state.unknown = true;
    const { manager, entry } = await setup('claude-code', 'busy');
    await manager.poll();
    expect(entry.cliState).toBe('busy');
    expect(entry.paneTitle).toBe('claude|/home/user/repo');
    expect(entry.currentProcess).toBe('claude');
  });

  it('a ready-for-review tab is not made inactive', async () => {
    state.unknown = true;
    const { manager, entry } = await setup('claude-code', 'ready-for-review');
    vi.setSystemTime(T0 + 60_000);
    await manager.poll();
    expect(entry.cliState).toBe('ready-for-review');
  });

  it('a known list without the session is real absence: the busy tab is forced idle, as before', async () => {
    state.pane = false;
    const { manager, entry } = await setup('claude-code', 'busy');
    await manager.poll();
    expect(entry.cliState).toBe('idle');
    expect(entry.currentProcess).toBeUndefined();
  });

  it('resolveUnknown keeps the tab unknown while the list is unknown, and resolves it once the pane reads', async () => {
    state.unknown = true;
    state.command = 'bash';
    const { entry, internal } = await setup('claude-code', 'unknown');
    await internal.resolveUnknown('tab-l');
    expect(entry.cliState).toBe('unknown');
    state.unknown = false;
    await internal.resolveUnknown('tab-l');
    expect(entry.cliState).not.toBe('unknown');
  });

  it('a tab left unknown on an unread list is resolved by the poll once the list reads (#157 r1)', async () => {
    state.unknown = true;
    state.command = 'bash';
    const { manager, entry, internal } = await setup('claude-code', 'unknown');
    // The boot scan's own resolve (a scan before the runner's first hello) defers the tab.
    await internal.resolveUnknown('tab-l');
    expect(entry.cliState).toBe('unknown');
    expect(internal.unreadLocalDeferred.has('tab-l')).toBe(true);
    // A poll on a list still unknown leaves it.
    await manager.poll();
    expect(entry.cliState).toBe('unknown');
    state.unknown = false;
    await manager.poll();
    await vi.waitFor(() => expect(entry.cliState).not.toBe('unknown'));
    expect(internal.unreadLocalDeferred.has('tab-l')).toBe(false);
  });

  it('the poll resolves no local unknown tab it did not defer (a kept hold stays the poll\'s rule, as before)', async () => {
    state.command = 'bash';
    const { manager, entry, internal } = await setup('claude-code', 'unknown');
    const resolve = vi.spyOn(internal, 'resolveUnknown');
    await manager.poll();
    expect(resolve).not.toHaveBeenCalled();
    expect(entry.cliState).toBe('unknown');
  });

  it('a tab removed from the layout leaves no deferred mark', async () => {
    state.unknown = true;
    state.command = 'bash';
    const { manager, internal } = await setup('claude-code', 'unknown');
    await internal.resolveUnknown('tab-l');
    expect(internal.unreadLocalDeferred.has('tab-l')).toBe(true);
    state.tab = null;
    await manager.poll();
    expect(internal.tabs.has('tab-l')).toBe(false);
    expect(internal.unreadLocalDeferred.has('tab-l')).toBe(false);
  });

  it('a busy tab reads no local pane title while the list is unknown (#157 r1)', async () => {
    const { getPaneTitle } = await import('@/lib/tmux');
    state.unknown = true;
    const { manager, entry } = await setup('claude-code', 'busy');
    vi.mocked(getPaneTitle).mockClear();
    await manager.poll();
    expect(getPaneTitle).not.toHaveBeenCalled();
    expect(entry.cliState).toBe('busy');
    state.unknown = false;
    await manager.poll();
    expect(getPaneTitle).toHaveBeenCalledWith(SESSION);
  });

  it('a terminal tab keeps its status, ports and process; no port scan runs', async () => {
    state.command = 'vim';
    const { manager, entry } = await setup('terminal', 'idle');
    await manager.poll();
    expect(entry.terminalStatus).toBe('server');
    expect(entry.listeningPorts).toEqual([3000]);
    state.unknown = true;
    tmux.getListeningPorts.mockClear();
    await manager.poll();
    expect(entry.terminalStatus).toBe('server');
    expect(entry.listeningPorts).toEqual([3000]);
    expect(entry.currentProcess).toBe('vim');
    expect(tmux.getListeningPorts).not.toHaveBeenCalled();
  });

  it('the full rescan keeps the pane state the last scan showed', async () => {
    state.command = 'vim';
    const { manager, internal } = await setup('terminal', 'idle');
    await manager.poll();
    state.unknown = true;
    await internal.scanAllTabs();
    const entry = internal.tabs.get('tab-l')!;
    expect(entry).toMatchObject({ terminalStatus: 'server', listeningPorts: [3000], currentProcess: 'vim', paneTitle: 'vim|/home/user/repo' });
  });

  it('the full rescan of a known list without the session clears the pane state, as before', async () => {
    state.command = 'vim';
    const { manager, internal } = await setup('terminal', 'idle');
    await manager.poll();
    state.pane = false;
    await internal.scanAllTabs();
    const entry = internal.tabs.get('tab-l')!;
    expect(entry.currentProcess).toBeUndefined();
    expect(entry.paneTitle).toBeUndefined();
  });

  // S5b2-2d 4c: the pane reads, and the processes in it could not be listed. The agent is "cannot tell" again.
  describe('and while the processes of its pane cannot be listed', () => {
    const unlisted = () => tmux.readChildPids.mockImplementation(async () => null);

    it('a busy tab keeps busy past the 10 min force; a listing that names no agent forces it idle, as before', async () => {
      unlisted();
      const { manager, entry } = await setup('claude-code', 'busy');
      await manager.poll();
      expect(entry.cliState).toBe('busy');
      tmux.readChildPids.mockImplementation(async () => []);
      await manager.poll();
      expect(entry.cliState).toBe('idle');
    });

    it('a ready-for-review tab at a shell title is not made inactive; a listing that names no agent makes it so', async () => {
      unlisted();
      state.command = 'bash';
      const { manager, entry } = await setup('claude-code', 'ready-for-review');
      await manager.poll();
      expect(entry.cliState).toBe('ready-for-review');
      tmux.readChildPids.mockImplementation(async () => []);
      await manager.poll();
      expect(entry.cliState).toBe('inactive');
    });

    it('the poll and the rescan keep the known session and transcript', async () => {
      unlisted();
      const { manager, entry, internal } = await setup('claude-code', 'idle');
      const known = { agentSessionId: '3f0c2b1e-7a44-4c1d-9e0f-1a2b3c4d5e6f', jsonlPath: '/srv/known.jsonl', lastAssistantMessage: 'the last words' };
      Object.assign(entry, known);
      await manager.poll();
      expect(entry).toMatchObject(known);
      await internal.scanAllTabs();
      expect(internal.tabs.get('tab-l')).toMatchObject(known);
    });

    it('resolveUnknown keeps the tab unknown, and the poll resolves it once the processes list', async () => {
      unlisted();
      state.command = 'bash';
      const { manager, entry, internal } = await setup('claude-code', 'unknown');
      await internal.resolveUnknown('tab-l');
      expect(entry.cliState).toBe('unknown');
      expect(internal.unreadLocalDeferred.has('tab-l')).toBe(true);
      tmux.readChildPids.mockImplementation(async () => []);
      await manager.poll();
      await vi.waitFor(() => expect(entry.cliState).not.toBe('unknown'));
    });

    it('one warning when they become unreadable and one when they read again, however many polls (#200 r1 (2))', async () => {
      const about = () => logged.warnings.filter((line) => line.includes('the processes of this tab'));
      logged.warnings.length = 0;
      unlisted();
      const { manager, entry } = await setup('claude-code', 'idle');
      for (let i = 0; i < 3; i += 1) await manager.poll();
      expect(about()).toEqual([expect.stringContaining('could not be read')]);
      // The pane list is unknown too for a while: no news of the processes.
      state.unknown = true;
      await manager.poll();
      expect(about()).toHaveLength(1);
      state.unknown = false;
      tmux.readChildPids.mockImplementation(async () => [process.pid]);
      for (let i = 0; i < 2; i += 1) await manager.poll();
      expect(about()).toEqual([expect.stringContaining('could not be read'), expect.stringContaining('read again')]);
      expect(entry.processesUnreadSince).toBeUndefined();
      state.unknown = true;
      await manager.poll();
      expect(about()).toHaveLength(2);
    });

    it('a tab in state unknown gets the same two warnings from resolveUnknown, and none for an unread pane list (#200 r2 (3))', async () => {
      const about = () => logged.warnings.filter((line) => line.includes('the processes of this tab'));
      logged.warnings.length = 0;
      unlisted();
      const { entry, internal } = await setup('claude-code', 'unknown');
      state.unknown = true;
      await internal.resolveUnknown('tab-l');
      expect(about()).toEqual([]);
      state.unknown = false;
      for (let i = 0; i < 3; i += 1) await internal.resolveUnknown('tab-l');
      expect(about()).toEqual([expect.stringContaining('could not be read')]);
      state.unknown = true;
      await internal.resolveUnknown('tab-l');
      expect(about()).toHaveLength(1);
      state.unknown = false;
      tmux.readChildPids.mockImplementation(async () => []);
      await internal.resolveUnknown('tab-l');
      expect(about()).toEqual([expect.stringContaining('could not be read'), expect.stringContaining('read again')]);
      expect(entry.processesUnreadSince).toBeUndefined();
    });

    it('the stuck nudge goes on from the transcript, once; with the pane unread too it does not (#200 r1 (2))', async () => {
      unlisted();
      const { manager } = await setup('claude-code', 'busy');
      const nudge = vi.spyOn(manager as unknown as { nudgeOrchestrator: (...args: unknown[]) => Promise<boolean> }, 'nudgeOrchestrator').mockResolvedValue(true);
      const stuck = () => nudge.mock.calls.filter((call) => call[2] === 'stuck').length;
      state.unknown = true;
      for (let i = 0; i < 3; i += 1) await manager.poll();
      expect(stuck()).toBe(0);
      state.unknown = false;
      for (let i = 0; i < 3; i += 1) await manager.poll();
      expect(stuck()).toBe(1);
    });

    it('nothing is typed over a shell in the foreground; the agent in the foreground, or a listing, ends that (#200 r1 (3))', async () => {
      unlisted();
      state.command = 'bash';
      const { manager, entry } = await setup('claude-code', 'idle');
      const internal = manager as unknown as {
        automatedPrompts: { dispatch: (request: unknown) => Promise<unknown> };
        deliverAutomatedPrompt: (ws: string, tab: string, text: string, context: string) => Promise<boolean>;
      };
      const dispatch = vi.spyOn(internal.automatedPrompts, 'dispatch').mockResolvedValue({ delivered: true });
      const { checkComposerReady } = await import('@/lib/composer-readiness');
      const ready = () => checkComposerReady({
        panelType: 'claude-code', status: manager.getAllForClient()['tab-l'], capture: async () => 'done\n────────\n❯ \n────────\nKilled\nuser@host:~/repo$ ',
      });
      await manager.poll();
      expect(entry.cliState).toBe('idle');
      expect(await ready()).toEqual({ ok: false, reason: 'composer-not-ready:agent-unread' });
      expect(await internal.deliverAutomatedPrompt('ws-1', 'tab-l', 'a nudge', 'test')).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();

      state.command = 'claude';
      await manager.poll();
      expect(await ready()).toEqual({ ok: true });
      expect(await internal.deliverAutomatedPrompt('ws-1', 'tab-l', 'a nudge', 'test')).toBe(true);

      state.command = 'bash';
      await manager.poll();
      expect(await ready()).toMatchObject({ ok: false });
      tmux.readChildPids.mockImplementation(async () => []);
      await manager.poll();
      expect(entry.cliState).toBe('inactive');
      expect(manager.getAllForClient()['tab-l']).not.toHaveProperty('shellOverUnreadAgent');
    });
  });
});
