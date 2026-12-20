import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import type { WebSocket } from 'ws';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MIN_COLLAPSED_AGENT_ROWS,
  capturedLineCount,
  isCollapsedPaneCapture,
  normalizeAgentTerminalSize,
  resolveAttachSize,
  resolveLiveResize,
} from '@/lib/terminal-size';
import { encodeResize } from '@/lib/terminal-protocol';
import { InboxDispatcher, type IInboxDispatcherDeps } from '@/lib/inbox-dispatcher';
import { enqueueMessageInState } from '@/lib/inbox-messages';
import type { IInboxState } from '@/types/inbox';
import type { ITab } from '@/types/terminal';

const fx = vi.hoisted(() => ({
  spawn: vi.fn(),
  ptyResize: vi.fn(),
  tmuxCalls: [] as string[][],
  tmuxStdout: '' as string,
}));

vi.mock('node-pty', () => ({ spawn: (...args: unknown[]) => fx.spawn(...args) }));
vi.mock('@/lib/child-process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/child-process')>();
  const { promisify } = await import('util');
  const execFile = Object.assign(
    (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
      fx.tmuxCalls.push(args);
      cb(null, fx.tmuxStdout, '');
    },
    {
      [promisify.custom]: async (_cmd: string, args: string[]) => {
        fx.tmuxCalls.push(args);
        return { stdout: fx.tmuxStdout, stderr: '' };
      },
    },
  );
  return { ...actual, execFile };
});
vi.mock('@/lib/session-host', () => ({
  sessionHostOf: async () => null,
  knownRemoteHosts: async () => [],
  remoteHostsInUse: async () => [],
}));
vi.mock('@/lib/layout-store', () => ({ reconcileTabCwd: vi.fn(async () => {}) }));
vi.mock('@/lib/agent-prompt-delivery', () => ({ sessionUsesTypedDelivery: async () => false }));
vi.mock('@/lib/terminal-input', () => ({ withRecordedTerminalInput: async (_s: string, _d: string, work: () => Promise<void>) => work() }));

describe('terminal-size guards', () => {
  it('resolveAttachSize falls back to defaults for degenerate URL sizes and preserves valid widths', () => {
    expect(resolveAttachSize(205, 1, null)).toEqual({ cols: 205, rows: DEFAULT_TERMINAL_ROWS });
    expect(resolveAttachSize(10, 1, null)).toEqual({ cols: DEFAULT_TERMINAL_COLS, rows: DEFAULT_TERMINAL_ROWS });
    expect(resolveAttachSize(Number.NaN, Number.NaN, { cols: 120, rows: 30 })).toEqual({ cols: 120, rows: 30 });
    expect(resolveAttachSize(205, 1, { cols: 205, rows: 16 })).toEqual({ cols: 205, rows: 16 });
  });

  it('resolveLiveResize rejects collapsed sizes and admits usable ones', () => {
    expect(resolveLiveResize(205, 1)).toBeNull();
    expect(resolveLiveResize(205, 5)).toBeNull();
    expect(resolveLiveResize(19, 24)).toBeNull();
    expect(resolveLiveResize(0, 0)).toBeNull();
    expect(resolveLiveResize(20, 6)).toEqual({ cols: 20, rows: 6 });
    expect(resolveLiveResize(249, 16)).toEqual({ cols: 249, rows: 16 });
  });

  it('normalizeAgentTerminalSize never poisons lastVisible with a collapsed 1-row transition', () => {
    const first = normalizeAgentTerminalSize(205, 16, false, null);
    expect(first).toEqual({ size: { cols: 205, rows: 16 }, nextLastVisible: { cols: 205, rows: 16 } });

    // Collapse race: ResizeObserver fires 205x1 before collapsed state flips to true.
    const transient = normalizeAgentTerminalSize(205, 1, false, first.nextLastVisible);
    expect(transient).toEqual({
      size: { cols: 205, rows: MIN_COLLAPSED_AGENT_ROWS },
      nextLastVisible: { cols: 205, rows: 16 },
    });

    const collapsedTall = normalizeAgentTerminalSize(205, 1, true, { cols: 205, rows: 50 });
    expect(collapsedTall).toEqual({
      size: { cols: 205, rows: 50 },
      nextLastVisible: { cols: 205, rows: 50 },
    });
  });

  it('isCollapsedPaneCapture detects degenerate captures without firing on normal panes', () => {
    expect(capturedLineCount(' ❯ 1. Yes\n')).toBe(1);
    expect(isCollapsedPaneCapture(' ❯ 1. Yes\n')).toBe(true);
    expect(isCollapsedPaneCapture('a\nb\nc\nd\ne\n')).toBe(true);
    expect(isCollapsedPaneCapture('a\nb\nc\nd\ne\nf\n')).toBe(false);
    expect(isCollapsedPaneCapture(null)).toBe(false);
  });
});

describe('terminal-server resize clamping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fx.tmuxCalls = [];
    fx.tmuxStdout = '';
    fx.spawn.mockImplementation(() => ({
      pid: 9,
      write: vi.fn(),
      resize: fx.ptyResize,
      kill: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      onData: () => ({ dispose: vi.fn() }),
      onExit: () => ({ dispose: vi.fn() }),
    }));
  });

  it('clamps ?cols=205&rows=1 on attach to 205x24 and ignores live MSG_RESIZE(205, 1)', async () => {
    const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn() });
    const { handleConnection, getActiveSessionSize } = await import('@/lib/terminal-server');
    const session = 'pt-ws-t-pane-p-tab-clamp1';

    await handleConnection(
      ws as unknown as WebSocket,
      { url: '/api/terminal?cols=205&rows=1' } as IncomingMessage,
      session,
    );

    const opts = fx.spawn.mock.calls[0]?.[2] as { cols: number; rows: number };
    expect(opts.cols).toBe(205);
    expect(opts.rows).toBe(DEFAULT_TERMINAL_ROWS);
    expect(getActiveSessionSize(session)).toEqual({ cols: 205, rows: DEFAULT_TERMINAL_ROWS });

    ws.emit('message', Buffer.from(encodeResize(205, 1)));
    expect(fx.ptyResize).not.toHaveBeenCalled();
    expect(getActiveSessionSize(session)).toEqual({ cols: 205, rows: DEFAULT_TERMINAL_ROWS });

    ws.emit('message', Buffer.from(encodeResize(205, 16)));
    expect(fx.ptyResize).toHaveBeenCalledWith(205, 16);
    expect(getActiveSessionSize(session)).toEqual({ cols: 205, rows: 16 });

    ws.emit('close');
  });
});

describe('healCollapsedDetachedPane', () => {
  beforeEach(() => {
    fx.tmuxCalls = [];
    fx.tmuxStdout = '';
  });

  it('resizes a detached 205x1 pane to 205x24 and unsets window-size', async () => {
    fx.tmuxStdout = '0 205 1\n';
    const { healCollapsedDetachedPane } = await import('@/lib/tmux');
    expect(await healCollapsedDetachedPane('pt-ws-x-pane-p-tab-1')).toBe(true);
    expect(fx.tmuxCalls).toEqual([
      ['-L', 'purple', 'display-message', '-p', '-t', 'pt-ws-x-pane-p-tab-1', '#{session_attached} #{pane_width} #{pane_height}'],
      ['-L', 'purple', 'resize-window', '-t', 'pt-ws-x-pane-p-tab-1', '-x', '205', '-y', '24'],
      ['-L', 'purple', 'set-window-option', '-u', '-t', 'pt-ws-x-pane-p-tab-1', 'window-size'],
    ]);
  });

  it('leaves an attached or already-usable pane untouched', async () => {
    const { healCollapsedDetachedPane } = await import('@/lib/tmux');

    fx.tmuxStdout = '1 205 1\n';
    expect(await healCollapsedDetachedPane('pt-ws-x-pane-p-tab-2')).toBe(false);
    expect(fx.tmuxCalls).toHaveLength(1);

    fx.tmuxCalls = [];
    fx.tmuxStdout = '0 205 16\n';
    expect(await healCollapsedDetachedPane('pt-ws-x-pane-p-tab-3')).toBe(false);
    expect(fx.tmuxCalls).toHaveLength(1);
  });
});

describe('InboxDispatcher collapsed-pane self-heal', () => {
  const tab: ITab = {
    id: 'tab-lead',
    sessionName: 'pt-ws-x-pane-p-tab-lead',
    name: 'lead',
    order: 0,
    panelType: 'claude-code',
  };

  it('heals a 1-row detached pane without burning refusal attempts and delivers on the next tick', async () => {
    let now = 1_000_000;
    let state: IInboxState = { items: [] };
    const { state: seeded, item } = enqueueMessageInState(state, {
      id: 'i-msg001',
      fromWorkspaceId: 'ws-x',
      fromTabId: 'tab-sender',
      fromIdentity: 'launch',
      targetWorkspaceId: 'ws-x',
      targetTabId: 'tab-lead',
      targetSessionName: tab.sessionName,
      body: 'review ready',
      supersedeKey: null,
      ttlMs: 120 * 60_000,
    }, now);
    state = seeded;

    let healed = false;
    const delivered: string[] = [];
    const observations: unknown[] = [];
    const healCollapsedPane = vi.fn(async () => {
      healed = true;
      return true;
    });
    const deps: IInboxDispatcherDeps = {
      now: () => now,
      mutate: async (fn) => {
        const out = fn(state);
        state = out.state;
        return out.value;
      },
      findTab: async () => tab,
      tabGone: async () => false,
      hasSession: async () => true,
      status: () => ({
        workspaceId: 'ws-x',
        tabName: 'lead',
        panelType: 'claude-code',
        cliState: 'idle',
      }),
      waitingAtPrompt: () => false,
      halted: () => false,
      capture: async () => (healed ? `${'\n'.repeat(20)}──────────\n❯ \n──────────\n` : ' ❯ 1. Yes\n'),
      healCollapsedPane,
      withDispatchLock: async (_ws, _tab, work) => work(async () => ({ ok: true })),
      deliver: async (_s, line) => { delivered.push(line); },
      isPending: async () => false,
      observeComposer: (_seat, reading) => { observations.push(reading); },
    };

    const dispatcher = new InboxDispatcher(deps);
    await dispatcher.tick();

    expect(healCollapsedPane).toHaveBeenCalledTimes(1);
    const afterFirst = state.items.find((i) => i.id === item.id)!;
    expect(afterFirst.state).toBe('queued');
    expect(afterFirst.attempts).toBe(0);
    expect(afterFirst.lastRefusal).toBe('collapsed-pane-healed');
    expect(delivered).toEqual([]);
    expect(observations).toEqual([{ held: false }]);

    now += 2_000;
    await dispatcher.tick();

    const afterSecond = state.items.find((i) => i.id === item.id)!;
    expect(afterSecond.state).toBe('delivered');
    expect(delivered).toHaveLength(1);
    expect(healCollapsedPane).toHaveBeenCalledTimes(1);
  });

  it('does not heal a normal-height pane that holds real typed text', async () => {
    const now = 1_000_000;
    let state: IInboxState = { items: [] };
    const { state: seeded, item } = enqueueMessageInState(state, {
      id: 'i-msg001',
      fromWorkspaceId: 'ws-x',
      fromTabId: 'tab-sender',
      fromIdentity: 'launch',
      targetWorkspaceId: 'ws-x',
      targetTabId: 'tab-lead',
      targetSessionName: tab.sessionName,
      body: 'review ready',
      supersedeKey: null,
      ttlMs: 120 * 60_000,
    }, now);
    state = seeded;

    const healCollapsedPane = vi.fn(async () => true);
    const deps: IInboxDispatcherDeps = {
      now: () => now,
      mutate: async (fn) => {
        const out = fn(state);
        state = out.state;
        return out.value;
      },
      findTab: async () => tab,
      tabGone: async () => false,
      hasSession: async () => true,
      status: () => ({
        workspaceId: 'ws-x',
        tabName: 'lead',
        panelType: 'claude-code',
        cliState: 'idle',
      }),
      waitingAtPrompt: () => false,
      halted: () => false,
      capture: async () => `${'\n'.repeat(18)}──────────\n❯ user draft\n──────────\n`,
      healCollapsedPane,
      withDispatchLock: async (_ws, _tab, work) => work(async () => ({ ok: true })),
      deliver: async () => {},
      isPending: async () => false,
    };

    const dispatcher = new InboxDispatcher(deps);
    await dispatcher.tick();

    expect(healCollapsedPane).not.toHaveBeenCalled();
    const after = state.items.find((i) => i.id === item.id)!;
    expect(after.attempts).toBe(1);
    expect(after.lastRefusal).toBe('composer-not-empty');
  });
});
