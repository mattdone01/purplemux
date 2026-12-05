import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomatedPromptDispatcher, type IAutomatedPromptDispatcherDeps } from '@/lib/automated-prompt-dispatcher';
import { TYPED_COMPOSER_TEXT } from '@/lib/composer-hold-alarm';
import type { ITabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';
import { memoryLedgerTables, memoryTabEvents } from './tab-events-harness';

// Prompt stalls (Owner desk order, item 2, fault 1): the status manager gives each poll's tab states to the held-input
// watch, reads the pane of a tab that is not busy at most every 5 min, and routes the watch's lines as `held-input`.

const T0 = Date.UTC(2026, 11, 5, 1, 0);
const MIN = 60_000;
const RULE = '─'.repeat(40);
const DRAFT_PANE = `out\n${RULE}\n❯ my private draft\n${RULE}\n`;
const EMPTY_PANE = `out\n${RULE}\n❯ \n${RULE}\n`;

const workspaceStore = vi.hoisted(() => ({ getWorkspaceByIdCached: vi.fn(), getWorkspacesCached: vi.fn() }));
const panes = vi.hoisted(() => ({
  capture: vi.fn(async (_session: string, _opts?: unknown): Promise<string | null> => null),
  /** The target's screen before a held-input line is typed, by session. */
  target: vi.fn(async (_session: string, _cols?: number, _rows?: number, _opts?: unknown): Promise<string | null> => null),
}));
const sm = vi.hoisted(() => ({ selection: vi.fn((): unknown => null) }));
const push = vi.hoisted(() => vi.fn(async (_seat: unknown, _text: string) => {}));

vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceByIdCached: workspaceStore.getWorkspaceByIdCached,
  getWorkspaces: vi.fn(async () => ({ workspaces: [] })),
  getWorkspacesCached: workspaceStore.getWorkspacesCached,
}));
vi.mock('@/lib/liveness-manager', () => ({ getLivenessManager: () => ({ statusForTab: vi.fn(async () => ({ probes: [], backgroundJobs: [] })), removeTab: vi.fn(), tick: vi.fn(async () => {}) }) }));
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux')>()),
  getAllPanesInfo: vi.fn(async () => new Map()),
  capturePaneContent: panes.capture,
}));
vi.mock('@/lib/capture-at-width', () => ({ capturePaneAtWidth: panes.target }));
vi.mock('@/lib/scrum-master-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/scrum-master-access')>()),
  currentScrumMasterSelection: sm.selection,
}));
vi.mock('@/lib/held-input-watch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/held-input-watch')>()),
  defaultHeldInputPush: push,
}));
vi.mock('@/lib/inbox-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inbox-store')>()),
  readInboxState: vi.fn(async () => ({ items: [] })),
}));

const tab = (id: string): ITab => ({ id, name: id, order: 0, sessionName: `tmux-${id}`, panelType: 'claude-code' });

const entry = (id: string, extra: Partial<ITabStatusEntry> = {}): ITabStatusEntry => ({
  cliState: 'idle', workspaceId: 'ws-1', tabName: id, tmuxSession: `tmux-${id}`, panelType: 'claude-code', ...extra,
});

interface IInternals {
  heldInputPass: (now: number) => Promise<void>;
  takeRemoteCapture: (host: string, session: string) => string | null | undefined;
}

const setup = async () => {
  const ws = { id: 'ws-1', name: 'ws', directories: ['/tmp'], orchestration: { enabled: true, orchestratorTabId: 'lead' } };
  workspaceStore.getWorkspaceByIdCached.mockResolvedValue(ws);
  workspaceStore.getWorkspacesCached.mockResolvedValue({ workspaces: [ws] });
  const paste = vi.fn(async (_session: string, _message: string) => {});
  const dispatcher = new AutomatedPromptDispatcher({
    findTarget: vi.fn(async (_ws, id) => tab(id)),
    withPolicyLock: (async (_ws, _target, deliver) => deliver(async () => ({ ok: true }))) as IAutomatedPromptDispatcherDeps['withPolicyLock'],
    hasSession: vi.fn(async () => true),
    paste,
  });
  const { StatusManager } = await import('@/lib/status-manager');
  const tabEvents = memoryTabEvents();
  const manager = new StatusManager(dispatcher, vi.fn(async () => true), vi.fn(async () => {}), tabEvents, memoryLedgerTables()[1]);
  const internals = manager as unknown as IInternals;
  /** The held-input rows, any workspace: recipient and text. */
  const held = () => ['ws-1', 'ws-sm'].flatMap((w) => tabEvents().list(w, { since: 0, limit: 100 }))
    .filter((row) => row.kind === 'held-input').map((row) => ({ to: row.tabId, text: row.text, cls: row.class }));
  /** One pass at `at` (the watch reads Date.now()). */
  const pass = async (at: number) => {
    vi.setSystemTime(at);
    await internals.heldInputPass(at);
  };
  return { manager, internals, held, pass, paste };
};

describe('the held-input pass of the status manager', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    panes.capture.mockImplementation(async () => EMPTY_PANE);
    panes.target.mockImplementation(async () => EMPTY_PANE);
    sm.selection.mockReturnValue(null);
  });
  afterEach(() => vi.useRealTimers());

  it('reads only agent tabs that are not busy, at most once per 5 min: the pass cost is one pane read per such tab', async () => {
    const { manager, pass } = await setup();
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('a', entry('a'));
    manager.registerTab('b', entry('b', { cliState: 'busy' }));
    manager.registerTab('c', entry('c', { cliState: 'needs-input' }));
    manager.registerTab('d', entry('d', { cliState: 'ready-for-review' }));
    manager.registerTab('e', entry('e', { panelType: 'terminal' }));
    await pass(T0);
    expect(panes.capture.mock.calls.map(([session]) => session).sort()).toEqual(['tmux-a', 'tmux-d']);
    await pass(T0 + MIN);
    await pass(T0 + 4 * MIN);
    expect(panes.capture).toHaveBeenCalledTimes(2);
    await pass(T0 + 5 * MIN);
    expect(panes.capture).toHaveBeenCalledTimes(4);
  });

  it('a remote tab is read from the batched capture, one poll after it is asked for, and only then counts as read', async () => {
    const { manager, internals, pass } = await setup();
    manager.registerTab('r', entry('r', { host: 'host-a' }));
    const take = vi.spyOn(internals, 'takeRemoteCapture').mockReturnValueOnce(undefined).mockReturnValue(EMPTY_PANE);
    await pass(T0);
    await pass(T0 + MIN);
    await pass(T0 + 2 * MIN);
    expect(take).toHaveBeenCalledTimes(2);
    expect(panes.capture).not.toHaveBeenCalled();
  });

  it('typed text held 5 min: one held-input line to the lead, urgent, and the draft is never copied', async () => {
    const { manager, held, pass } = await setup();
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('a', entry('a', { tabName: 'delta-seat' }));
    panes.capture.mockImplementation(async () => DRAFT_PANE);
    for (let m = 0; m <= 6; m += 1) await pass(T0 + m * MIN);
    expect(held()).toEqual([{ to: 'lead', cls: 'urgent', text: expect.stringContaining('delta-seat (ws-1/a) has waited 5 min at text typed in its composer') }]);
    expect(held()[0].text).toContain(TYPED_COMPOSER_TEXT);
    expect(held()[0].text).not.toContain('my private draft');
  });

  it('needs-input for 5 min: the lead is told from the state alone; that tab\'s pane is never read', async () => {
    const { manager, held, pass } = await setup();
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('a', entry('a', { cliState: 'needs-input', lastAssistantMessage: 'I found two copies.\nWhich one should I keep?' }));
    for (let m = 0; m <= 5; m += 1) await pass(T0 + m * MIN);
    expect(held()).toHaveLength(1);
    expect(held()[0].text).toContain('at a question that waits for input: "Which one should I keep?"');
    expect(panes.capture).not.toHaveBeenCalledWith('tmux-a', expect.anything());
  });

  it('past T2 the selected Scrum Master is told, when its selection covers the workspace and its tab is live', async () => {
    const { manager, held, pass } = await setup();
    sm.selection.mockReturnValue({ actor: 'owner', updatedAt: 0, selection: { managerWorkspaceId: 'ws-sm', managerTabId: 'sm', workspaceIds: ['ws-1'] } });
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('sm', entry('sm', { workspaceId: 'ws-sm', cliState: 'busy' }));
    manager.registerTab('a', entry('a', { cliState: 'needs-input' }));
    for (let m = 0; m <= 25; m += 1) await pass(T0 + m * MIN);
    expect(held().map((h) => h.to)).toEqual(['lead', 'sm']);
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ['no Scrum Master selected', null],
    ['a selection that does not cover the workspace', { managerWorkspaceId: 'ws-sm', managerTabId: 'sm', workspaceIds: ['ws-9'] }],
    ['a selected Scrum Master whose tab is gone', { managerWorkspaceId: 'ws-sm', managerTabId: 'sm-gone', workspaceIds: ['ws-1'] }],
  ])('%s: the owner push, once', async (_label, selection) => {
    const { manager, held, pass } = await setup();
    sm.selection.mockReturnValue(selection ? { actor: 'owner', updatedAt: 0, selection } : null);
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('sm', entry('sm', { workspaceId: 'ws-sm' }));
    manager.registerTab('a', entry('a', { cliState: 'needs-input' }));
    for (let m = 0; m <= 40; m += 1) await pass(T0 + m * MIN);
    expect(held().map((h) => h.to)).toEqual(['lead']);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it('the orchestrator itself held: no lead, so its one line goes to the Scrum Master at T1', async () => {
    const { manager, held, pass } = await setup();
    sm.selection.mockReturnValue({ actor: 'owner', updatedAt: 0, selection: { managerWorkspaceId: 'ws-sm', managerTabId: 'sm', workspaceIds: ['ws-1'] } });
    manager.registerTab('sm', entry('sm', { workspaceId: 'ws-sm', cliState: 'busy' }));
    manager.registerTab('lead', entry('lead', { cliState: 'needs-input' }));
    for (let m = 0; m <= 60; m += 1) await pass(T0 + m * MIN);
    expect(held().map((h) => h.to)).toEqual(['sm']);
    expect(held()[0].text).toContain('It has no lead to tell.');
  });

  it('the inbox boot pass\'s held lines are named, and an inbox reading gets the tab name from the poll', async () => {
    const { manager, held, pass } = await setup();
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('a', entry('a', { tabName: 'delta-seat', cliState: 'busy' }));
    manager.noteUncertainDeliveries([{ id: 'i-msg-1', targetTabId: 'a' }, { id: 'i-x', targetTabId: 'other' }]);
    manager.observeHeldComposer({ workspaceId: 'ws-1', tabId: 'a', tabName: null }, { held: true, what: 'option-list', prompt: '1. Yes' });
    vi.setSystemTime(T0 + 5 * MIN);
    manager.observeHeldComposer({ workspaceId: 'ws-1', tabId: 'a', tabName: null }, { held: true, what: 'option-list', prompt: '1. Yes' });
    // The tab reads idle now, so the poll's state does not clear the composer reading.
    manager.registerTab('a', entry('a', { tabName: 'delta-seat' }));
    panes.capture.mockImplementation(async () => null);
    await pass(T0 + 5 * MIN);
    expect(held()).toHaveLength(1);
    expect(held()[0].text).toContain('delta-seat (ws-1/a) has waited 5 min at an option list: "1. Yes".');
    expect(held()[0].text).toContain('cannot tell if they were sent (i-msg-1).');
  });

  it('a closed tab is forgotten: nothing is sent for it', async () => {
    const { manager, held, pass } = await setup();
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('a', entry('a', { cliState: 'needs-input' }));
    await pass(T0);
    manager.removeTab('a');
    for (let m = 1; m <= 30; m += 1) await pass(T0 + m * MIN);
    expect(held()).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it('each poll starts the pass and never waits for it', async () => {
    const { manager, internals } = await setup();
    let release!: () => void;
    const started = vi.spyOn(internals, 'heldInputPass').mockImplementation(() => new Promise<void>((resolve) => { release = resolve; }));
    await manager.poll();
    expect(started).toHaveBeenCalledTimes(1);
    release();
  });

  // #232 review prep: a held-input line is typed only into a lead at an empty composer, or a busy Claude lead (which
  // queues typed text, ADR-0050 RS-1). Never into a lead at its own dialog: an Enter there could choose an option.
  const OPTIONS_PANE = 'output\n\n  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n';

  it.each([
    ['waits for input', { cliState: 'needs-input' as const }, EMPTY_PANE],
    ['shows a permission prompt', { cliState: 'busy' as const, permissionRequest: { toolName: 'Bash' } as never }, EMPTY_PANE],
    ['is idle at an option list', { cliState: 'idle' as const }, OPTIONS_PANE],
    ['holds typed text', { cliState: 'idle' as const }, DRAFT_PANE],
    ['is a busy Codex (typed text is not queued there)', { cliState: 'busy' as const, panelType: 'codex-cli' as const }, 'out\n\n› \n'],
  ])('a lead that %s is not typed into: nothing is logged, and it is tried again until it is ready', async (_label, lead, screen) => {
    const { manager, held, pass, paste } = await setup();
    manager.registerTab('lead', entry('lead', lead));
    manager.registerTab('a', entry('a', { cliState: 'needs-input' }));
    panes.target.mockImplementation(async () => screen);
    for (let m = 0; m <= 8; m += 1) await pass(T0 + m * MIN);
    expect(held()).toEqual([]);
    expect(paste).not.toHaveBeenCalled();
    // The lead is answered: idle at an empty composer. The next tick types the line.
    const codex = 'panelType' in lead && lead.panelType === 'codex-cli';
    manager.registerTab('lead', entry('lead', codex ? { panelType: 'codex-cli' } : {}));
    panes.target.mockImplementation(async () => (codex ? 'out\n\n› \n' : EMPTY_PANE));
    await pass(T0 + 9 * MIN);
    expect(held().map((h) => h.to)).toEqual(['lead']);
    expect(held()[0].text).toContain('has waited 9 min');
  });

  it('a busy Claude lead at an empty composer is typed into: Claude queues it for the next tool call', async () => {
    const { manager, held, pass, paste } = await setup();
    manager.registerTab('lead', entry('lead', { cliState: 'busy' }));
    manager.registerTab('a', entry('a', { cliState: 'needs-input' }));
    for (let m = 0; m <= 5; m += 1) await pass(T0 + m * MIN);
    expect(held().map((h) => h.to)).toEqual(['lead']);
    expect(paste).toHaveBeenCalledTimes(1);
    expect(panes.target).toHaveBeenCalledWith('tmux-lead', 120, 50, { escapes: true });
  });

  // #232 lead ruling on limit (b): a target's screen is read at most once per poll, shared by every seat that waits on
  // it, so ten seats waiting on one held Scrum Master cost one read a poll, not ten.
  it('ten seats waiting on one Scrum Master held at its own dialog: one read of its screen per poll, then one line each', async () => {
    const { manager, held, pass } = await setup();
    workspaceStore.getWorkspaceByIdCached.mockResolvedValue({ id: 'ws-1', name: 'ws', directories: ['/tmp'], orchestration: { enabled: false, orchestratorTabId: null } });
    sm.selection.mockReturnValue({ actor: 'owner', updatedAt: 0, selection: { managerWorkspaceId: 'ws-sm', managerTabId: 'sm', workspaceIds: ['ws-1'] } });
    manager.registerTab('sm', entry('sm', { workspaceId: 'ws-sm' }));
    for (let i = 0; i < 10; i += 1) manager.registerTab(`s${i}`, entry(`s${i}`, { cliState: 'needs-input' }));
    panes.target.mockImplementation(async (session) => (session === 'tmux-sm' ? OPTIONS_PANE : EMPTY_PANE));
    panes.capture.mockImplementation(async () => null);
    for (let m = 0; m <= 15; m += 1) await pass(T0 + m * MIN);
    expect(held()).toEqual([]);
    // From T1 (5 min) to 15 min: 11 polls, one read of the Scrum Master's screen each.
    expect(panes.target.mock.calls.filter(([session]) => session === 'tmux-sm')).toHaveLength(11);
    panes.target.mockImplementation(async () => EMPTY_PANE);
    await pass(T0 + 16 * MIN);
    expect(held().map((h) => h.to)).toEqual(Array.from({ length: 10 }, () => 'sm'));
    expect(panes.target.mock.calls.filter(([session]) => session === 'tmux-sm')).toHaveLength(12);
  });
});
