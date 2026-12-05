import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomatedPromptDispatcher, type IAutomatedPromptDispatcherDeps } from '@/lib/automated-prompt-dispatcher';
import type { IHookDelivery } from '@/lib/hook-dispatch';
import type { IHookSpoolDrainResult } from '@/lib/hook-spool';
import type { StatusManager } from '@/lib/status-manager';
import type { ITabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';
import { memoryLedgerTables } from './tab-events-harness';

// S10: a Codex transcript counts only under ~/.codex/sessions (HOME is a temporary root in every test worker).
const CODEX_C_ROLLOUT = path.join(os.homedir(), '.codex', 'sessions', '2026', '12', '04', 'rollout-c.jsonl');

// ADR-0020: the server replays what hooks spooled while no server answered —
// once it listens and on every poll, oldest first, through the hook route's own
// dispatcher, with each event's original time.

const state = vi.hoisted(() => ({ tabs: [] as ITab[], home: '' }));
const layoutWrites = vi.hoisted(() => ({
  updateTabCliStatus: vi.fn(async () => {}),
  updateTabAgentSummary: vi.fn(async () => {}),
  updateTabAgentState: vi.fn(async () => {}),
  updateTabWatchdogTurnEnd: vi.fn(async () => {}),
}));
const sync = vi.hoisted(() => ({ broadcastSync: vi.fn((_message: { type: string }) => {}) }));
const WS = { id: 'ws-1', name: 'w', directories: ['/tmp'], orchestration: { enabled: true, orchestratorTabId: 'root' } };

const logs = vi.hoisted(() => ({ lines: [] as { level: string; fields: unknown; msg: string }[] }));
vi.mock('@/lib/logger', () => {
  const record = (level: string) => (fields: unknown, msg?: string) => {
    logs.lines.push({ level, fields, msg: msg ?? (typeof fields === 'string' ? fields : '') });
  };
  const logger = {
    trace: () => {}, debug: () => {}, info: record('info'), warn: record('warn'), error: record('error'), fatal: () => {},
    child: () => logger,
  };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => state.home }, homedir: () => state.home };
});
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaces: vi.fn(async () => ({ workspaces: [WS] })),
  getWorkspaceByIdCached: vi.fn(async () => WS),
  getWorkspacesCached: vi.fn(async () => ({ workspaces: [WS] })),
}));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/layout-store')>()),
  resolveLayoutFile: () => '/nonexistent/layout.json',
  readLayoutFile: vi.fn(async () => ({ root: {} })),
  collectAllTabs: () => state.tabs,
  ...layoutWrites,
}));
vi.mock('@/lib/sync-server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sync-server')>()),
  broadcastSync: sync.broadcastSync,
}));
// The generation gates are the launch lifecycle's own test; here a Codex hook of the active generation applies.
vi.mock('@/lib/providers/codex/launch-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/codex/launch-lifecycle')>()),
  withValidatedCodexHookGeneration: vi.fn(async (_session: string, generation: string, work: (identity: unknown) => unknown) =>
    ({ ok: true, value: await work({ workspaceId: 'ws-1', tabId: 'c', generation }) })),
  withReplayedCodexHookGeneration: vi.fn(async (_session: string, generation: string, work: (identity: unknown) => unknown, _tracked: unknown) =>
    ({ ok: true, value: work({ workspaceId: 'ws-1', tabId: 'c', generation }) })),
  withValidatedLegacyCodexHook: vi.fn(async () => ({ ok: false, reason: 'legacy-model-unverified' })),
}));
/** The registered-job reconcile a test may answer (PMUX-STUCK-BUSY r2: a dead job speaks first). */
const liveness = vi.hoisted(() => ({
  reconcileJobs: async (_tabId: string, _emit: (event: unknown) => void) => ({ reported: 0, pendingDead: 0 }),
}));
vi.mock('@/lib/liveness-manager', () => ({
  getLivenessManager: () => ({
    tick: vi.fn(async () => {}),
    removeTab: vi.fn(),
    statusForTab: vi.fn(async () => ({ probes: [], backgroundJobs: [] })),
    reconcileJobs: vi.fn((tabId: string, emit: (event: unknown) => void) => liveness.reconcileJobs(tabId, emit)),
  }),
}));
vi.mock('@/lib/lease-sweeper', () => ({ getLeaseSweeper: () => ({ sweep: vi.fn(async () => []) }), setLeaseAgentStateSource: vi.fn() }));
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux')>()),
  getAllPanesInfo: vi.fn(async () => new Map([['tmux-w', { pid: 4242, command: 'claude', path: '/tmp' }]])),
  getPaneTitle: vi.fn(async () => ''),
  getSessionPanePid: vi.fn(async () => null),
  getSessionCwd: vi.fn(async () => null),
  capturePaneContent: vi.fn(async () => null),
}));
vi.mock('@/lib/providers/claude/session-detection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/claude/session-detection')>()),
  claudeRunState: vi.fn(async () => 'running'),
  detectActiveSession: vi.fn(async () => ({ status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null })),
  watchSessionsDir: vi.fn(() => ({ stop: () => {} })),
}));
vi.mock('@/lib/notification-dispatcher', () => ({
  createStatusSocketChannel: vi.fn(() => ({})),
  createWebPushChannel: vi.fn(() => ({})),
  getNotificationDispatcher: () => ({ dispatch: vi.fn(async () => {}), register: vi.fn() }),
}));
vi.mock('@/lib/fcm-channel', () => ({ registerFcmChannel: vi.fn() }));
vi.mock('@/lib/claude-usage-poller', () => ({ createClaudeUsagePoller: () => ({ start: () => {}, stop: () => {} }) }));
vi.mock('@/lib/rate-limits-watcher', () => ({ createRateLimitsWatcher: () => ({ start: () => {}, stop: () => {} }) }));

// The first load of this module graph costs about 1 s alone and passed the 5 s test budget on a loaded gate
// (story hfl2-53). Load it once here, at collection, outside every test's budget. vi.resetModules() discards
// this instance; each test's own import evaluates again from the transform cache in milliseconds.
await Promise.all([
  import('@/lib/providers'),
  import('@/lib/status-manager'),
  import('@/lib/hook-dispatch'),
  import('@/lib/hook-spool'),
  import('@/lib/inbox-dispatcher'),
  import('@/pages/api/health'),
]);

const g = globalThis as unknown as { __ptStatusManager?: StatusManager };

const tab = (id: string): ITab => ({ id, name: id, order: 0, sessionName: `tmux-${id}`, panelType: 'claude-code' });

const spoolDir = () => path.join(state.home, '.purplemux', 'hook-spool');

let serial = 0;
/** One file as `spool_hook` writes it: `<at>-<pid>-<rand>.json`. */
const spoolEvent = async (at: number, body: unknown, query = '', session = 'tmux-w'): Promise<string> => {
  await fs.mkdir(spoolDir(), { recursive: true });
  serial += 1;
  const name = `${at}-${1000 + serial}-${serial.toString(16).padStart(8, '0')}.json`;
  await fs.writeFile(path.join(spoolDir(), name), `${JSON.stringify({ v: 1, at, session, query, body })}\n`);
  return name;
};

const claudeStop = (session = 'tmux-w') => ({ event: 'stop', session });
const claudePrompt = (session = 'tmux-w') => ({ event: 'prompt-submit', session });

const managerWithPaste = async (afterReplay?: () => Promise<void>) => {
  const paste = vi.fn(async (_session: string, _message: string) => {});
  const dispatcher = new AutomatedPromptDispatcher({
    findTarget: vi.fn(async (_ws, id) => tab(id)),
    withPolicyLock: (async (_ws, _target, deliver) => deliver(async () => ({ ok: true }))) as IAutomatedPromptDispatcherDeps['withPolicyLock'],
    hasSession: vi.fn(async () => true),
    paste,
  });
  await import('@/lib/providers');
  const { StatusManager } = await import('@/lib/status-manager');
  const manager = new StatusManager(dispatcher, vi.fn(async () => true), vi.fn(async () => {}), ...memoryLedgerTables());
  // The route's dispatcher reaches the manager through the singleton.
  g.__ptStatusManager = manager;
  const { dispatchHook } = await import('@/lib/hook-dispatch');
  const { drainHookSpool } = await import('@/lib/hook-spool');
  const applied: IHookDelivery[] = [];
  manager.setHookSpoolDrain(() => drainHookSpool(async (delivery) => {
    applied.push(delivery);
    const result = await dispatchHook(delivery);
    await afterReplay?.();
    return result;
  }, { dir: spoolDir() }));
  return { manager, paste, applied };
};

const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 5000 });
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  state.home = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-hook-spool-drain-'));
  state.tabs = [];
  logs.lines = [];
  liveness.reconcileJobs = async () => ({ reported: 0, pendingDead: 0 });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await g.__ptStatusManager?.shutdown();
  delete g.__ptStatusManager;
  await fs.rm(state.home, { recursive: true, force: true });
});

const internalsOf = (manager: StatusManager) => manager as unknown as { tabs: Map<string, ITabStatusEntry> };

const writeDoneTranscript = async (): Promise<string> => {
  const transcript = path.join(state.home, '.claude', 'projects', '-t', 's.jsonl');
  await fs.mkdir(path.dirname(transcript), { recursive: true });
  await fs.writeFile(transcript, `${JSON.stringify({
    type: 'assistant',
    timestamp: '2026-09-27T15:00:00.000Z',
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Story shipped.\n\nDONE: story 41 merged' }] },
  })}\n`);
  return transcript;
};

describe('the status manager replays the hook spool (ADR-0020)', () => {
  it('init does not drain; the boot drains after listen replay in time order, each event at its own time, and a late drain catches a late file', async () => {
    state.tabs = [tab('w')];
    const { manager, applied } = await managerWithPaste();
    const t0 = Date.now() - 60_000;
    // Written stop first: the drain orders by the event time, not by the order files appeared.
    await spoolEvent(t0 + 2_000, claudeStop());
    await spoolEvent(t0 + 1_000, claudePrompt());
    const startPolling = vi.spyOn(manager, 'startPolling');

    await manager.init();
    expect(startPolling).toHaveBeenCalledTimes(1);
    expect(applied).toEqual([]);
    expect(await fs.readdir(spoolDir())).toHaveLength(2);

    manager.startBootHookSpoolDrains(100);
    await waitFor(() => expect(applied).toHaveLength(2));
    expect(applied.map((d) => [(d.body as { event: string }).event, d.replayedAt])).toEqual([
      ['prompt-submit', t0 + 1_000],
      ['stop', t0 + 2_000],
    ]);
    const entry = internalsOf(manager).tabs.get('w')!;
    expect(entry.lastEvent).toMatchObject({ name: 'stop', at: t0 + 2_000 });
    await waitFor(() => expect(entry.turnEnd).toMatchObject({ kind: 'ready-for-review', at: t0 + 2_000 }));
    expect(manager.getHookHistory('w')).toEqual([
      { event: 'prompt-submit', at: t0 + 1_000, replayed: true, stale: false },
      { event: 'stop', at: t0 + 2_000, replayed: true, stale: false },
    ]);

    // A hook that saw no port file renames its file after the first drain listed the spool.
    await spoolEvent(t0 + 3_000, claudePrompt());
    await waitFor(() => expect(applied).toHaveLength(3));
    // The drain removes a file only after its event applied: on a loaded host the removal lands a moment later.
    await waitFor(async () => expect(await fs.readdir(spoolDir())).toEqual([]));
  });

  it('bootHookSpoolDrained settles only once the first boot drain has applied the spool (the inbox waits for it)', async () => {
    state.tabs = [tab('w')];
    const { manager, applied } = await managerWithPaste();
    await spoolEvent(Date.now() - 5_000, claudePrompt());
    await manager.init();
    let settled = false;
    void manager.bootHookSpoolDrained().then(() => { settled = true; });
    await settle();
    expect(settled).toBe(false);

    manager.startBootHookSpoolDrains(60_000);
    await manager.bootHookSpoolDrained();
    expect(applied).toHaveLength(1);
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('a boot drain that meets a rescan waits for it and drains; the inbox ticks only after the files are applied', async () => {
    state.tabs = [tab('w')];
    const { manager, applied } = await managerWithPaste();
    await manager.init();
    await spoolEvent(Date.now() - 5_000, claudePrompt());
    const workspaceStore = await import('@/lib/workspace-store');
    let releaseRescan!: () => void;
    const rescanHeld = new Promise<void>((resolve) => { releaseRescan = resolve; });
    vi.mocked(workspaceStore.getWorkspaces).mockImplementationOnce(async () => {
      await rescanHeld;
      return { workspaces: [WS] } as never;
    });
    const rescanning = manager.rescan();
    await settle();

    // The server's wiring: the inbox starts gated on the first boot drain, which starts after listen.
    const inbox = await import('@/lib/inbox-dispatcher');
    await inbox.startInbox({ firstTickAfter: manager.bootHookSpoolDrained() });
    const runtime = (globalThis as unknown as { __ptInboxRuntime: { dispatcher: { tick: () => Promise<void> } } }).__ptInboxRuntime;
    const appliedAtTick: number[] = [];
    vi.spyOn(runtime.dispatcher, 'tick').mockImplementation(async () => { appliedAtTick.push(applied.length); });
    try {
      manager.startBootHookSpoolDrains(60_000);
      await new Promise((resolve) => setTimeout(resolve, inbox.INBOX_TICK_MS + 500));
      expect(applied).toEqual([]);
      expect(appliedAtTick).toEqual([]);

      releaseRescan();
      await rescanning;
      await manager.bootHookSpoolDrained();
      expect(applied).toHaveLength(1);
      await waitFor(() => expect(appliedAtTick.length).toBeGreaterThan(0));
      expect(appliedAtTick[0]).toBe(1);
      expect(internalsOf(manager).tabs.get('w')!.lastEvent).toMatchObject({ name: 'prompt-submit' });
    } finally {
      await inbox.stopInbox();
    }
  }, 15_000);

  it('a drain before init, or while init\'s scan builds the tabs, is a no-op: the files wait for a later drain', async () => {
    state.tabs = [tab('w')];
    const { manager, applied } = await managerWithPaste();
    const name = await spoolEvent(Date.now() - 5_000, claudePrompt());
    await manager.drainHookSpool();
    await manager.poll();
    expect(applied).toEqual([]);

    // Hold init's scan inside getWorkspaces, after init has started it.
    const workspaceStore = await import('@/lib/workspace-store');
    let releaseScan!: () => void;
    const scanHeld = new Promise<void>((resolve) => { releaseScan = resolve; });
    vi.mocked(workspaceStore.getWorkspaces).mockImplementationOnce(async () => {
      await scanHeld;
      return { workspaces: [WS] } as never;
    });
    const initializing = manager.init();
    await settle();
    await manager.drainHookSpool();
    expect(applied).toEqual([]);
    expect(await fs.readdir(spoolDir())).toEqual([name]);

    releaseScan();
    await initializing;
    await manager.drainHookSpool();
    expect(applied).toHaveLength(1);
    expect(internalsOf(manager).tabs.get('w')!.lastEvent).toMatchObject({ name: 'prompt-submit' });
    expect(await fs.readdir(spoolDir())).toEqual([]);

    // A rescan rebuilds the tabs the same way: no drain while it runs.
    let releaseRescan!: () => void;
    const rescanHeld = new Promise<void>((resolve) => { releaseRescan = resolve; });
    vi.mocked(workspaceStore.getWorkspaces).mockImplementationOnce(async () => {
      await rescanHeld;
      return { workspaces: [WS] } as never;
    });
    const rescanning = manager.rescan();
    await settle();
    await spoolEvent(Date.now() - 1_000, claudeStop());
    await manager.drainHookSpool();
    expect(applied).toHaveLength(1);
    releaseRescan();
    await rescanning;
    await manager.drainHookSpool();
    expect(applied).toHaveLength(2);
  });

  it('drains on each available poll and retains files added during an active drain', async () => {
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstApplied!: () => void;
    const firstEntered = new Promise<void>((resolve) => { firstApplied = resolve; });
    let holdFirst = true;
    const { manager, applied } = await managerWithPaste(async () => {
      if (!holdFirst) return;
      holdFirst = false;
      firstApplied();
      await firstHeld;
    });
    try {
      await manager.init();
      manager.registerTab('w', { cliState: 'idle', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code' });
      state.tabs = [tab('w')];
      await spoolEvent(Date.now() - 5_000, claudePrompt());
      await manager.poll();
      await firstEntered;
      const nextFile = await spoolEvent(Date.now() - 1_000, claudeStop());
      await manager.poll();
      expect(applied).toHaveLength(1);
      expect(await fs.readdir(spoolDir())).toContain(nextFile);
      // Replay entry precedes drain completion. An overlapping poll shares that drain.
      releaseFirst();
      await manager.drainHookSpool();
      expect(applied).toHaveLength(1);
      await manager.poll();
      await manager.drainHookSpool();
      expect(applied).toHaveLength(2);
      expect(await fs.readdir(spoolDir())).not.toContain(nextFile);
    } finally {
      releaseFirst();
      await manager.drainHookSpool();
    }
  });

  it('a drop marker and a spooled prompt-submit leave no tab busy: the stale tail is not replayed (#156 r1 (1))', async () => {
    const { manager, applied } = await managerWithPaste();
    await manager.init();
    manager.registerTab('w', { cliState: 'idle', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code' });
    state.tabs = [tab('w')];
    const { HOOK_SPOOL_DROPPED_FILENAME } = await import('@/lib/hook-scripts');
    await spoolEvent(Date.now() - 5_000, claudePrompt());
    await fs.writeFile(path.join(spoolDir(), HOOK_SPOOL_DROPPED_FILENAME), 'x');
    await manager.drainHookSpool();
    expect(applied).toHaveLength(0);
    expect(internalsOf(manager).tabs.get('w')!.cliState).not.toBe('busy');
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('a poll never waits for a drain: with a drain that hangs the poll completes, and a later poll starts no second drain', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    manager.registerTab('w', { cliState: 'idle', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code' });
    state.tabs = [tab('w')];
    // 28 Sep: a drain stuck on its replays held every poll for 7 minutes.
    let releaseDrain!: () => void;
    const drain = vi.fn(() => new Promise<IHookSpoolDrainResult>((resolve) => {
      releaseDrain = () => resolve({ applied: 0, bad: 0, timedOut: 0, deferred: 0, dropped: 0, metadataOnly: 0, refused: 0, refusedReplayed: 0, prunedBad: 0, prunedTmp: 0 });
    }));
    manager.setHookSpoolDrain(drain);
    const readLayout = vi.mocked((await import('@/lib/layout-store')).readLayoutFile);
    const layoutReadsBefore = readLayout.mock.calls.length;

    const first = await Promise.race([
      manager.poll().then(() => 'polled'),
      new Promise((resolve) => setTimeout(() => resolve('held by the drain'), 2_000)),
    ]);
    expect(first).toBe('polled');
    // The poll went on to read the layouts, the step the liveness reconcile and the nudges follow.
    expect(readLayout.mock.calls.length).toBeGreaterThan(layoutReadsBefore);
    await manager.poll();
    expect(drain).toHaveBeenCalledTimes(1);

    releaseDrain();
    await manager.drainHookSpool();
    await manager.poll();
    expect(drain).toHaveBeenCalledTimes(2);
  });

  it('a spooled legacy Codex hook and a replay racing a relaunch apply nothing: each is history only, counted stale, and its file is deleted', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry: ITabStatusEntry = {
      cliState: 'idle', workspaceId: 'ws-1', tabName: 'c', tmuxSession: 'tmux-c', panelType: 'codex-cli',
      agentProviderId: 'codex', agentSessionId: 'sess-c', jsonlPath: CODEX_C_ROLLOUT, lastEvent: null, eventSeq: 0,
    };
    manager.registerTab('c', entry);
    // A relaunch began: the status manager tracks generation g2 as pending.
    manager.markCodexLaunchPending('c', 'g2');
    expect(manager.codexLaunchLifecycle('c')).toEqual({ generation: 'g2', phase: 'pending' });
    const lifecycle = await import('@/lib/providers/codex/launch-lifecycle');
    vi.mocked(lifecycle.withReplayedCodexHookGeneration).mockImplementationOnce(async (_session, generation, _work, tracked) => {
      const launch = tracked('c');
      return launch && (launch.phase !== 'active' || launch.generation !== generation)
        ? { ok: false, reason: 'launch-changed' }
        : { ok: true, value: _work({ workspaceId: 'ws-1', tabId: 'c', generation: generation! }) };
    });
    const now = Date.now();
    const prompt = { hook_event_name: 'UserPromptSubmit', session_id: 'sess-c', prompt: 'go' };
    await spoolEvent(now - 2_000, prompt, 'provider=codex&tmuxSession=tmux-c&generation=g1', 'tmux-c');
    await spoolEvent(now - 1_000, prompt, 'provider=codex&tmuxSession=tmux-c', 'tmux-c');

    await manager.drainHookSpool();

    expect(entry.cliState).toBe('idle');
    expect(entry.lastEvent).toBeNull();
    expect(lifecycle.withValidatedLegacyCodexHook).not.toHaveBeenCalled();
    expect(manager.getHookHistory('c')).toEqual([
      { event: 'UserPromptSubmit', at: now - 2_000, replayed: true, stale: true },
      { event: 'UserPromptSubmit', at: now - 1_000, replayed: true, stale: true },
    ]);
    expect(logs.lines.filter((line) => line.msg.startsWith('replayed hook event skipped (launch-changed)'))).toHaveLength(1);
    expect(logs.lines.filter((line) => line.msg.startsWith('replayed hook event skipped (legacy-unattributable)'))).toHaveLength(1);
    expect(logs.lines.find((line) => line.msg.startsWith('hook spool drain:')))
      .toMatchObject({ fields: { applied: 2, stale: 2, timedOut: 0, bad: 0 } });
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('logs one line per drain that found files: applied, stale, timed out, bad, and the duration', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    manager.registerTab('w', { cliState: 'idle', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code' });
    state.tabs = [tab('w')];
    // A live event sets the floor; a replayed event older than it is stale.
    manager.updateTabFromHook('tmux-w', 'prompt-submit');
    const now = Date.now();
    await spoolEvent(now - 60_000, claudeStop());
    await spoolEvent(now + 1_000, claudeStop());
    await manager.drainHookSpool();
    const summary = logs.lines.filter((line) => line.msg.startsWith('hook spool drain:'));
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ level: 'info', fields: { applied: 2, stale: 1, timedOut: 0, bad: 0 } });
    expect((summary[0].fields as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(0);

    // An empty spool logs nothing.
    await manager.drainHookSpool();
    expect(logs.lines.filter((line) => line.msg.startsWith('hook spool drain:'))).toHaveLength(1);
  });

  it('an event older than the tab\'s floor updates history only, never the newer state', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry: ITabStatusEntry = {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code',
      agentProviderId: 'claude', jsonlPath: null, lastEvent: { name: 'prompt-submit', at: Date.now() - 60_000, seq: 1 }, eventSeq: 1,
    };
    manager.registerTab('w', entry);
    manager.updateTabFromHook('tmux-w', 'stop');
    await waitFor(() => expect(entry.cliState).toBe('ready-for-review'));
    const liveStop = entry.lastEvent!;
    const olderPrompt = liveStop.at - 10_000;
    await spoolEvent(olderPrompt, claudePrompt());

    await manager.drainHookSpool();

    expect(entry.cliState).toBe('ready-for-review');
    expect(entry.lastEvent).toEqual(liveStop);
    expect(manager.getHookHistory('w')).toEqual([
      { event: 'prompt-submit', at: olderPrompt, replayed: true, stale: true },
      { event: 'stop', at: liveStop.at, replayed: false, stale: false },
    ]);
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('a floor saved in hook-spool/.floors.json by a previous server orders replays after a restart: an older DONE stop is history only, a newer one nudges once', async () => {
    const floor = Date.now() - 60_000;
    await fs.mkdir(spoolDir(), { recursive: true });
    await fs.writeFile(path.join(spoolDir(), '.floors.json'), JSON.stringify({ w: floor, gone: floor }));
    // A layout written by the round-1 build still carries `hookFloorAt`: it is read without error and ignored.
    state.tabs = [tab('root'), { ...tab('w'), hookFloorAt: floor + 60_000 } as ITab];
    const { manager, paste, applied } = await managerWithPaste();
    await manager.init();
    const entry = internalsOf(manager).tabs.get('w')!;
    // The tab is mid-turn on a transcript whose last message carries an end line.
    entry.cliState = 'busy';
    entry.agentProviderId = 'claude';
    entry.jsonlPath = await writeDoneTranscript();

    await spoolEvent(floor - 5_000, claudeStop());
    await manager.drainHookSpool();
    await settle();
    expect(applied).toHaveLength(1);
    expect(paste).not.toHaveBeenCalled();
    expect(entry.cliState).toBe('busy');
    expect(manager.getHookHistory('w')).toEqual([{ event: 'stop', at: floor - 5_000, replayed: true, stale: true }]);

    // Control: the same transcript does nudge for a stop newer than the file's floor (older than
    // the layout's stray value), and only once.
    await spoolEvent(floor + 5_000, claudeStop());
    await spoolEvent(floor + 5_000, claudeStop());
    await manager.drainHookSpool();
    await waitFor(() => expect(paste).toHaveBeenCalledTimes(1));
    await settle();
    expect(paste).toHaveBeenCalledTimes(1);
    expect(paste).toHaveBeenCalledWith('tmux-root', expect.stringContaining('DONE: story 41 merged'));

    // The shutdown saves the raised floor; the floor of a tab that is gone is not kept.
    await manager.shutdown();
    expect(JSON.parse(await fs.readFile(path.join(spoolDir(), '.floors.json'), 'utf-8'))).toEqual({ w: floor + 5_000 });
  });

  it('only state events raise the floor; the shutdown saves it to the floors file, never the layout', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    manager.registerTab('w', {
      cliState: 'idle', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code',
      agentProviderId: 'claude', lastEvent: null, eventSeq: 0,
    });
    manager.updateTabFromHook('tmux-w', 'prompt-submit');
    const promptAt = manager.getHookHistory('w')[0].at;
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A live metadata patch does not raise the floor: a replayed patch after the prompt still applies.
    manager.applyAgentHookMeta('claude', 'tmux-w', { lastUserMessage: 'newer' });
    expect(manager.applyAgentHookMeta('claude', 'tmux-w', { lastUserMessage: 'replayed' }, promptAt + 1)).toEqual({ tabId: 'w', cliState: 'busy' });
    expect(internalsOf(manager).tabs.get('w')!.lastUserMessage).toBe('replayed');
    // One older than the floor does not.
    expect(manager.applyAgentHookMeta('claude', 'tmux-w', { lastUserMessage: 'older' }, promptAt - 1)).toMatchObject({ stale: true });
    const floorsFile = path.join(spoolDir(), '.floors.json');
    await expect(fs.access(floorsFile)).rejects.toThrow();

    await manager.shutdown();
    expect(JSON.parse(await fs.readFile(floorsFile, 'utf-8'))).toEqual({ w: promptAt });
    expect(sync.broadcastSync.mock.calls.filter(([message]) => message.type === 'layout')).toEqual([]);
  });

  it('a burst of 200 Codex tool hooks sends no layout sync message and writes the floors file at most once per 5 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { manager } = await managerWithPaste();
    await manager.init();
    manager.registerTab('c', {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'c', tmuxSession: 'tmux-c', panelType: 'codex-cli',
      agentProviderId: 'codex', agentSessionId: 'sess-c', jsonlPath: CODEX_C_ROLLOUT, lastEvent: null, eventSeq: 0,
    });
    const { dispatchHook } = await import('@/lib/hook-dispatch');
    const floorsFile = path.join(spoolDir(), '.floors.json');
    const rename = vi.spyOn(fs, 'rename');
    const floorWrites = () => rename.mock.calls.filter(([, to]) => to === floorsFile).length;
    const burst = async () => {
      for (let i = 0; i < 200; i += 1) {
        await dispatchHook({
          query: { provider: 'codex', tmuxSession: 'tmux-c', generation: 'g1' },
          body: { hook_event_name: i % 2 ? 'PostToolUse' : 'PreToolUse', session_id: 'sess-c', transcript_path: CODEX_C_ROLLOUT, tool_name: 'shell' },
        });
        await vi.advanceTimersByTimeAsync(10);
      }
    };
    // The write itself is real I/O: yield to the event loop until it has started, bounded by real time (performance is not
    // faked). A wait for a write that must NOT have started uses a short bound; a wait for one that must start uses a long
    // one, because under host load the real rename can take longer than a fixed number of event-loop turns (gate
    // int-14-merge: expected 1 to be 2).
    const flushed = async (expected: number, boundMs: number) => {
      const deadline = performance.now() + boundMs;
      while (floorWrites() < expected && performance.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
    };
    sync.broadcastSync.mockClear();
    for (const writer of Object.values(layoutWrites)) writer.mockClear();

    await burst(); // 0 s to 2 s
    await flushed(1, 250);
    expect(floorWrites()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000); // 5 s
    await flushed(1, 10_000);
    expect(floorWrites()).toBe(1);
    await burst(); // 5 s to 7 s
    await vi.advanceTimersByTimeAsync(2_900); // 9.9 s
    await flushed(2, 250);
    expect(floorWrites()).toBe(1);
    await vi.advanceTimersByTimeAsync(200); // 10.1 s
    await flushed(2, 10_000);
    expect(floorWrites()).toBe(2);
    await manager.shutdown(); // the last write has landed

    const entry = internalsOf(manager).tabs.get('c')!;
    expect(entry.cliState).toBe('busy');
    expect(entry.lastEvent).toMatchObject({ name: 'prompt-submit' });
    expect(JSON.parse(await fs.readFile(floorsFile, 'utf-8'))).toEqual({ c: entry.lastEvent!.at });
    expect(sync.broadcastSync.mock.calls.filter(([message]) => message.type === 'layout')).toEqual([]);
    for (const writer of Object.values(layoutWrites)) expect(writer).not.toHaveBeenCalled();
  }, 30_000);

  it('a stale replayed hook meta patch changes nothing and says stale', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    manager.registerTab('w', {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code',
      agentProviderId: 'claude', lastUserMessage: 'newer', lastEvent: null, eventSeq: 0,
    });
    manager.updateTabFromHook('tmux-w', 'prompt-submit');
    const latest = manager.getHookHistory('w')[0].at;
    expect(manager.applyAgentHookMeta('claude', 'tmux-w', { lastUserMessage: 'older' }, latest - 1))
      .toEqual({ tabId: 'w', cliState: 'busy', stale: true });
    expect(internalsOf(manager).tabs.get('w')!.lastUserMessage).toBe('newer');
  });

  it('a replayed stop is classified as it would have been, and nudges once, however often the spool is drained', async () => {
    const { manager, paste } = await managerWithPaste();
    await manager.init();
    manager.registerTab('root', { cliState: 'idle', workspaceId: 'ws-1', tabName: 'root', tmuxSession: 'tmux-root', panelType: 'claude-code' });
    const entry: ITabStatusEntry = {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'w1', tmuxSession: 'tmux-w', panelType: 'claude-code',
      agentProviderId: 'claude', jsonlPath: await writeDoneTranscript(), lastEvent: { name: 'prompt-submit', at: Date.now() - 120_000, seq: 1 }, eventSeq: 1,
    };
    manager.registerTab('w', entry);
    const stopAt = Date.now() - 30_000;
    await spoolEvent(stopAt, claudeStop());

    await Promise.all([manager.drainHookSpool(), manager.drainHookSpool()]);
    await waitFor(() => expect(paste).toHaveBeenCalledTimes(1));
    await manager.drainHookSpool();
    await settle();

    expect(paste).toHaveBeenCalledTimes(1);
    expect(paste).toHaveBeenCalledWith('tmux-root', expect.stringContaining('DONE: story 41 merged'));
    expect(entry.turnEnd).toMatchObject({ kind: 'turn-marker', at: stopAt, marker: ['DONE: story 41 merged'] });
  });

  it('replays a spooled Claude tool event into the signal engine', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    manager.registerTab('w', { cliState: 'busy', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code' });
    const tool = vi.spyOn(manager, 'handleToolActivity');
    await spoolEvent(Date.now() - 1_000, { tool_name: 'Edit', tool_input: { file_path: '/tmp/a.ts' } }, 'kind=tool&session=tmux-w');
    await manager.drainHookSpool();
    expect(tool).toHaveBeenCalledWith('claude', 'tmux-w', expect.objectContaining({ tool: 'Edit' }), expect.any(Number));
  });

  it('a file past the replay window is dropped without dispatch; a direct replay that old changes no state and feeds no signal', async () => {
    const { manager, applied } = await managerWithPaste();
    await manager.init();
    const { HOOK_REPLAY_WINDOW_MS } = await import('@/lib/hook-spool');
    const entry: ITabStatusEntry = { cliState: 'idle', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code', lastEvent: null, eventSeq: 0 };
    manager.registerTab('w', entry);
    const old = Date.now() - HOOK_REPLAY_WINDOW_MS - 60_000;
    await spoolEvent(old, claudePrompt());

    await manager.drainHookSpool();
    expect(applied).toEqual([]);
    expect(await fs.readdir(spoolDir())).toEqual([]);

    const { getSignalEngine } = await import('@/lib/signal-engine');
    const record = vi.spyOn(getSignalEngine(), 'record');
    manager.handleProviderEvent('claude', 'tmux-w', { kind: 'prompt-submit' }, old);
    manager.handleToolActivity('claude', 'tmux-w', { tool: 'Edit', paths: ['/tmp/a.ts'], failed: false } as never, old);
    expect(entry.cliState).toBe('idle');
    expect(entry.lastEvent).toBeNull();
    expect(manager.getHookHistory('w')).toEqual([{ event: 'prompt-submit', at: old, replayed: true, stale: true }]);
    expect(record).not.toHaveBeenCalled();
  });

  it('a remote tab\'s replayed event past the window still applies when it is above the floor: its pull was late, not the event (PMUX-REMOTE-RESILIENCE fix 4)', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    const { HOOK_REPLAY_WINDOW_MS } = await import('@/lib/hook-spool');
    const entry: ITabStatusEntry = { cliState: 'idle', workspaceId: 'ws-1', tabName: 'r', tmuxSession: 'tmux-r', panelType: 'claude-code', host: 'remote-a', lastEvent: null, eventSeq: 0 };
    manager.registerTab('r', entry);
    const old = Date.now() - HOOK_REPLAY_WINDOW_MS - 60_000;
    manager.handleProviderEvent('claude', 'tmux-r', { kind: 'prompt-submit' }, old, { replayed: true });
    expect(entry.cliState).toBe('busy');
    expect(manager.getHookHistory('r')).toEqual([{ event: 'prompt-submit', at: old, replayed: true, stale: false }]);
    // The floor still orders it: an older replay after it is history only.
    manager.handleProviderEvent('claude', 'tmux-r', { kind: 'session-start' } as never, old - 1, { replayed: true });
    expect(manager.getHookHistory('r')[0]).toMatchObject({ at: old - 1, stale: true });
    expect(entry.cliState).toBe('busy');
  });
});

describe('a Codex hook whose rollout the agent side cannot read (ADR-0020, amendment of S5b2-2d 4b)', () => {
  const OLD = '0190a1b2-c3d4-7e5f-8a6b-000000000001';
  const ROOT = '0190a1b2-c3d4-7e5f-8a6b-000000000002';
  const CHILD = '0190a1b2-c3d4-7e5f-8a6b-000000000003';
  const QUERY = { provider: 'codex', tmuxSession: 'tmux-c', generation: 'g1' };
  const rollout = (id: string) => path.join(state.home, '.codex', 'sessions', '2026', '12', '04', `rollout-2026-12-04T01-00-00-${id}.jsonl`);
  const hook = (event: string, id: string, fields: Record<string, unknown> = {}) => ({ hook_event_name: event, session_id: id, transcript_path: rollout(id), ...fields });
  const started = (id: string) => hook('SessionStart', id, { source: 'startup' });
  const spoolCodex = (at: number, body: unknown) => spoolEvent(at, body, new URLSearchParams(QUERY).toString(), 'tmux-c');

  const writeRollout = async (id: string, meta: Record<string, unknown>) => {
    await fs.mkdir(path.dirname(rollout(id)), { recursive: true });
    await fs.writeFile(rollout(id), `${JSON.stringify({ type: 'session_meta', payload: { id, ...meta } })}\n`);
  };

  /** Tab c runs Codex bound to the session OLD; ROOT is a new root session and CHILD a native subagent. */
  const codexTab = async () => {
    await writeRollout(OLD, { source: 'cli', thread_source: 'user' });
    await writeRollout(ROOT, { source: 'cli', thread_source: 'user' });
    await writeRollout(CHILD, { thread_source: 'subagent' });
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry: ITabStatusEntry = {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'c', tmuxSession: 'tmux-c', panelType: 'codex-cli',
      agentProviderId: 'codex', agentSessionId: OLD, jsonlPath: rollout(OLD), lastEvent: null, eventSeq: 0,
    };
    manager.registerTab('c', entry);
    const { dispatchHook } = await import('@/lib/hook-dispatch');
    return { manager, entry, live: (body: unknown) => dispatchHook({ query: QUERY, body }) };
  };

  /** The agent side cannot read the rollout of `id`; every other read is the real one. */
  const failRollout = async (id: string, answer: () => Promise<never> = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }) => {
    const { agentSide } = await import('@/lib/agent-side');
    const files = agentSide().files;
    const real = files.tail.bind(files) as (...args: unknown[]) => Promise<unknown>;
    return vi.spyOn(files, 'tail').mockImplementation(((file: string, ...rest: unknown[]) =>
      (file === rollout(id) ? answer() : real(file, ...rest))) as never);
  };

  it('a live hook in doubt is answered 503 and applies nothing, also when the read hangs, before the hook script stops waiting', async () => {
    const { manager, entry, live } = await codexTab();
    const before = structuredClone(entry);
    const tail = await failRollout(CHILD);
    expect(await live(hook('PostToolUse', CHILD, { tool_name: 'shell' }))).toEqual({ status: 503, error: 'codex rollout unreadable' });
    tail.mockRestore();
    await failRollout(CHILD, () => new Promise<never>(() => {}));
    const { HOOK_MAX_TIME_SECONDS } = await import('@/lib/hook-scripts');
    const from = performance.now();
    expect(await live(hook('PostToolUse', CHILD, { tool_name: 'shell' }))).toMatchObject({ status: 503 });
    expect(performance.now() - from).toBeLessThan(HOOK_MAX_TIME_SECONDS * 1_000);
    expect(entry).toEqual(before);
    expect(manager.getHookHistory('c')).toEqual([]);
    expect(logs.lines.filter((line) => line.level === 'warn' && line.msg.startsWith('codex hook not applied'))).toHaveLength(2);
  });

  it("once the rollouts read again, the drain binds the new root and drops the subagent's hook", async () => {
    const { manager, entry } = await codexTab();
    const at = Date.now() - 5_000;
    await spoolCodex(at, started(ROOT));
    await spoolCodex(at + 1_000, hook('PostToolUse', CHILD, { tool_name: 'shell' }));
    await manager.drainHookSpool();
    expect(entry).toMatchObject({ agentSessionId: ROOT, jsonlPath: rollout(ROOT) });
    expect(manager.getHookHistory('c').map((h) => h.event)).not.toContain('PostToolUse');
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('a live stop that is newer than the spooled hook wins', async () => {
    const { manager, entry, live } = await codexTab();
    await spoolCodex(Date.now() - 5_000, hook('UserPromptSubmit', ROOT, { prompt: 'go' }));
    await live(hook('Stop', OLD));
    const { cliState, lastEvent } = structuredClone(entry);
    expect(lastEvent).toMatchObject({ name: 'stop' });
    await manager.drainHookSpool();
    expect(entry).toMatchObject({ agentSessionId: OLD, cliState, lastEvent });
  });

  it("a replay still in doubt is history only and removed, and the root's own stop applies in the same drain", async () => {
    const { manager, entry } = await codexTab();
    await failRollout(CHILD);
    const at = Date.now() - 5_000;
    await spoolCodex(at, hook('PostToolUse', CHILD, { tool_name: 'shell' }));
    await spoolCodex(at + 1_000, hook('Stop', OLD));
    await manager.drainHookSpool();
    expect(entry).toMatchObject({ agentSessionId: OLD, jsonlPath: rollout(OLD), lastEvent: { name: 'stop', at: at + 1_000 } });
    expect(manager.getHookHistory('c')).toContainEqual({ event: 'PostToolUse', at, replayed: true, stale: true });
    expect(logs.lines.filter((line) => line.msg.startsWith('replayed hook event skipped (rollout-unreadable EIO)'))).toHaveLength(1);
    // Asked once: nothing is left for a later drain to ask again.
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('an agent side lost before the removal leaves the file, and the next drain settles it', async () => {
    const { manager, entry } = await codexTab();
    const name = await spoolCodex(Date.now() - 5_000, started(ROOT));
    const tail = await failRollout(ROOT);
    const { agentSide } = await import('@/lib/agent-side');
    const files = agentSide().files;
    const lost = () => Promise.reject(Object.assign(new Error('agent side down'), { code: 'ERUNNERDOWN' }));
    const rm = vi.spyOn(files, 'rm').mockImplementation(lost);
    const rename = vi.spyOn(files, 'rename').mockImplementation(lost);
    await manager.drainHookSpool();
    expect(await fs.readdir(spoolDir())).toContain(name);
    expect(entry.agentSessionId).toBe(OLD);
    for (const spy of [tail, rm, rename]) spy.mockRestore();
    await manager.drainHookSpool();
    expect(entry).toMatchObject({ agentSessionId: ROOT, jsonlPath: rollout(ROOT) });
    expect(await fs.readdir(spoolDir())).not.toContain(name);
  });
});

describe('turn-error holds at boot (PMUX-REMOTE-RESILIENCE review r2)', () => {
  it('init escalates each hold the previous server saved, once its scan built the tabs, and leaves the file empty', async () => {
    state.tabs = [tab('w'), tab('gone-elsewhere')];
    const file = path.join(state.home, '.purplemux', 'turn-error-holds.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({
      w: { workspaceId: 'ws-1', class: 'auth-failure', code: 'authentication_failed', text: 'Please run /login', reason: 'auth-wait', owed: 'resume' },
      closed: { workspaceId: 'ws-1', class: 'api-error', code: 'server_error', text: 'x', reason: 'outage', owed: 'resume' },
    }));
    const { manager } = await managerWithPaste();
    const escalate = vi.spyOn(manager as unknown as { escalateTurnError: (...a: unknown[]) => void }, 'escalateTurnError').mockImplementation(() => {});
    await manager.init();
    expect(escalate).toHaveBeenCalledTimes(1);
    expect(escalate).toHaveBeenCalledWith('w', expect.anything(), 'auth-failure', expect.stringContaining('the resume purplemux promised will not come'));
    await waitFor(async () => expect(JSON.parse(await fs.readFile(file, 'utf-8'))).toEqual({}));
  });
});

describe('HookFloorStore (ADR-0020)', () => {
  const store = async (saveMs = 60_000) => {
    const { HookFloorStore } = await import('@/lib/hook-floors');
    return new HookFloorStore({ dir: spoolDir(), saveMs });
  };
  const floorsFile = () => path.join(spoolDir(), '.floors.json');

  it('only raises; flush writes one file by rename and leaves no temporary; load reads it back', async () => {
    const floors = await store();
    floors.raise('a', 200);
    floors.raise('a', 100);
    floors.raise('b', 50);
    expect(floors.get('a')).toBe(200);
    await floors.flush();
    expect(JSON.parse(await fs.readFile(floorsFile(), 'utf-8'))).toEqual({ a: 200, b: 50 });
    expect(await fs.readdir(spoolDir())).toEqual(['.floors.json']);
    expect((await fs.stat(spoolDir())).mode & 0o777).toBe(0o700);

    const reloaded = await store();
    await reloaded.load();
    expect([reloaded.get('a'), reloaded.get('b'), reloaded.get('c')]).toEqual([200, 50, undefined]);
  });

  it('a flush with nothing changed writes nothing; forget and retain drop floors and write on the next flush', async () => {
    const floors = await store();
    floors.raise('a', 1);
    floors.raise('b', 2);
    floors.raise('c', 3);
    await floors.flush();
    const rename = vi.spyOn(fs, 'rename');
    await floors.flush();
    expect(rename).not.toHaveBeenCalled();
    floors.forget('a');
    floors.retain(new Set(['b']));
    await floors.flush();
    expect(rename).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await fs.readFile(floorsFile(), 'utf-8'))).toEqual({ b: 2 });
  });

  it('an absent or corrupt file is no floors, never an error; entries that are not finite numbers are skipped', async () => {
    const absent = await store();
    await absent.load();
    expect(absent.get('a')).toBeUndefined();

    await fs.mkdir(spoolDir(), { recursive: true });
    await fs.writeFile(floorsFile(), '{ not json');
    const corrupt = await store();
    await corrupt.load();
    expect(corrupt.get('a')).toBeUndefined();

    await fs.writeFile(floorsFile(), JSON.stringify({ a: 5, b: 'x', c: null }));
    const mixed = await store();
    await mixed.load();
    expect([mixed.get('a'), mixed.get('b'), mixed.get('c')]).toEqual([5, undefined, undefined]);
  });
});

describe('drainHookSpool (ADR-0020)', () => {
  const drain = async (
    apply: (d: IHookDelivery) => Promise<unknown>,
    options: {
      now?: number; maxFiles?: number; maxAgeMs?: number; eventTimeoutMs?: number; remoteEventTimeoutMs?: number;
      bootAt?: number; validNow?: (session: string, fp: string) => boolean;
    } = {},
  ) => {
    const { drainHookSpool } = await import('@/lib/hook-spool');
    return drainHookSpool(apply, { dir: spoolDir(), ...options });
  };
  const collect = () => {
    const seen: IHookDelivery[] = [];
    return { seen, apply: async (d: IHookDelivery) => { seen.push(d); } };
  };
  const age = async (file: string, ms: number) => {
    const when = new Date(Date.now() - ms);
    await fs.utimes(file, when, when);
  };
  const MIN = 60_000;

  it('parses the query, passes the body as written, and deletes each applied file', async () => {
    const { seen, apply } = collect();
    const now = Date.now();
    await spoolEvent(now - 1_000, { hook_event_name: 'Stop' }, 'provider=codex&tmuxSession=pt-a&generation=g1');
    expect(await drain(apply, { now })).toMatchObject({ applied: 1, bad: 0, dropped: 0 });
    expect(seen).toEqual([{ query: { provider: 'codex', tmuxSession: 'pt-a', generation: 'g1' }, body: { hook_event_name: 'Stop' }, replayedAt: now - 1_000 }]);
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  // PMUX-STUCK-BUSY: each spooled entry says why the hook spooled it; the drain counts the reasons in its summary line
  // and logs each replayed stop with its reason, so a lost turn end can be traced to the failed POST.
  it('logs each replayed stop with why it spooled, and counts every reason in the summary line', async () => {
    const { apply } = collect();
    const now = Date.now();
    const write = async (at: number, query: string, why?: string) => {
      await fs.mkdir(spoolDir(), { recursive: true });
      const name = `${at}-${4000 + (at % 1000)}-0a0b0c0d.json`;
      await fs.writeFile(path.join(spoolDir(), name), `${JSON.stringify({ v: 1, at, session: 'pt-s', query, ...(why ? { why } : {}), body: {} })}\n`);
      return name;
    };
    const stopFile = await write(now - 3_000, 'kind=stop&session=pt-s', '7:000');
    await write(now - 2_000, 'remote=claude&event=stop&session=pt-s', '0:503');
    await write(now - 1_000, 'remote=claude&event=prompt-submit&session=pt-s');

    expect(await drain(apply, { now })).toMatchObject({ applied: 3 });

    const stops = logs.lines.filter((line) => line.msg === 'replaying a spooled stop');
    expect(stops.map((line) => line.fields)).toEqual([
      { file: stopFile, session: 'pt-s', at: now - 3_000, pulledAt: null, why: '7:000' },
      expect.objectContaining({ at: now - 2_000, why: '0:503' }),
    ]);
    const summary = logs.lines.find((line) => line.msg.startsWith('replayed 3 spooled hook event'));
    expect(summary?.fields).toMatchObject({ spooledBecause: { 'curl-7': 1, 'http-5xx': 1, unknown: 1 } });
  });

  // Token scoping: an event the hook route refused on its token (401 or 403) is never replayed, so the drain does not
  // apply what the route refused (the token-file gate at block, a tab token posting for another tab's session).
  it('deletes an event the route refused on its token, unreplayed, and replays a 404 or a reasonless one', async () => {
    const { seen, apply } = collect();
    const now = Date.now();
    const write = async (at: number, why?: string) => {
      await fs.mkdir(spoolDir(), { recursive: true });
      await fs.writeFile(path.join(spoolDir(), `${at}-${5000 + (at % 1000)}-0a0b0c0d.json`),
        `${JSON.stringify({ v: 1, at, session: 'pt-s', query: 'kind=state&session=pt-s', ...(why ? { why } : {}), body: {} })}\n`);
    };
    await write(now - 4_000, '0:403');
    await write(now - 3_000, '0:401');
    await write(now - 2_000, '0:404');
    await write(now - 1_000);

    // the boot after the events: each refusal is skipped for its missing fingerprint, and the log names the kind
    expect(await drain(apply, { now, bootAt: now + 60_000 })).toMatchObject({ applied: 2, refused: 2, bad: 0, dropped: 0 });
    expect(seen.map((d) => d.replayedAt)).toEqual([now - 2_000, now - 1_000]);
    expect(await fs.readdir(spoolDir())).toEqual([]);
    const line = logs.lines.find((l) => l.msg.startsWith('hook spool: 2 event(s) the hook route refused'));
    expect(line?.fields).toEqual({ refused: 2, kinds: { 'after-boot': 0, 'no-fp': 2, 'not-valid-now': 0 }, sessions: ['pt-s'] });
  });

  // later_drain_preboot_auth (C's release pair): deploy-live installs the new scripts before the stop (ADR-0020 §5), and
  // the old server refused their tab token on the hook route. Such an event is replayed when it was spooled before this
  // server's boot and its token is valid for its session now; every other refusal on the token stays unreplayed.
  describe('a refusal on the token by an older server', () => {
    const TOKEN = 'c'.repeat(64);
    const BOOT = Date.now() - 60_000;
    const validFor = (session: string, token: string) => async () => {
      const { hookAuthFingerprint } = await import('@/lib/hook-spool');
      return (s: string, fp: string) => s === session && fp === hookAuthFingerprint(token);
    };
    const write = async (at: number, why: string, fp?: string, extra: { query?: string; bodyDropped?: boolean } = {}) => {
      await fs.mkdir(spoolDir(), { recursive: true });
      const { query = 'kind=stop&session=pt-s', bodyDropped } = extra;
      await fs.writeFile(path.join(spoolDir(), `${at}-${6000 + (at % 1000)}-0a0b0c0e.json`), `${JSON.stringify({
        v: 1, at, session: 'pt-s', query, why, ...(fp ? { fp } : {}), ...(bodyDropped ? { bodyDropped: true, bodyLength: 300_000 } : {}),
        body: bodyDropped ? null : {},
      })}\n`);
    };

    it.each(['0:403', '0:401'])('%s before this server\'s boot, with a token valid for its session now: replayed', async (why) => {
      const { hookAuthFingerprint } = await import('@/lib/hook-spool');
      const { seen, apply } = collect();
      await write(BOOT - 500, why, hookAuthFingerprint(TOKEN));
      expect(await drain(apply, { bootAt: BOOT, validNow: await validFor('pt-s', TOKEN)() })).toMatchObject({ applied: 1, refused: 0, refusedReplayed: 1 });
      expect(seen.map((d) => d.replayedAt)).toEqual([BOOT - 500]);
      expect(await fs.readdir(spoolDir())).toEqual([]);
      const line = logs.lines.find((l) => l.msg.startsWith('hook spool: 1 event(s) an older server refused'));
      expect(line?.fields).toEqual({ refusedReplayed: 1, sessions: ['pt-s'], bootAt: BOOT });
    });

    it.each([
      ['refused after this server\'s boot (this server refused it)', 0, 'own'],
      ['a token for another session', -500, 'other-session'],
      ['a token this server does not hold', -500, 'unknown'],
      ['no fingerprint (an older script)', -500, 'none'],
    ] as Array<[string, number, 'own' | 'other-session' | 'unknown' | 'none']>)('%s: not replayed', async (_name, offset, kind) => {
      const { hookAuthFingerprint } = await import('@/lib/hook-spool');
      const { seen, apply } = collect();
      const fp = kind === 'none' ? undefined : hookAuthFingerprint(kind === 'unknown' ? 'd'.repeat(64) : TOKEN);
      await write(BOOT + offset, '0:403', fp);
      const validNow = kind === 'other-session' ? await validFor('pt-other', TOKEN)() : await validFor('pt-s', TOKEN)();
      expect(await drain(apply, { bootAt: BOOT, validNow })).toMatchObject({ applied: 0, refused: 1, refusedReplayed: 0 });
      expect(seen).toEqual([]);
      expect(await fs.readdir(spoolDir())).toEqual([]);
    });

    // #235 r1 (1), the reviewer's probe: the file names pt-s, whose token the fingerprint is, but the query names pt-x,
    // the session the event would apply to. The fingerprint must be valid for that session, so the event is not replayed.
    it('a fingerprint valid for the file\'s session, on an event that applies to another session: not replayed', async () => {
      const { hookAuthFingerprint } = await import('@/lib/hook-spool');
      const { seen, apply } = collect();
      await write(BOOT - 500, '0:403', hookAuthFingerprint(TOKEN), { query: 'kind=stop&session=pt-x' });
      expect(await drain(apply, { bootAt: BOOT, validNow: await validFor('pt-s', TOKEN)() }))
        .toMatchObject({ applied: 0, refused: 1, refusedReplayed: 0 });
      expect(seen).toEqual([]);
      const line = logs.lines.find((l) => l.msg.startsWith('hook spool: 1 event(s) the hook route refused'));
      expect(line?.fields).toMatchObject({ kinds: { 'after-boot': 0, 'no-fp': 0, 'not-valid-now': 1 } });
    });

    // #235 r1 (2): refusedReplayed counts an event that was applied; run 5's evidence reads it.
    it('a refusal an older server made whose body was dropped is not counted as replayed', async () => {
      const { hookAuthFingerprint } = await import('@/lib/hook-spool');
      const { seen, apply } = collect();
      await write(BOOT - 500, '0:403', hookAuthFingerprint(TOKEN), { bodyDropped: true });
      expect(await drain(apply, { bootAt: BOOT, validNow: await validFor('pt-s', TOKEN)() }))
        .toMatchObject({ applied: 0, refused: 0, refusedReplayed: 0, metadataOnly: 1 });
      expect(seen).toEqual([]);
      expect(logs.lines.some((l) => l.msg.includes('an older server refused'))).toBe(false);
    });

    it('the skip log counts each kind: after the boot, no fingerprint, not valid now', async () => {
      const { hookAuthFingerprint } = await import('@/lib/hook-spool');
      const { apply } = collect();
      await write(BOOT + 100, '0:403', hookAuthFingerprint(TOKEN));
      await write(BOOT - 900, '0:401');
      await write(BOOT - 700, '0:403', hookAuthFingerprint('d'.repeat(64)));
      expect(await drain(apply, { bootAt: BOOT, validNow: await validFor('pt-s', TOKEN)() })).toMatchObject({ refused: 3, refusedReplayed: 0 });
      const line = logs.lines.find((l) => l.msg.startsWith('hook spool: 3 event(s) the hook route refused'));
      expect(line?.fields).toEqual({ refused: 3, kinds: { 'after-boot': 1, 'no-fp': 1, 'not-valid-now': 1 }, sessions: ['pt-s'] });
    });

    it('by default, the token store of this server decides: the session\'s tab token replays; the host token and another tab\'s do not', async () => {
      const { hookAuthFingerprint } = await import('@/lib/hook-spool');
      const OTHER = 'e'.repeat(64);
      await fs.mkdir(path.join(state.home, '.purplemux'), { recursive: true });
      await fs.writeFile(path.join(state.home, '.purplemux', 'tab-tokens.json'), JSON.stringify({
        'tab-s': { token: TOKEN, workspaceId: 'ws-1', sessionName: 'pt-s', createdAt: '2026-12-05T00:00:00.000Z' },
        'tab-o': { token: OTHER, workspaceId: 'ws-1', sessionName: 'pt-other', createdAt: '2026-12-05T00:00:00.000Z' },
      }));
      delete (globalThis as { __ptTabTokens?: unknown }).__ptTabTokens;
      try {
        const { seen, apply } = collect();
        await write(BOOT - 900, '0:403', hookAuthFingerprint('tok'));
        await write(BOOT - 700, '0:403', hookAuthFingerprint(OTHER));
        await write(BOOT - 500, '0:403', hookAuthFingerprint(TOKEN));
        expect(await drain(apply, { bootAt: BOOT })).toMatchObject({ applied: 1, refused: 2, refusedReplayed: 1 });
        expect(seen.map((d) => d.replayedAt)).toEqual([BOOT - 500]);
      } finally {
        delete (globalThis as { __ptTabTokens?: unknown }).__ptTabTokens;
      }
    });
  });

  it('spoolReasonClass keeps the count bounded; parseSpooledHook takes only a plain reason', async () => {
    const { parseSpooledHook, spoolReasonClass } = await import('@/lib/hook-spool');
    expect([null, 'no-url', 'no-token', 'no-curl', '7:000', '6:000', '28:000', '127:', '99:000', '0:503', '0:404', '0:308', '0:', '0:200x', 'weird']
      .map(spoolReasonClass))
      .toEqual(['unknown', 'no-url', 'no-token', 'no-curl', 'curl-7', 'curl-6', 'curl-28', 'curl-127', 'curl-other', 'http-5xx', 'http-4xx', 'http-3xx', 'http-none', 'other', 'other']);
    const parse = (why: unknown) => parseSpooledHook(JSON.stringify({ v: 1, at: 5, session: 's', query: '', body: null, why }))?.why;
    expect(parse('7:000')).toBe('7:000');
    expect([undefined, 7, 'A:B', 'x'.repeat(33), '7:000"', ''].map(parse)).toEqual([null, null, null, null, null, null]);
  });

  it('moves a file that fails to parse to bad/, and still applies the rest', async () => {
    const { seen, apply } = collect();
    const now = Date.now();
    await fs.mkdir(spoolDir(), { recursive: true });
    await fs.writeFile(path.join(spoolDir(), `${now - 1_500}-1-aa.json`), '{"v":1,"at":1500,"session":"pt-a","query":"","body":{"event":"st');
    await fs.writeFile(path.join(spoolDir(), 'stray.txt'), 'not a spool file');
    await spoolEvent(now - 2_000, claudePrompt());
    await spoolEvent(now - 1_000, claudeStop());
    expect(await drain(apply, { now })).toMatchObject({ applied: 2, bad: 2, dropped: 0 });
    expect(seen.map((d) => d.replayedAt)).toEqual([now - 2_000, now - 1_000]);
    expect((await fs.readdir(path.join(spoolDir(), 'bad'))).sort()).toEqual([`${now - 1_500}-1-aa.json`, 'stray.txt']);
    expect((await fs.readdir(spoolDir())).filter((n) => n !== 'bad')).toEqual([]);
  });

  it('bounds each replay: N replays that never settle finish within N x the bound, each moves to bad/ once, and the rest still apply', async () => {
    const now = Date.now();
    // One session each: a timed-out session's later events wait for the next drain (pinned below).
    const hung = [
      await spoolEvent(now - 4_000, claudePrompt('tmux-1'), '', 'tmux-1'),
      await spoolEvent(now - 3_000, claudeStop('tmux-2'), '', 'tmux-2'),
      await spoolEvent(now - 2_000, claudePrompt('tmux-3'), '', 'tmux-3'),
    ];
    await spoolEvent(now - 1_000, claudeStop());
    const seen: number[] = [];
    // A dispatch that never settles, as a replay queued behind a busy tab's lock.
    const apply = vi.fn((d: IHookDelivery) => {
      seen.push(d.replayedAt!);
      return d.replayedAt === now - 1_000 ? Promise.resolve() : new Promise<never>(() => {});
    });
    const bound = 100;
    const started = Date.now();
    const result = await drain(apply, { now, eventTimeoutMs: bound });
    const elapsed = Date.now() - started;
    expect(result).toMatchObject({ applied: 1, timedOut: 3, bad: 3 });
    expect(elapsed).toBeGreaterThanOrEqual(hung.length * bound - 5);
    expect(elapsed).toBeLessThan(hung.length * bound + 1_000);
    expect(seen).toEqual([now - 4_000, now - 3_000, now - 2_000, now - 1_000]);
    expect((await fs.readdir(path.join(spoolDir(), 'bad'))).sort()).toEqual([...hung].sort());
    expect(await fs.readdir(spoolDir())).toEqual(['bad']);
    expect(logs.lines.filter((line) => line.msg.includes('did not finish within 100 ms'))).toHaveLength(3);

    // Never retried.
    expect(await drain(apply, { now, eventTimeoutMs: bound })).toMatchObject({ applied: 0, timedOut: 0, bad: 0 });
    expect(apply).toHaveBeenCalledTimes(4);
  });

  it('an abandoned replay that settles later logs how and when, with its file name; one that applied leaves bad/, one that failed stays', async () => {
    const now = Date.now();
    const late = await spoolEvent(now - 2_000, claudePrompt('tmux-1'), '', 'tmux-1');
    const failing = await spoolEvent(now - 1_000, claudeStop('tmux-2'), '', 'tmux-2');
    const apply = vi.fn((d: IHookDelivery) => new Promise<void>((resolve, reject) => {
      setTimeout(() => (d.replayedAt === now - 2_000 ? resolve() : reject(new Error('late 5xx'))), 150);
    }));
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ applied: 0, timedOut: 2, bad: 2 });
    expect((await fs.readdir(path.join(spoolDir(), 'bad'))).sort()).toEqual([late, failing].sort());
    await waitFor(() => {
      const applied = logs.lines.find((line) => line.msg.startsWith(`abandoned replay of ${late} applied at +`));
      expect(applied).toMatchObject({ level: 'warn', fields: { file: late, removedFromBad: true } });
      expect(applied!.msg).toContain('its file is removed from bad/');
      expect((applied!.fields as { afterMs: number }).afterMs).toBeGreaterThanOrEqual(140);
      expect(logs.lines.find((line) => line.msg.startsWith(`abandoned replay of ${failing} failed at +`)))
        .toMatchObject({ level: 'warn', fields: { file: failing } });
    });
    expect(await fs.readdir(path.join(spoolDir(), 'bad'))).toEqual([failing]);
  });

  it('after a timeout, the drain leaves that session\'s later events for the next drain, in order; other sessions go on (PMUX-REMOTE-RESILIENCE fix 4)', async () => {
    const now = Date.now();
    await spoolEvent(now - 4_000, claudePrompt(), '', 'tmux-w');
    const later = await spoolEvent(now - 3_000, claudeStop(), '', 'tmux-w');
    await spoolEvent(now - 2_000, claudeStop('tmux-x'), '', 'tmux-x');
    let release!: () => void;
    const seen: Array<[string, number]> = [];
    const apply = vi.fn((d: IHookDelivery) => {
      const body = d.body as { session: string };
      seen.push([body.session, d.replayedAt!]);
      return d.replayedAt === now - 4_000 ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
    });
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ applied: 1, timedOut: 1, deferred: 1, bad: 1 });
    expect(seen).toEqual([['tmux-w', now - 4_000], ['tmux-x', now - 2_000]]);
    expect((await fs.readdir(spoolDir())).filter((n) => n !== 'bad')).toEqual([later]);
    release();
    await waitFor(async () => expect(await fs.readdir(path.join(spoolDir(), 'bad'))).toEqual([]));
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ applied: 1, deferred: 0 });
    expect(seen.at(-1)).toEqual(['tmux-w', now - 3_000]);
  });

  it('a later drain that starts while the abandoned replay still runs defers the session again; it applies once that replay settles (review r1)', async () => {
    const now = Date.now();
    await spoolEvent(now - 4_000, claudePrompt(), '', 'tmux-w');
    const later = await spoolEvent(now - 3_000, claudeStop(), '', 'tmux-w');
    let release!: () => void;
    const seen: number[] = [];
    const apply = vi.fn((d: IHookDelivery) => {
      seen.push(d.replayedAt!);
      return d.replayedAt === now - 4_000 ? new Promise<void>((resolve) => { release = resolve; }) : Promise.resolve();
    });
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ applied: 0, timedOut: 1, deferred: 1 });
    // The next poll's drain: the first replay is still running, so the later event waits again.
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ applied: 0, deferred: 1 });
    expect(seen).toEqual([now - 4_000]);
    expect((await fs.readdir(spoolDir())).filter((n) => n !== 'bad')).toEqual([later]);
    release();
    await waitFor(async () => expect(await fs.readdir(path.join(spoolDir(), 'bad'))).toEqual([]));
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ applied: 1, deferred: 0 });
    expect(seen).toEqual([now - 4_000, now - 3_000]);
  });

  it('a replay that never settles holds its session\'s later events at most HOOK_REPLAY_INFLIGHT_MAX_MS', async () => {
    const { HOOK_REPLAY_INFLIGHT_MAX_MS } = await import('@/lib/hook-spool');
    expect(HOOK_REPLAY_INFLIGHT_MAX_MS).toBe(600_000);
    const now = Date.now();
    await spoolEvent(now - 4_000, claudePrompt(), '', 'tmux-w');
    await spoolEvent(now - 3_000, claudeStop(), '', 'tmux-w');
    const apply = vi.fn((d: IHookDelivery) => (d.replayedAt === now - 4_000 ? new Promise<never>(() => {}) : Promise.resolve()));
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ timedOut: 1, deferred: 1 });
    expect(await drain(apply, { now: now + HOOK_REPLAY_INFLIGHT_MAX_MS - 1_000, eventTimeoutMs: 30 })).toMatchObject({ applied: 0, deferred: 1 });
    expect(await drain(apply, { now: now + HOOK_REPLAY_INFLIGHT_MAX_MS + 1_000, eventTimeoutMs: 30 })).toMatchObject({ applied: 1, deferred: 0 });
    expect(logs.lines.some((line) => line.msg.includes('an abandoned replay never settled'))).toBe(true);
  });

  it('gives a remote event a 30 s bound, and ages it from its pull, never from the remote hook\'s own time', async () => {
    const { HOOK_REPLAY_REMOTE_EVENT_TIMEOUT_MS, HOOK_REPLAY_WINDOW_MS } = await import('@/lib/hook-spool');
    expect(HOOK_REPLAY_REMOTE_EVENT_TIMEOUT_MS).toBe(30_000);
    const now = Date.now();
    await fs.mkdir(spoolDir(), { recursive: true });
    const old = now - HOOK_REPLAY_WINDOW_MS - 60_000;
    const remoteFile = (at: number, pulledAt: number, tag: string) => fs.writeFile(path.join(spoolDir(), `${at}-r42-${tag}.json`),
      JSON.stringify({ v: 1, at, pulledAt, session: 'pt-r', query: 'remote=claude&event=stop&session=pt-r', body: {} }));
    // Fired before the window, pulled just now (the host was unreachable): replayed.
    await remoteFile(old, now - 1_000, 'aa');
    // Pulled before the window and never replayed since: dropped.
    await remoteFile(old + 1, old + 2, 'bb');
    // A local event that old: dropped as before.
    await spoolEvent(old + 3, claudeStop());
    const timeouts: number[] = [];
    // 50 ms: past the 1 ms local bound, inside the remote one.
    const apply = vi.fn(async (d: IHookDelivery) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      timeouts.push(d.replayedAt!);
    });
    const result = await drain(apply, { now, eventTimeoutMs: 1, remoteEventTimeoutMs: 1_000 });
    expect(result).toMatchObject({ applied: 1, dropped: 2, timedOut: 0 });
    expect(timeouts).toEqual([old]);
  });

  it('a replay that settles within the bound is applied, and the default bound is 5 s', async () => {
    const { HOOK_REPLAY_EVENT_TIMEOUT_MS } = await import('@/lib/hook-spool');
    expect(HOOK_REPLAY_EVENT_TIMEOUT_MS).toBe(5_000);
    const now = Date.now();
    await spoolEvent(now - 1_000, claudeStop());
    const apply = vi.fn(() => new Promise<void>((resolve) => { setTimeout(resolve, 20); }));
    expect(await drain(apply, { now, eventTimeoutMs: 1_000 })).toMatchObject({ applied: 1, timedOut: 0, bad: 0 });
  });

  it('moves a file whose replay throws (a 5xx event) to bad/ once, and never retries it', async () => {
    const now = Date.now();
    await spoolEvent(now - 1_000, claudeStop());
    const apply = vi.fn(async () => { throw new Error('boom'); });
    expect(await drain(apply, { now })).toMatchObject({ applied: 0, bad: 1 });
    expect(await drain(apply, { now })).toMatchObject({ applied: 0, bad: 0 });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(await fs.readdir(path.join(spoolDir(), 'bad'))).toHaveLength(1);
  });

  // A file another remover took while the drain held its name: skip that one file, never fail the drain (the lead, for
  // the spool bound; tests drafted by rcpt-R0).
  it('a file removed while its replay threw is gone, not bad, and the drain goes on', async () => {
    const now = Date.now();
    const removed = await spoolEvent(now - 2_000, claudeStop('tmux-t'), '', 'tmux-t');
    await spoolEvent(now - 1_000, claudeStop('tmux-u'), '', 'tmux-u');
    const apply = vi.fn(async (d: IHookDelivery) => {
      if ((d.body as { session: string }).session !== 'tmux-t') return;
      await fs.rm(path.join(spoolDir(), removed));
      throw new Error('boom');
    });
    expect(await drain(apply, { now })).toMatchObject({ applied: 1, bad: 0 });
    expect(apply).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(spoolDir())).toEqual(['bad']);
    expect(await fs.readdir(path.join(spoolDir(), 'bad'))).toEqual([]);
    expect(logs.lines.filter((line) => line.msg.startsWith('spooled hook event gone before its move to bad/: replay threw: boom'))).toHaveLength(1);
  });

  it('a file removed while its replay timed out is gone, not bad; the timeout still counts', async () => {
    const now = Date.now();
    const removed = await spoolEvent(now - 2_000, claudeStop('tmux-v'), '', 'tmux-v');
    let release!: () => void;
    const apply = vi.fn(async () => {
      await fs.rm(path.join(spoolDir(), removed));
      await new Promise<void>((resolve) => { release = resolve; });
    });
    expect(await drain(apply, { now, eventTimeoutMs: 30 })).toMatchObject({ applied: 0, timedOut: 1, bad: 0 });
    expect(await fs.readdir(path.join(spoolDir(), 'bad'))).toEqual([]);
    release();
    await waitFor(() => expect(logs.lines.find((line) => line.msg.startsWith(`abandoned replay of ${removed} applied at +`)))
      .toMatchObject({ fields: { removedFromBad: false } }));
  });

  it('any other failure of the move to bad/ still fails the drain', async () => {
    const now = Date.now();
    await spoolEvent(now - 1_000, claudeStop('tmux-w'), '', 'tmux-w');
    const { agentSide } = await import('@/lib/agent-side');
    const files = agentSide().files;
    const rename = vi.spyOn(files, 'rename').mockRejectedValueOnce(Object.assign(new Error('EACCES: denied'), { code: 'EACCES' }));
    await expect(drain(vi.fn(async () => { throw new Error('boom'); }), { now })).rejects.toMatchObject({ code: 'EACCES' });
    rename.mockRestore();
  });

  it('drops a file past the replay window without dispatching it', async () => {
    const { HOOK_REPLAY_WINDOW_MS } = await import('@/lib/hook-spool');
    const { seen, apply } = collect();
    const now = Date.now();
    await spoolEvent(now - HOOK_REPLAY_WINDOW_MS - 1, claudeStop());
    await spoolEvent(now - HOOK_REPLAY_WINDOW_MS + 1_000, claudePrompt());
    expect(await drain(apply, { now })).toMatchObject({ applied: 1, dropped: 1 });
    expect(seen.map((d) => d.replayedAt)).toEqual([now - HOOK_REPLAY_WINDOW_MS + 1_000]);
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('bounds the spool: drops the oldest beyond the file limit, unreplayed', async () => {
    const { seen, apply } = collect();
    for (const at of [100, 5_000, 6_000, 7_000, 8_000, 9_000]) await spoolEvent(at, claudeStop());
    expect(await drain(apply, { now: 10_000, maxAgeMs: 6_000, maxFiles: 3 })).toMatchObject({ applied: 3, dropped: 3 });
    expect(seen.map((d) => d.replayedAt)).toEqual([7_000, 8_000, 9_000]);
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('a file whose body the hook dropped for size is deleted and never dispatched', async () => {
    const { seen, apply } = collect();
    const now = Date.now();
    await fs.mkdir(spoolDir(), { recursive: true });
    await fs.writeFile(path.join(spoolDir(), `${now - 1_000}-1-bb.json`),
      JSON.stringify({ v: 1, at: now - 1_000, session: 'pt-a', query: 'kind=tool&session=pt-a', bodyDropped: true, bodyLength: 300_000, body: null }));
    expect(await drain(apply, { now })).toMatchObject({ applied: 0, metadataOnly: 1, bad: 0 });
    expect(seen).toEqual([]);
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('prunes bad/ entries older than 7 days and orphaned temporaries older than 10 minutes; keeps younger ones', async () => {
    const { apply } = collect();
    const bad = path.join(spoolDir(), 'bad');
    await fs.mkdir(path.join(bad, 'rollback-20260901T000000Z'), { recursive: true });
    await fs.writeFile(path.join(bad, 'rollback-20260901T000000Z', '1-1-aa.json'), '{}');
    await fs.writeFile(path.join(bad, 'old.json'), '{}');
    await fs.writeFile(path.join(bad, 'young.json'), '{}');
    await fs.writeFile(path.join(spoolDir(), '.1-1-old.json.tmp'), '{"v":1,');
    await fs.writeFile(path.join(spoolDir(), '.2-1-young.json.tmp'), '{"v":1,');
    await age(path.join(bad, 'rollback-20260901T000000Z'), 8 * 24 * 60 * MIN);
    await age(path.join(bad, 'old.json'), 8 * 24 * 60 * MIN);
    await age(path.join(spoolDir(), '.1-1-old.json.tmp'), 11 * MIN);

    expect(await drain(apply)).toMatchObject({ prunedBad: 2, prunedTmp: 1 });
    expect(await fs.readdir(bad)).toEqual(['young.json']);
    expect((await fs.readdir(spoolDir())).sort()).toEqual(['.2-1-young.json.tmp', 'bad']);
  });

  it('never prunes, quarantines or replays the server\'s own .floors.json, however old', async () => {
    const { seen, apply } = collect();
    await fs.mkdir(spoolDir(), { recursive: true });
    const floors = path.join(spoolDir(), '.floors.json');
    await fs.writeFile(floors, '{"w":1}\n');
    await age(floors, 30 * 24 * 60 * MIN);
    expect(await drain(apply)).toEqual({ applied: 0, bad: 0, timedOut: 0, deferred: 0, dropped: 0, metadataOnly: 0, refused: 0, refusedReplayed: 0, prunedBad: 0, prunedTmp: 0 });
    expect(seen).toEqual([]);
    expect(await fs.readdir(spoolDir())).toEqual(['.floors.json']);
  });

  it('dates no event after now', async () => {
    const { seen, apply } = collect();
    const now = Date.now();
    await spoolEvent(now + 9_000, claudeStop());
    await drain(apply, { now });
    expect(seen.map((d) => d.replayedAt)).toEqual([now]);
  });

  it('the health route answers while a large spool drains', async () => {
    const now = Date.now();
    await fs.mkdir(spoolDir(), { recursive: true });
    await Promise.all(Array.from({ length: 400 }, (_, i) => fs.writeFile(
      path.join(spoolDir(), `${now - 10_000 + i}-1-${i.toString(16).padStart(8, '0')}.json`),
      JSON.stringify({ v: 1, at: now - 10_000 + i, session: 'pt-a', query: '', body: claudePrompt() }),
    )));
    // Loaded first: on a busy host the module load alone outlasted the drain (2026-10-16, load 17).
    const { default: health } = await import('@/pages/api/health');
    let applied = 0;
    let done = false;
    const draining = drain(async () => { applied += 1; }, { now }).then(() => { done = true; });
    await new Promise((resolve) => setImmediate(resolve));

    const answer = await new Promise((resolve) => {
      health({} as never, { json: resolve } as never);
    });
    expect(answer).toMatchObject({ app: 'purplemux' });
    expect(done).toBe(false);
    await draining;
    expect(applied).toBe(400);
  });

  it('an absent spool directory is an empty spool', async () => {
    const { seen, apply } = collect();
    expect(await drain(apply)).toEqual({ applied: 0, bad: 0, timedOut: 0, deferred: 0, dropped: 0, metadataOnly: 0, refused: 0, refusedReplayed: 0, prunedBad: 0, prunedTmp: 0 });
    expect(seen).toEqual([]);
  });
});

describe('server boot wiring (ADR-0020)', () => {
  it('sets the drain before the status manager starts, starts the boot drains, unawaited, once the server listens and the port file exists, gates the inbox on them, and awaits the floors at shutdown', async () => {
    const server = await fs.readFile(path.join(__dirname, '..', '..', '..', 'server.ts'), 'utf-8');
    // ADR-0022: the drain pulls remote tabs' spools first, then replays this server's spool.
    const wire = server.indexOf('getStatusManager().setHookSpoolDrain(() => drainHookSpoolsWithRemotePull(dispatchHook));');
    const init = server.indexOf('await getStatusManager().init();');
    const listen = server.indexOf('? await startDev(port, appDir, bindPlan.host)');
    const portFile = server.indexOf('await ensureHookSettings(result.port);');
    const boot = server.indexOf('  getStatusManager().startBootHookSpoolDrains();');
    const notes = server.indexOf('  await startNotes();');
    const inbox = server.indexOf('  await startInbox({ firstTickAfter: getStatusManager().bootHookSpoolDrained() });');
    expect(wire).toBeGreaterThan(0);
    expect(wire).toBeLessThan(init);
    expect(listen).toBeGreaterThan(init);
    expect(portFile).toBeGreaterThan(listen);
    expect(boot).toBeGreaterThan(portFile);
    // The inbox starts before listen but holds its first tick for the first boot drain.
    expect(inbox).toBeGreaterThan(init);
    expect(inbox).toBeLessThan(listen);
    // Notes install their paste-time preflight before the inbox can drain persisted notices.
    expect(notes).toBeGreaterThan(init);
    expect(notes).toBeLessThan(inbox);
    // The graceful shutdown awaits the status manager, which saves the hook floors.
    expect(server).toContain('  await gracefulStatusShutdown();');
    expect(server).not.toContain('await getStatusManager().drainHookSpool()');
    expect(server).not.toContain('await getStatusManager().startBootHookSpoolDrains()');
  });
});

// PMUX-STUCK-BUSY: a remote tab's stop spooled; Claude's idle notification about 60 s later posted live and raised the
// floor although it applied no state; the stop then replayed under that floor, history only, and the tab stayed busy
// for hours. ADR-0020 §4 (amended): only an event that applies a state raises the floor; a stop under a floor that no
// newer state event set still ends a busy turn; a busy tab whose pane shows an idle prompt is reconciled.
describe('a lost turn end never leaves a tab busy (PMUX-STUCK-BUSY)', () => {
  type TInternals = {
    tabs: Map<string, ITabStatusEntry>;
    stuckNudgedTabs: Map<string, number>;
    idleReconcileReadAt: Map<string, number>;
    hookFloors: { raise: (tabId: string, at: number) => void };
    reportDeadJobs: (tabId: string) => Promise<boolean>;
    stopGate: { decisions: Map<string, unknown> };
    looksStalled: (tabId: string, entry: ITabStatusEntry, now: number) => Promise<boolean>;
    takeRemoteCapture: (host: string, session: string) => string | null | undefined;
    reconcileIdlePrompt: (tabId: string, entry: ITabStatusEntry, now: number) => Promise<{ outcome: string; stalled?: boolean }>;
  };
  const inner = (manager: StatusManager) => manager as unknown as TInternals;
  const fixture = async (name: string) => fs.readFile(path.join(__dirname, '../../fixtures/panes', name), 'utf-8');
  const busyEntry = (over: Partial<ITabStatusEntry> = {}): ITabStatusEntry => ({
    cliState: 'busy', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-w', panelType: 'claude-code',
    agentProviderId: 'claude', jsonlPath: null, lastEvent: { name: 'prompt-submit', at: Date.now() - 120_000, seq: 1 }, eventSeq: 1,
    ...over,
  });
  const logged = (text: string) => logs.lines.filter((line) => line.msg.includes(text));

  it('a live non-input notification raises no floor: the stop spooled before it replays and ends the turn', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry = busyEntry();
    manager.registerTab('w', entry);
    const stopAt = Date.now() - 61_000;
    manager.updateTabFromHook('tmux-w', 'notification', 'idle_prompt');
    expect(entry.cliState).toBe('busy');
    await spoolEvent(stopAt, claudeStop());

    await manager.drainHookSpool();

    await waitFor(() => expect(entry.cliState).toBe('ready-for-review'));
    expect(entry.lastEvent).toMatchObject({ name: 'stop', at: stopAt });
    expect(manager.getHookHistory('w').find((item) => item.event === 'stop')).toEqual({ event: 'stop', at: stopAt, replayed: true, stale: false });
    await manager.shutdown();
    expect(JSON.parse(await fs.readFile(path.join(spoolDir(), '.floors.json'), 'utf-8'))).toEqual({ w: stopAt });
  });

  it('a stop under a floor the old rule saved still ends the busy turn when no newer state event was applied: logged', async () => {
    const floor = Date.now() - 30_000;
    await fs.mkdir(spoolDir(), { recursive: true });
    await fs.writeFile(path.join(spoolDir(), '.floors.json'), JSON.stringify({ w: floor }));
    state.tabs = [tab('w')];
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry = inner(manager).tabs.get('w')!;
    Object.assign(entry, { cliState: 'busy', agentProviderId: 'claude', lastEvent: { name: 'prompt-submit', at: floor - 120_000, seq: 1 }, eventSeq: 1 });
    await spoolEvent(floor - 60_000, claudeStop());

    await manager.drainHookSpool();

    await waitFor(() => expect(entry.cliState).toBe('ready-for-review'));
    expect(logged('replayed stop under the floor applied')).toHaveLength(1);
    expect(logged('replayed stop under the floor applied')[0].fields).toMatchObject({ tabId: 'w', event: 'stop', at: floor - 60_000, floor });
  });

  describe('the rescue holds only for a stop that is still the newest state event of a busy tab', () => {
    const T0 = () => Date.now() - 120_000;
    const setup = async (over: Partial<ITabStatusEntry> = {}) => {
      const { manager } = await managerWithPaste();
      await manager.init();
      const entry = busyEntry({ lastEvent: { name: 'prompt-submit', at: T0(), seq: 1 }, ...over });
      manager.registerTab('w', entry);
      // A floor the earlier rule raised on a non-state event (a live idle notification): no newer observation of the tab.
      inner(manager).hookFloors.raise('w', Date.now());
      return { manager, entry };
    };
    const replayStop = (manager: StatusManager, at: number) => manager.handleProviderEvent('claude', 'tmux-w', { kind: 'stop' }, at, { replayed: true });

    it('applies a stop strictly after the latest state event', async () => {
      const { manager, entry } = await setup();
      const at = entry.lastEvent!.at + 1;
      replayStop(manager, at);
      await waitFor(() => expect(entry.cliState).toBe('ready-for-review'));
      expect(entry.lastEvent).toMatchObject({ name: 'stop', at });
    });

    it.each([
      ['at the same time as the latest state event (strict)', {}, (e: ITabStatusEntry) => e.lastEvent!.at],
      ['before the agent launch', { lastResumeOrStartedAt: Date.now() - 10_000 }, (e: ITabStatusEntry) => e.lastEvent!.at + 1],
      ['with no latest state event (a restart)', { lastEvent: null }, () => Date.now() - 60_000],
      ['of a tab that waits on its human (needs-input)', { cliState: 'needs-input' as const }, (e: ITabStatusEntry) => e.lastEvent!.at + 1],
    ])('keeps history only for a stop %s', async (_label, over, atOf) => {
      const { manager, entry } = await setup(over as Partial<ITabStatusEntry>);
      const stateBefore = entry.cliState;
      const at = atOf(entry);
      replayStop(manager, at);
      await settle();
      expect(entry.cliState).toBe(stateBefore);
      expect(manager.getHookHistory('w').find((item) => item.event === 'stop')).toMatchObject({ at, stale: true });
    });

    it('keeps history only for a stop older than a newer live prompt', async () => {
      const { manager, entry } = await setup();
      const stopAt = Date.now() - 30_000;
      manager.updateTabFromHook('tmux-w', 'prompt-submit');
      replayStop(manager, stopAt);
      await settle();
      expect(entry.cliState).toBe('busy');
      expect(manager.getHookHistory('w').find((item) => item.event === 'stop')).toMatchObject({ at: stopAt, stale: true });
    });

    // r2 CONCERN: (1) turn N ends, its stop is lost to the spool; (2) turn N+1 starts, its prompt-submit is lost too;
    // (3) the agent auto-compacts in turn N+1 and the live pre-compact raises the floor; (4) the stop replays under it.
    // The tab works: the stop must not mark it ready. It stays busy; the idle-prompt reconcile decides from the pane.
    it('keeps a WORKING tab busy: a compaction after the lost stop proves a newer turn (steps 1-4)', async () => {
      const { manager } = await managerWithPaste();
      await manager.init();
      const entry = busyEntry({ lastEvent: { name: 'prompt-submit', at: Date.now() - 300_000, seq: 1 } });
      manager.registerTab('w', entry);
      const lostStopAt = Date.now() - 200_000;
      await spoolEvent(lostStopAt, claudeStop());
      manager.updateTabFromHook('tmux-w', 'pre-compact');

      await manager.drainHookSpool();
      await settle();

      expect(entry.cliState).toBe('busy');
      expect(manager.getHookHistory('w').find((item) => item.event === 'stop')).toEqual({ event: 'stop', at: lostStopAt, replayed: true, stale: true });
      expect(logged('replayed stop under the floor applied')).toEqual([]);
    });

    it('keeps a tab busy when a tool call came after the stop, under a floor the earlier rule raised', async () => {
      const { manager, entry } = await setup();
      const stopAt = entry.lastEvent!.at + 1;
      manager.handleToolActivity('claude', 'tmux-w', { tool: 'Bash', paths: [], failed: false } as never);
      replayStop(manager, stopAt);
      await settle();
      expect(entry.cliState).toBe('busy');
    });

    it('keeps history only for a local stop past the replay window, even when it would be the newest state event', async () => {
      const { HOOK_REPLAY_WINDOW_MS } = await import('@/lib/hook-spool');
      const old = Date.now() - HOOK_REPLAY_WINDOW_MS - 60_000;
      const { manager, entry } = await setup({ lastEvent: { name: 'prompt-submit', at: old - 60_000, seq: 1 } });
      replayStop(manager, old);
      await settle();
      expect(entry.cliState).toBe('busy');
    });
  });

  it('a stop filed history only leaves no held stop decision behind for a later stop', async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry = busyEntry({ cliState: 'idle' });
    manager.registerTab('w', entry);
    manager.updateTabFromHook('tmux-w', 'prompt-submit');
    manager.updateTabFromHook('tmux-w', 'stop');
    await waitFor(() => expect(entry.cliState).not.toBe('busy'));
    await spoolEvent(Date.now() - 60_000, { hook_event_name: 'Stop' }, 'kind=stop&session=tmux-w');

    await manager.drainHookSpool();

    expect(manager.getHookHistory('w').filter((item) => item.event === 'stop' && item.stale)).toHaveLength(1);
    expect(inner(manager).stopGate.decisions.has('w')).toBe(false);
  });

  describe('the busy reconcile reads the pane of a stalled Claude tab', () => {
    const OLD = () => Date.now() - 11 * 60_000;
    const setup = async (over: Partial<ITabStatusEntry> = {}, stalled = true) => {
      const { manager, paste } = await managerWithPaste();
      await manager.init();
      const entry = busyEntry({ lastEvent: { name: 'prompt-submit', at: OLD(), seq: 1 }, ...over });
      manager.registerTab('w', entry);
      const stall = vi.spyOn(inner(manager), 'looksStalled').mockResolvedValue(stalled);
      const tmux = await import('@/lib/tmux');
      const capture = vi.mocked(tmux.capturePaneContent);
      return { manager, entry, stall, capture, paste };
    };

    it('an idle prompt and a quiet transcript: a synthetic live stop classifies the turn, logged; a late replay of the lost stop is history only', async () => {
      const { manager, entry, capture } = await setup();
      capture.mockResolvedValue(await fixture('claude-empty-composer.ansi'));
      const lostStopAt = Date.now() - 10 * 60_000;

      // The first idle read only starts the pair; the second, the same screen, reconciles.
      expect(await inner(manager).reconcileIdlePrompt('w', entry, Date.now())).toEqual({ outcome: 'pending', stalled: true });
      expect(entry.cliState).toBe('busy');
      expect(await inner(manager).reconcileIdlePrompt('w', entry, Date.now() + 1_000)).toEqual({ outcome: 'reconciled', stalled: true });

      await waitFor(() => expect(entry.cliState).toBe('ready-for-review'));
      expect(entry.lastEvent?.name).toBe('stop');
      expect(logged('busy reconciled')).toHaveLength(1);
      expect(logged('busy reconciled')[0].fields).toMatchObject({ tabId: 'w', lastEvent: 'prompt-submit' });
      manager.handleProviderEvent('claude', 'tmux-w', { kind: 'stop' }, lostStopAt, { replayed: true });
      expect(manager.getHookHistory('w').find((item) => item.at === lostStopAt)).toMatchObject({ stale: true });
    });

    it('a busy pane (esc to interrupt) stays busy, and the pane is read again only after 5 minutes', async () => {
      const { manager, entry, capture } = await setup();
      capture.mockResolvedValue(await fixture('claude-busy-empty-composer.ansi'));
      const now = Date.now();
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now)).outcome).toBe('not-idle');
      expect(entry.cliState).toBe('busy');
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 4 * 60_000)).outcome).toBe('skipped');
      expect(capture).toHaveBeenCalledTimes(1);
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 5 * 60_000 + 1)).outcome).toBe('not-idle');
      expect(capture).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['a tab WAITING on its own stop', { lastEvent: { name: 'stop' as const, at: Date.now() - 11 * 60_000, seq: 2 }, eventSeq: 2, turnEnd: { kind: 'waiting' as const, at: Date.now() - 11 * 60_000, seq: 2 } }, true],
      ['a Codex tab', { panelType: 'codex-cli' as const, agentProviderId: 'codex' }, true],
      ['a tab whose transcript is not quiet', {}, false],
    ])('never reads the pane of %s', async (_label, over, stalled) => {
      const { manager, entry, capture } = await setup(over as Partial<ITabStatusEntry>, stalled);
      capture.mockResolvedValue(await fixture('claude-empty-composer.ansi'));
      expect((await inner(manager).reconcileIdlePrompt('w', entry, Date.now())).outcome).toBe('skipped');
      expect(capture).not.toHaveBeenCalled();
      expect(entry.cliState).toBe('busy');
    });

    it('two idle reads that differ are not reconciled, and the next decision waits 5 minutes', async () => {
      const { manager, entry, capture } = await setup();
      const idle = await fixture('claude-empty-composer.ansi');
      capture.mockResolvedValueOnce(idle).mockResolvedValueOnce(`${idle.trimEnd()}\nnew output line\n`);
      const now = Date.now();
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now)).outcome).toBe('pending');
      // The second read shows another screen: something redrew it.
      const rule = '─'.repeat(40);
      capture.mockReset();
      capture.mockResolvedValueOnce(['✻ Baked for 3s', 'more text', rule, '❯ ', rule, '  ? for shortcuts'].join('\n'));
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 1_000)).outcome).toBe('not-idle');
      expect(entry.cliState).toBe('busy');
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 2_000)).outcome).toBe('skipped');
    });

    // r2 nit 2, the single-string risk: the busy footer evidence is `esc to interrupt` alone. A Claude release that
    // renames it shows a busy pane that `paneShowsIdleClaudePrompt` reads as idle. The second read catches a working
    // TUI because its screen moves (here: the output grows between reads); the failure direction is "not reconciled".
    it('a busy pane without the busy footer text is not reconciled while its screen moves', async () => {
      const { manager, entry, capture } = await setup();
      const rule = '─'.repeat(40);
      const frame = (lines: string[]) => [...lines, rule, '❯ ', rule, '  ⏵⏵ auto mode on (shift+tab to cycle) · ctrl+c to stop'].join('\n');
      const { paneShowsIdleClaudePrompt } = await import('@/lib/composer-readiness');
      expect(paneShowsIdleClaudePrompt(frame(['writing the answer, part 1']))).toBe(true);
      capture.mockResolvedValueOnce(frame(['writing the answer, part 1'])).mockResolvedValueOnce(frame(['writing the answer, part 1', 'part 2']));
      const now = Date.now();
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now)).outcome).toBe('pending');
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 1_000)).outcome).toBe('not-idle');
      expect(entry.cliState).toBe('busy');
      expect(logged('busy reconciled')).toEqual([]);
    });

    it('a hook event between the two reads starts the pair again', async () => {
      const { manager, entry, capture } = await setup();
      capture.mockResolvedValue(await fixture('claude-empty-composer.ansi'));
      const now = Date.now();
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now)).outcome).toBe('pending');
      manager.updateTabFromHook('tmux-w', 'notification');
      entry.cliState = 'busy';
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 1_000)).outcome).toBe('pending');
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 2_000)).outcome).toBe('reconciled');
    });

    it('a dead registered job speaks first: its report reaches the orchestrator, and the pane is not read that poll (L49)', async () => {
      state.tabs = [tab('root'), tab('w')];
      const { manager } = await managerWithPaste();
      await manager.init();
      const entry = inner(manager).tabs.get('w')!;
      Object.assign(entry, { cliState: 'busy', agentProviderId: 'claude', lastEvent: { name: 'prompt-submit', at: OLD(), seq: 1 }, eventSeq: 1 });
      vi.spyOn(inner(manager), 'looksStalled').mockResolvedValue(true);
      const reconcile = vi.spyOn(inner(manager), 'reconcileIdlePrompt');
      liveness.reconcileJobs = async (tabId, emit) => {
        emit({ kind: 'bg-failed', job: { workspaceId: 'ws-1', tabId, pid: 4711, label: 'gate', registeredAt: Date.now() - 60_000 }, exitCode: 2, stderrTail: null });
        return { reported: 1, pendingDead: 0 };
      };
      const tmux = await import('@/lib/tmux');
      vi.mocked(tmux.capturePaneContent).mockResolvedValue(await fixture('claude-empty-composer.ansi'));

      await manager.poll();

      await waitFor(() => expect(logged('liveness nudge').map((line) => line.fields)).toEqual([
        // Routed to the orchestrator as a job report (a digest the tab-event router holds for its next prompt).
        expect.objectContaining({ tabId: 'w', kind: 'bg-failed', targetTabId: 'root', wakeClass: 'digest' }),
      ]));
      expect(reconcile).not.toHaveBeenCalled();
      expect(entry.cliState).toBe('busy');
    });

    it('a hook that lands while the pane is read decides, not the reading', async () => {
      const { manager, entry, capture } = await setup();
      const idle = await fixture('claude-empty-composer.ansi');
      capture.mockImplementation(async () => {
        manager.updateTabFromHook('tmux-w', 'prompt-submit');
        return idle;
      });
      expect((await inner(manager).reconcileIdlePrompt('w', entry, Date.now())).outcome).toBe('not-idle');
      expect(entry.cliState).toBe('busy');
    });

    it('a remote pane takes two polls: pending first (the throttle not started), then the read reconciles', async () => {
      const { manager, entry, capture } = await setup({ host: 'remote-a', tmuxSession: 'tmux-w' });
      const idle = await fixture('claude-empty-composer.ansi');
      const take = vi.spyOn(inner(manager), 'takeRemoteCapture')
        .mockReturnValueOnce(undefined).mockReturnValueOnce(idle).mockReturnValueOnce(undefined).mockReturnValueOnce(idle);
      const now = Date.now();
      expect(await inner(manager).reconcileIdlePrompt('w', entry, now)).toEqual({ outcome: 'pending', stalled: true });
      expect(inner(manager).idleReconcileReadAt.has('w')).toBe(false);
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 1_000)).outcome).toBe('pending');
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 2_000)).outcome).toBe('pending');
      expect((await inner(manager).reconcileIdlePrompt('w', entry, now + 3_000)).outcome).toBe('reconciled');
      expect(take).toHaveBeenCalledWith('remote-a', 'tmux-w');
      expect(capture).not.toHaveBeenCalled();
      await waitFor(() => expect(entry.cliState).not.toBe('busy'));
    });

    it('the poll reconciles a tab already nudged as stuck (outside the one-nudge latch), and sends no second stuck nudge', async () => {
      state.tabs = [tab('w')];
      const { manager, paste } = await managerWithPaste();
      await manager.init();
      const entry = inner(manager).tabs.get('w')!;
      Object.assign(entry, { cliState: 'busy', agentProviderId: 'claude', lastEvent: { name: 'prompt-submit', at: OLD(), seq: 1 }, eventSeq: 1 });
      inner(manager).stuckNudgedTabs.set('w', Date.now() - 60 * 60_000);
      vi.spyOn(inner(manager), 'looksStalled').mockResolvedValue(true);
      const tmux = await import('@/lib/tmux');
      vi.mocked(tmux.capturePaneContent).mockResolvedValue(await fixture('claude-empty-composer.ansi'));

      await manager.poll();
      expect(entry.cliState).toBe('busy');
      await manager.poll();

      await waitFor(() => expect(entry.cliState).not.toBe('busy'));
      expect(logged('busy reconciled')).toHaveLength(1);
      expect(paste.mock.calls.filter(([, message]) => /stuck|STALLED/i.test(message))).toEqual([]);
    });
  });
});

// later_codex_nested_exec. A `codex exec` that the agent runs in its shell inherits PURPLEMUX_CODEX_GENERATION and TMUX,
// so IF its hooks reach the hook script they post with the tab's session and generation. Its rollout's session_meta,
// measured 4 Dec 2026 on mdserver1 (codex-cli 0.160.1, three exec rollouts): source "exec", thread_source "user",
// originator "codex_exec". Reproduced first (the tab re-keyed to the nested run and its Stop ended the root's turn); the
// lead's ruling (a): under a tab bound to another session its hooks are dropped like a subagent's, live and replayed.
describe('the hooks of a codex exec that the agent runs (later_codex_nested_exec)', () => {
  const OLD = '0190a1b2-c3d4-7e5f-8a6b-0000000000a1';
  const NESTED = '0190a1b2-c3d4-7e5f-8a6b-0000000000a2';
  const QUERY = { provider: 'codex', tmuxSession: 'tmux-c', generation: 'g1' };
  const rollout = (id: string) => path.join(state.home, '.codex', 'sessions', '2026', '12', '04', `rollout-2026-12-04T02-00-00-${id}.jsonl`);
  const hook = (event: string, id: string, fields: Record<string, unknown> = {}) => ({ hook_event_name: event, session_id: id, transcript_path: rollout(id), ...fields });
  const writeRollout = async (id: string, meta: Record<string, unknown>) => {
    await fs.mkdir(path.dirname(rollout(id)), { recursive: true });
    await fs.writeFile(rollout(id), `${JSON.stringify({ type: 'session_meta', payload: { id, ...meta } })}\n`);
  };

  /** Tab c runs its root Codex session OLD, in a turn (busy); NESTED is a `codex exec` the agent started in its shell. */
  const nestedRun = async () => {
    await writeRollout(OLD, { source: 'cli', thread_source: 'user', originator: 'codex_cli_rs' });
    await writeRollout(NESTED, { source: 'exec', thread_source: 'user', originator: 'codex_exec' });
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry: ITabStatusEntry = {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'c', tmuxSession: 'tmux-c', panelType: 'codex-cli',
      agentProviderId: 'codex', agentSessionId: OLD, jsonlPath: rollout(OLD), lastEvent: null, eventSeq: 0,
    };
    manager.registerTab('c', entry);
    const { dispatchHook } = await import('@/lib/hook-dispatch');
    return {
      manager, entry,
      live: (body: unknown, at: number) => dispatchHook({ query: { ...QUERY, occurredAt: String(at) }, body }),
      spool: (body: unknown, at: number) => spoolEvent(at, body, new URLSearchParams(QUERY).toString(), 'tmux-c'),
    };
  };

  it('live: its SessionStart does not re-key the tab, and its Stop does not end the root\'s turn', async () => {
    const { entry, live } = await nestedRun();
    const at = Date.now() - 3_000;
    await live(hook('UserPromptSubmit', OLD, { prompt: 'run the build' }), at - 1_000);
    expect(entry.cliState).toBe('busy');
    const before = structuredClone(entry);
    await live(hook('SessionStart', NESTED, { source: 'startup' }), at);
    await live(hook('PostToolUse', NESTED, { tool_name: 'shell' }), at + 200);
    await live(hook('Stop', NESTED), at + 500);
    expect(entry).toEqual(before);
    expect(entry).toMatchObject({ agentSessionId: OLD, jsonlPath: rollout(OLD), cliState: 'busy' });
  });

  it('replayed: the drain drops them too, and removes their files', async () => {
    const { manager, entry, live, spool } = await nestedRun();
    const at = Date.now() - 5_000;
    await live(hook('UserPromptSubmit', OLD, { prompt: 'run the build' }), at - 1_000);
    await spool(hook('SessionStart', NESTED, { source: 'startup' }), at);
    await spool(hook('Stop', NESTED), at + 500);
    await manager.drainHookSpool();
    expect(entry).toMatchObject({ agentSessionId: OLD, jsonlPath: rollout(OLD), cliState: 'busy' });
    expect(entry.lastEvent).not.toMatchObject({ name: 'stop' });
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('the root\'s own Stop after them still ends the turn', async () => {
    const { entry, live } = await nestedRun();
    const at = Date.now() - 3_000;
    await live(hook('UserPromptSubmit', OLD, { prompt: 'run the build' }), at - 1_000);
    await live(hook('Stop', NESTED), at);
    await live(hook('Stop', OLD), at + 500);
    expect(entry.lastEvent).toMatchObject({ name: 'stop' });
    await waitFor(() => expect(entry.cliState).not.toBe('busy'));
  });

  it('control: a native subagent\'s hooks are dropped, live and replayed', async () => {
    const { manager, entry, live, spool } = await nestedRun();
    await writeRollout(NESTED, { thread_source: 'subagent' });
    const at = Date.now() - 5_000;
    await live(hook('UserPromptSubmit', OLD, { prompt: 'go' }), at - 1_000);
    await live(hook('SessionStart', NESTED, { source: 'startup' }), at);
    await spool(hook('Stop', NESTED), at + 500);
    await manager.drainHookSpool();
    expect(entry).toMatchObject({ agentSessionId: OLD, jsonlPath: rollout(OLD), cliState: 'busy' });
  });
});

describe('a live Codex hook whose process proof could not be read (later_codex_unread_proof)', () => {
  const QUERY = { provider: 'codex', tmuxSession: 'tmux-c', generation: 'g1' };
  const codexHook = (event: string, fields: Record<string, unknown> = {}) =>
    ({ hook_event_name: event, session_id: 'sess-c', transcript_path: CODEX_C_ROLLOUT, ...fields });
  const UNREAD = { ok: false, reason: 'process-identity-unavailable' } as const;

  /** Tab c runs Codex in a turn; `live` posts a hook at `at` as the hook script does, `spool` writes the file it spools. */
  const codexTurn = async () => {
    const { manager } = await managerWithPaste();
    await manager.init();
    const entry: ITabStatusEntry = {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'c', tmuxSession: 'tmux-c', panelType: 'codex-cli',
      agentProviderId: 'codex', agentSessionId: 'sess-c', jsonlPath: CODEX_C_ROLLOUT, lastEvent: null, eventSeq: 0,
    };
    manager.registerTab('c', entry);
    const { dispatchHook } = await import('@/lib/hook-dispatch');
    const lifecycle = await import('@/lib/providers/codex/launch-lifecycle');
    return {
      manager,
      entry,
      lifecycle,
      live: (body: unknown, at: number) => dispatchHook({ query: { ...QUERY, occurredAt: String(at) }, body }),
      spool: (body: unknown, at: number) => spoolEvent(at, body, new URLSearchParams(QUERY).toString(), 'tmux-c'),
    };
  };

  it('a Stop answered 503 changes nothing; the drain applies it and ends the turn', async () => {
    const { manager, entry, lifecycle, live, spool } = await codexTurn();
    const at = Date.now() - 3_000;
    await live(codexHook('UserPromptSubmit', { prompt: 'go' }), at - 1_000);
    expect(entry.cliState).toBe('busy');
    const before = structuredClone(entry);
    vi.mocked(lifecycle.withValidatedCodexHookGeneration).mockResolvedValueOnce(UNREAD);
    expect(await live(codexHook('Stop'), at)).toEqual({ status: 503, error: 'codex process proof unread' });
    expect(entry).toEqual(before);
    expect(logs.lines.filter((line) => line.msg === 'codex hook not applied: its process proof could not be read')).toHaveLength(1);

    await spool(codexHook('Stop'), at);
    await manager.drainHookSpool();
    expect(entry.lastEvent).toMatchObject({ name: 'stop', at });
    expect(manager.getHookHistory('c')).toContainEqual({ event: 'stop', at, replayed: true, stale: false });
    await waitFor(() => expect(entry.cliState).not.toBe('busy'));
    expect(await fs.readdir(spoolDir())).toEqual([]);
  });

  it('a Stop answered 503 and then a newer live prompt: the tab stays busy, and the replayed stop is history only', async () => {
    const { manager, entry, lifecycle, live, spool } = await codexTurn();
    const at = Date.now() - 3_000;
    vi.mocked(lifecycle.withValidatedCodexHookGeneration).mockResolvedValueOnce(UNREAD);
    await live(codexHook('Stop'), at);
    await live(codexHook('UserPromptSubmit', { prompt: 'next' }), at + 1_000);
    await spool(codexHook('Stop'), at);
    await manager.drainHookSpool();
    expect(entry.cliState).toBe('busy');
    expect(entry.lastEvent).toMatchObject({ name: 'prompt-submit', at: at + 1_000 });
    expect(manager.getHookHistory('c')).toContainEqual({ event: 'stop', at, replayed: true, stale: true });
  });

  it('a tool hook answered 503 and then a live Stop: the tab stays stopped', async () => {
    const { manager, entry, lifecycle, live, spool } = await codexTurn();
    const at = Date.now() - 3_000;
    await live(codexHook('UserPromptSubmit', { prompt: 'go' }), at - 1_000);
    vi.mocked(lifecycle.withValidatedCodexHookGeneration).mockResolvedValueOnce(UNREAD);
    await live(codexHook('PostToolUse', { tool_name: 'shell' }), at);
    await live(codexHook('Stop'), at + 1_000);
    const stopped = structuredClone({ cliState: entry.cliState, lastEvent: entry.lastEvent });
    expect(stopped.lastEvent).toMatchObject({ name: 'stop' });
    await spool(codexHook('PostToolUse', { tool_name: 'shell' }), at);
    await manager.drainHookSpool();
    expect({ cliState: entry.cliState, lastEvent: entry.lastEvent }).toEqual(stopped);
  });
});
