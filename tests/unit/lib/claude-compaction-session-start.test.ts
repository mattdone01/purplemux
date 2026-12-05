import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { translateClaudeHookEvent } from '@/lib/providers/claude/hook-handler';
import { AutomatedPromptDispatcher, type IAutomatedPromptDispatcherDeps } from '@/lib/automated-prompt-dispatcher';
import type { ITabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';
import { memoryLedgerTables } from './tab-events-harness';

const workspaceStore = vi.hoisted(() => ({ getWorkspaceByIdCached: vi.fn(), getWorkspacesCached: vi.fn() }));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceByIdCached: workspaceStore.getWorkspaceByIdCached,
  getWorkspaces: vi.fn(async () => ({ workspaces: [] })),
  getWorkspacesCached: workspaceStore.getWorkspacesCached,
}));
vi.mock('@/lib/liveness-manager', () => ({ getLivenessManager: () => ({ statusForTab: vi.fn(async () => ({ probes: [], backgroundJobs: [] })), removeTab: vi.fn() }) }));
vi.mock('@/lib/notification-dispatcher', () => ({
  createStatusSocketChannel: vi.fn(() => ({})),
  createWebPushChannel: vi.fn(() => ({})),
  getNotificationDispatcher: () => ({ dispatch: vi.fn(async () => {}), register: vi.fn() }),
}));

describe('SessionStart source (L30)', () => {
  it('carries a known source and drops anything else', () => {
    expect(translateClaudeHookEvent('session-start', undefined, 'compact')).toEqual({ kind: 'session-start', source: 'compact' });
    expect(translateClaudeHookEvent('session-start', undefined, 'startup')).toEqual({ kind: 'session-start', source: 'startup' });
    expect(translateClaudeHookEvent('session-start', undefined, 'compact; rm -rf')).toEqual({ kind: 'session-start' });
    expect(translateClaudeHookEvent('session-start')).toEqual({ kind: 'session-start' });
    expect(translateClaudeHookEvent('stop', undefined, 'compact')).toEqual({ kind: 'stop' });
  });

  describe('the status hook script', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-hook-script-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const run = async (event: string, stdin: string): Promise<unknown> => {
      const { HOOK_SCRIPT_CONTENT } = await import('@/lib/hook-settings');
      const home = path.join(dir, 'home');
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(path.join(home, '.purplemux'), { recursive: true });
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(home, '.purplemux', 'port'), '8022');
      fs.writeFileSync(path.join(home, '.purplemux', 'cli-token'), 'tok');
      const script = path.join(dir, 'status-hook.sh');
      fs.writeFileSync(script, HOOK_SCRIPT_CONTENT);
      const captured = path.join(dir, 'payload');
      // The hook POSTs its payload on stdin (ADR-0020).
      fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\ncase "$*" in *api/status/hook*) cat > '${captured}' ;; esac\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\necho pt-ws-1-pane-a-tab-w\n', { mode: 0o755 });
      // A run inside a Claude session inherits its messaging socket, which the script forwards (ADR-0050): not here.
      const { CLAUDE_CODE_MESSAGING_SOCKET: _socket, ...env } = process.env;
      const r = spawnSync('sh', [script, event], { input: stdin, env: { ...env, HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf-8' });
      expect(r.status).toBe(0);
      return JSON.parse(fs.readFileSync(captured, 'utf-8'));
    };

    it('forwards SessionStart\'s source', async () => {
      expect(await run('session-start', JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'compact' })))
        .toEqual({ event: 'session-start', session: 'pt-ws-1-pane-a-tab-w', source: 'compact' });
    });

    it('forwards no source a plain word would not match; a stop posts its own JSON, which is no session-start (F6)', async () => {
      expect(await run('session-start', '{"source":"comp\\"act"}')).toEqual({ event: 'session-start', session: 'pt-ws-1-pane-a-tab-w' });
      // The stop route reads only hook_event_name, session_id and last_assistant_message; a `source` field means nothing there.
      expect(await run('stop', JSON.stringify({ source: 'compact' }))).toEqual({ source: 'compact' });
    });
  });
});

describe('a compaction is not a turn end (L30)', () => {
  const tab = (id: string): ITab => ({ id, name: id, order: 0, sessionName: `tmux-${id}`, panelType: 'claude-code' });

  const setup = async (over: Partial<ITabStatusEntry> = {}) => {
    const ws = { id: 'ws-1', name: 'ws', directories: ['/tmp'], orchestration: { enabled: true, orchestratorTabId: 'tab-o' } };
    workspaceStore.getWorkspaceByIdCached.mockResolvedValue(ws);
    workspaceStore.getWorkspacesCached.mockResolvedValue({ workspaces: [ws] });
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
    manager.registerTab('tab-o', { cliState: 'idle', workspaceId: 'ws-1', tabName: 'o', tmuxSession: 'tmux-tab-o', panelType: 'claude-code' });
    const entry: ITabStatusEntry = {
      cliState: 'busy', workspaceId: 'ws-1', tabName: 'w', tmuxSession: 'tmux-tab-w', panelType: 'claude-code', agentProviderId: 'claude',
      lastEvent: { name: 'prompt-submit', at: Date.now(), seq: 1 }, eventSeq: 1,
      ...over,
    };
    manager.registerTab('tab-w', entry);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
    return { manager, entry, paste, settle };
  };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('keeps a busy tab busy and nudges no one on SessionStart source=compact (the W4 08:29Z case)', async () => {
    const { manager, entry, paste, settle } = await setup();
    manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'pre-compact' });
    expect(entry.compactingSince).toEqual(expect.any(Number));
    manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source: 'compact' });
    await settle();
    expect(entry.cliState).toBe('busy');
    expect(entry.turnEnd).toMatchObject({ kind: 'compacting' });
    expect(entry.compactingSince).toBeNull();
    expect(entry.lastEvent).toMatchObject({ name: 'prompt-submit', seq: 1 });
    expect(paste).not.toHaveBeenCalled();
  });

  // later_idle_compaction_wait (PMUX-STUCK-BUSY, 5 Dec): a seat ends its turn to wait on its own armed watch; about
  // 55 min later Claude compacts the idle context. The compaction must not end the wait: the tab stays deliverable,
  // and the reconcile never logs a false "busy reconciled" for it.
  describe('an idle compaction of a tab that waits on its own stop', () => {
    const HOUR = 3_600_000;
    const stoppedAt = () => Date.now() - 55 * 60_000;
    const waiting = (at: number, host?: string): Partial<ITabStatusEntry> => ({
      lastEvent: { name: 'stop', at, seq: 2 }, eventSeq: 2, turnEnd: { kind: 'waiting', at, seq: 2 }, ...(host ? { host } : {}),
    });
    type TReconcile = { reconcileIdlePrompt: (tabId: string, entry: ITabStatusEntry, now: number) => Promise<{ outcome: string }> };

    it.each([['a local tab', undefined], ['a remote tab', 'ai-lan']])('%s keeps its WAITING record, stays deliverable, and is never reconciled', async (_name, host) => {
      const at = stoppedAt();
      const { manager, entry, paste, settle } = await setup(waiting(at, host));
      expect(manager.isWaitingAtPrompt('tab-w')).toBe(true);
      manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'pre-compact' });
      manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source: 'compact' });
      await settle();
      expect(entry.cliState).toBe('busy');
      expect(entry.turnEnd).toEqual({ kind: 'waiting', at, seq: 2 });
      expect(entry.lastEvent).toMatchObject({ name: 'stop', seq: 2 });
      expect(entry.compactingSince).toBeNull();
      expect(manager.isWaitingAtPrompt('tab-w')).toBe(true);
      expect(manager.isAtPrompt('tab-w')).toBe(true);
      // the reconcile skips it at any age: no synthetic stop, no "busy reconciled"
      const reconcile = await (manager as unknown as TReconcile).reconcileIdlePrompt('tab-w', entry, Date.now() + HOUR);
      expect(reconcile).toEqual({ outcome: 'skipped' });
      expect(entry.lastEvent).toMatchObject({ name: 'stop', seq: 2 });
      expect(paste).not.toHaveBeenCalled();
    });

    it('the inbox\'s state gate takes it after the compaction, as before it', async () => {
      const { manager, entry } = await setup(waiting(stoppedAt()));
      const { checkComposerReady } = await import('@/lib/composer-readiness');
      const gate = () => checkComposerReady({
        panelType: 'claude-code', status: entry, capture: async () => null, waitingAtPrompt: manager.isWaitingAtPrompt('tab-w'),
      });
      const before = await gate();
      manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source: 'compact' });
      const after = await gate();
      expect(after).toEqual(before);
      expect(after).not.toEqual({ ok: false, reason: 'composer-not-ready:busy' });
    });

    // Each part of the wait: the record is WAITING, the newest state event is a stop, and the record is that stop's.
    it.each([
      ['a record at the stop that is not WAITING', { name: 'stop', seq: 2 }, { kind: 'compacting', seq: 2 }],
      ['a WAITING record of an event that is no stop', { name: 'prompt-submit', seq: 2 }, { kind: 'waiting', seq: 2 }],
      ['a WAITING record of an older stop (the newest stop is not classified yet)', { name: 'stop', seq: 3 }, { kind: 'waiting', seq: 2 }],
    ] as Array<[string, { name: 'stop' | 'prompt-submit'; seq: number }, { kind: 'waiting' | 'compacting'; seq: number }]>)(
      '%s is no wait: the compaction records compacting, as in a turn',
      async (_name, last, record) => {
        const at = stoppedAt();
        const { manager, entry } = await setup({ lastEvent: { ...last, at }, eventSeq: last.seq, turnEnd: { ...record, at } });
        expect(manager.isWaitingAtPrompt('tab-w')).toBe(false);
        manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source: 'compact' });
        expect(entry.turnEnd).toMatchObject({ kind: 'compacting', seq: last.seq });
        expect(manager.isWaitingAtPrompt('tab-w')).toBe(false);
      },
    );

    it('a truly busy tab is unchanged: a compaction in its turn records compacting and it is not at its prompt', async () => {
      const { manager, entry } = await setup();
      manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source: 'compact' });
      expect(entry.turnEnd).toMatchObject({ kind: 'compacting', seq: 1 });
      expect(manager.isWaitingAtPrompt('tab-w')).toBe(false);
      expect(manager.isAtPrompt('tab-w')).toBe(false);
    });
  });

  it.each([
    ['during a compaction (compactingSince set)', ['pre-compact'] as const],
    ['after a compaction', ['pre-compact', 'post-compact'] as const],
  ])('has no fallback without a source: a sourceless session start %s is today\'s session start (Grok sends none)', async (_label, before) => {
    const { manager, entry, paste } = await setup();
    for (const kind of before) manager.handleProviderEvent('claude', 'tmux-tab-w', { kind });
    if (before.length === 1) expect(entry.compactingSince).toEqual(expect.any(Number));
    manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start' });
    await vi.waitFor(() => expect(paste).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(entry.cliState).toBe('idle');
    expect(paste.mock.calls[0][1]).toContain('finished its turn');
  });

  it.each(['startup', 'resume', 'clear'] as const)('keeps today\'s behaviour for source=%s: idle and a turn-ended nudge', async (source) => {
    const { manager, entry, paste } = await setup();
    manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'pre-compact' });
    manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source });
    await vi.waitFor(() => expect(paste).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(entry.cliState).toBe('idle');
    expect(paste.mock.calls[0][1]).toContain('finished its turn');
  });

  it('treats a plain session start with no compaction around it as today (idle, turn-ended)', async () => {
    const { manager, entry, paste } = await setup();
    manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start' });
    await vi.waitFor(() => expect(paste).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(entry.cliState).toBe('idle');
  });

  describe('mc-receipts §4: the receipt watchdog hears of a compaction and a restart', () => {
    const listen = async () => {
      const { onMissionReceiverEvent } = await import('@/lib/mission-receiver-events');
      const seen: Array<{ kind: string; workspaceId: string; tabId?: string }> = [];
      const off = onMissionReceiverEvent((event) => seen.push(event));
      return { seen, off };
    };

    it('reports compact at post-compact and at a compaction session start, never a restart', async () => {
      const { manager } = await setup();
      const { seen, off } = await listen();
      try {
        manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'pre-compact' });
        expect(seen).toEqual([]);
        manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'post-compact' });
        manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source: 'compact' });
      } finally {
        off();
      }
      expect(seen.map((event) => [event.kind, event.workspaceId, event.tabId])).toEqual([['compact', 'ws-1', 'tab-w'], ['compact', 'ws-1', 'tab-w']]);
    });

    it('reports restart at a plain session start in the same tab', async () => {
      const { manager } = await setup();
      const { seen, off } = await listen();
      try {
        manager.handleProviderEvent('claude', 'tmux-tab-w', { kind: 'session-start', source: 'startup' });
      } finally {
        off();
      }
      expect(seen.map((event) => [event.kind, event.tabId])).toEqual([['restart', 'tab-w']]);
    });
  });
});
