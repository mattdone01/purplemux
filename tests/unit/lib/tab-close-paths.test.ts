import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ILayoutData, ITab } from '@/types/terminal';

// ADR-0016 / story 16 review r1 finding 2: every close path hands the tab id
// to killSession, so the tab's processes are reaped whichever way it closes.

const mockHome = vi.hoisted(() => ({ value: '' }));
const REAP = { reaper: 'linux', envMarker: 'present', killed: [{ pid: 4242, comm: 'sleep', args: 'sleep 600' }], survivors: [] };
const tmux = vi.hoisted(() => ({
  killSession: vi.fn(),
  assertRemoteHostsAnswer: vi.fn(async (_names: readonly string[]) => {}),
  assertLocalSessionsKnown: vi.fn(async (_names: readonly string[]) => {}),
  listSessions: vi.fn(async (): Promise<string[]> => []),
  createSession: vi.fn(async () => {}),
  hasSessionOrUnreachable: vi.fn(async (_name: string) => true),
  observeSessionStrict: vi.fn(async (_name: string) => ({ state: 'absent' as const })),
}));

/**
 * The host's boot, fixed two days ago: the tab times below are an hour old, and a CI runner that booted minutes ago
 * would read them as before this boot (#223 r3 (1)).
 */
const HOST_BOOT_MS = vi.hoisted(() => Date.now() - 2 * 24 * 3_600_000);
vi.mock('@/lib/lock', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/lock')>()),
  hostBootMs: () => HOST_BOOT_MS,
}));
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', () => ({
  createSession: tmux.createSession,
  hasSession: vi.fn(async () => true),
  hasSessionOrUnreachable: tmux.hasSessionOrUnreachable,
  observeSessionStrict: tmux.observeSessionStrict,
  killSession: tmux.killSession,
  assertRemoteHostsAnswer: tmux.assertRemoteHostsAnswer,
  assertLocalSessionsKnown: tmux.assertLocalSessionsKnown,
  listSessions: tmux.listSessions,
  resolveExistingDir: vi.fn(async (cwd?: string) => cwd),
  sendKeys: vi.fn(async () => {}),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/providers/claude', () => ({ claudeProvider: {} }));

const WS = 'ws-close';

const layout = (): ILayoutData => ({
  root: {
    type: 'split',
    orientation: 'horizontal',
    ratio: 50,
    children: [
      {
        type: 'pane',
        id: 'pane-a',
        activeTabId: 'tab-a1',
        tabs: [
          { id: 'tab-a1', sessionName: 's-a1', name: 'a1', order: 0 },
          { id: 'tab-a2', sessionName: 's-a2', name: 'a2', order: 1, panelType: 'claude-code' },
          { id: 'tab-web', sessionName: 's-web', name: 'web', order: 2, panelType: 'web-browser' },
        ],
      },
      { type: 'pane', id: 'pane-b', activeTabId: 'tab-b1', tabs: [{ id: 'tab-b1', sessionName: 's-b1', name: 'b1', order: 0 }] },
    ],
  },
  activePaneId: 'pane-a',
  updatedAt: '2026-09-26T00:00:00.000Z',
});

describe('every close path reaps by tab id (ADR-0016)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    tmux.killSession.mockResolvedValue(REAP);
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-close-paths-'));
    const store = await import('@/lib/layout-store');
    await store.writeLayoutFile(layout(), store.resolveLayoutFile(WS));
  });

  afterEach(async () => {
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  // #223 r2 (1): a pending close of a tab whose session is gone, with three old daemons (systemd --user, (sd-pam),
  // ssh-agent) that the marker scan cannot read. The real killSession and reaper run on a fake agent side: tmux answers
  // that the session is gone, and a scan counts the daemons unless its start bound is past their start.
  describe('a pending close of a tab whose session is gone, with the old daemons unread (#223 r2)', () => {
    const DAEMONS_START = BigInt(100);
    const HOUR = 3_600_000;
    const scans: Array<string | undefined> = [];
    const PENDING: ITab['orchestrationActivity'] = { sessionName: 's-a2', runtimeGeneration: 'g1', turn: { generation: 't1', runtimeGeneration: 'g1', at: 1 } };

    const pendingLayout = (over: Partial<ITab>): ILayoutData => {
      const data = layout();
      const pane = (data.root as { children: Array<{ tabs?: ITab[] }> }).children[0];
      pane.tabs = pane.tabs!.map((tab) => (tab.id === 'tab-a2' ? { ...tab, orchestrationActivity: PENDING, ...over } : tab));
      return data;
    };

    const goneSessionSide = async () => {
      const agentSide = await import('@/lib/agent-side');
      const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
      const gone = Object.assign(new Error('has-session failed'), { code: 1, stderr: "can't find session: s-a2\n", killed: false, signal: null });
      agentSide.setAgentSide({
        ...LOCAL_AGENT_SIDE,
        exec: async (request) => {
          if (request.args.includes('has-session')) throw gone;
          if (request.args.includes('display-message')) return { stdout: '4321\n', stderr: '' };
          return { stdout: '', stderr: '' };
        },
        signal: async () => {},
        procFind: async (request) => {
          if (request.env) scans.push(request.startedAfter);
          const bounded = request.startedAfter !== undefined && BigInt(request.startedAfter) > DAEMONS_START;
          return { matches: [], unread: request.env && !bounded ? 3 : 0 };
        },
      });
      const actual = await vi.importActual<typeof import('@/lib/tmux')>('@/lib/tmux');
      tmux.killSession.mockImplementation((name: string, opts: Parameters<typeof actual.killSession>[1]) => actual.killSession(name, opts));
    };

    beforeEach(async () => {
      scans.length = 0;
      (await import('@/lib/session-host')).forgetSessionHost('s-a2');
      tmux.killSession.mockReset();
      (globalThis as Record<string, unknown>).__ptSessionStarts = undefined;
      (globalThis as Record<string, unknown>).__ptSessionStartsWrite = undefined;
    });

    afterEach(async () => {
      (await import('@/lib/agent-side')).setAgentSide(null);
    });

    it.each([
      ['the session\'s record', {}, true],
      ['the tab\'s createdAt', { createdAt: Date.now() - HOUR }, false],
      ['the tab\'s lastRestartAt', { lastRestartAt: Date.now() - HOUR }, false],
    ] as Array<[string, Partial<ITab>, boolean]>)('%s bounds the scans: the close is confirmed and the tab goes', async (_name, over, recorded) => {
      await goneSessionSide();
      if (recorded) await (await import('@/lib/tab-start-bound')).recordSessionStarts(new Map([['s-a2', '5000']]));
      const store = await import('@/lib/layout-store');
      await store.writeLayoutFile(pendingLayout(over), store.resolveLayoutFile(WS));
      const result = await store.closeTab(WS, 'pane-a', 'tab-a2');
      expect(result).toMatchObject({ ok: true, reap: { reaper: 'linux', killed: [], survivors: [] } });
      expect(result).not.toHaveProperty('reap.unread');
      expect(scans).toHaveLength(2);
      for (const startedAfter of scans) expect(BigInt(startedAfter!) > DAEMONS_START).toBe(true);
      const tabs = store.collectAllTabs((await store.readLayoutFile(store.resolveLayoutFile(WS)))!.root);
      expect(tabs.map((tab) => tab.id)).not.toContain('tab-a2');
    });

    it('a legacy tab with no record, no createdAt and no lastRestartAt: no bound, the daemons count, and the pending tab is kept (fails safe)', async () => {
      await goneSessionSide();
      const store = await import('@/lib/layout-store');
      await store.writeLayoutFile(pendingLayout({}), store.resolveLayoutFile(WS));
      await expect(store.closeTab(WS, 'pane-a', 'tab-a2')).rejects.toThrow('Pending work retained');
      expect(scans).toEqual([undefined, undefined]);
      const tabs = store.collectAllTabs((await store.readLayoutFile(store.resolveLayoutFile(WS)))!.root);
      expect(tabs.map((tab) => tab.id)).toContain('tab-a2');
    });

    it('closeTab passes the tab\'s start time to the kill: createdAt before lastRestartAt', async () => {
      tmux.killSession.mockResolvedValue(REAP);
      const store = await import('@/lib/layout-store');
      await store.writeLayoutFile(pendingLayout({ createdAt: 1_000, lastRestartAt: 2_000, orchestrationActivity: undefined }), store.resolveLayoutFile(WS));
      await store.closeTab(WS, 'pane-a', 'tab-a2');
      expect(tmux.killSession).toHaveBeenCalledWith('s-a2', { tabId: 'tab-a2', keepProcesses: undefined, tabSinceMs: 1_000 });
    });
  });

  // #223 r2: every close passes the tab's start time (createdAt, else lastRestartAt), and every new tab records
  // createdAt before its session is made, so the time is never after the tab's first process.
  describe('the tab\'s start time (#223 r2)', () => {
    const timedLayout = (): ILayoutData => {
      const data = layout();
      const panes = (data.root as { children: Array<{ tabs?: ITab[] }> }).children;
      panes[0].tabs = panes[0].tabs!.map((tab) => (tab.id === 'tab-a1' ? { ...tab, createdAt: 11 } : tab.id === 'tab-a2' ? { ...tab, lastRestartAt: 22 } : tab));
      panes[1].tabs = panes[1].tabs!.map((tab) => ({ ...tab, createdAt: 33 }));
      return data;
    };

    it('closePaneInLayout passes each tab its start time; a tab with neither time passes none', async () => {
      const store = await import('@/lib/layout-store');
      await store.writeLayoutFile(timedLayout(), store.resolveLayoutFile(WS));
      await store.closePaneInLayout(WS, 'pane-a');
      expect(tmux.killSession.mock.calls).toEqual(expect.arrayContaining([
        ['s-a1', { tabId: 'tab-a1', tabSinceMs: 11 }],
        ['s-a2', { tabId: 'tab-a2', tabSinceMs: 22 }],
      ]));
    });

    it('deleteWorkspace passes each tab its start time', async () => {
      const workspaces = await import('@/lib/workspace-store');
      const dir = path.join(mockHome.value, 'proj-timed');
      await fs.mkdir(dir);
      const ws = await workspaces.createWorkspace(dir);
      const store = await import('@/lib/layout-store');
      await store.writeLayoutFile(timedLayout(), store.resolveLayoutFile(ws.id));
      tmux.killSession.mockClear();
      expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
      expect(tmux.killSession.mock.calls).toEqual(expect.arrayContaining([
        ['s-a1', { tabId: 'tab-a1', tabSinceMs: 11 }],
        ['s-a2', { tabId: 'tab-a2', tabSinceMs: 22 }],
        ['s-b1', { tabId: 'tab-b1', tabSinceMs: 33 }],
      ]));
    });

    /** The time each createSession call was made. */
    const createTimes = (): number[] => {
      const times: number[] = [];
      tmux.createSession.mockImplementation(async () => { times.push(Date.now()); });
      return times;
    };

    it('addTabToPane, createPane and a new workspace\'s default tab record createdAt before their session is made', async () => {
      const workspaces = await import('@/lib/workspace-store');
      const dir = path.join(mockHome.value, 'proj-new');
      await fs.mkdir(dir);
      const times = createTimes();
      const before = Date.now();
      // the workspace's create makes its default layout, with a default tab and its session
      const ws = await workspaces.createWorkspace(dir);
      const store = await import('@/lib/layout-store');
      const layoutNew = await store.getLayout(ws.id, dir);
      const [defaultTab] = store.collectAllTabs(layoutNew.root);
      const added = await store.addTabToPane(ws.id, store.collectPanes(layoutNew.root)[0].id, 'x', dir);
      const { tab: paneTab } = await store.createPane(ws.id, dir);
      expect(times).toHaveLength(3);
      const made = [defaultTab, added!, paneTab];
      made.forEach((tab, i) => {
        expect(tab.createdAt, tab.id).toBeGreaterThanOrEqual(before);
        expect(tab.createdAt, tab.id).toBeLessThanOrEqual(times[i]);
      });
    });
  });

  it('closeTab (CLI `tab close`) passes the tab id and returns the reap', async () => {
    const store = await import('@/lib/layout-store');
    expect(await store.closeTab(WS, 'pane-a', 'tab-a2')).toEqual({ ok: true, reap: REAP });
    expect(tmux.killSession).toHaveBeenCalledWith('s-a2', { tabId: 'tab-a2', keepProcesses: undefined });
  });

  it('closeTab --keep-processes passes keepProcesses', async () => {
    const store = await import('@/lib/layout-store');
    await store.closeTab(WS, 'pane-a', 'tab-a2', { keepProcesses: true });
    expect(tmux.killSession).toHaveBeenCalledWith('s-a2', { tabId: 'tab-a2', keepProcesses: true });
  });

  it('removeTabFromPane (the UI close, including the auto-close after the shell exits) passes the tab id', async () => {
    const store = await import('@/lib/layout-store');
    expect(await store.removeTabFromPane(WS, 'pane-a', 'tab-a1')).toBe(true);
    expect(tmux.killSession).toHaveBeenCalledWith('s-a1', { tabId: 'tab-a1', keepProcesses: undefined });
  });

  it('a browser tab has no session and no processes to reap', async () => {
    const store = await import('@/lib/layout-store');
    expect(await store.closeTab(WS, 'pane-a', 'tab-web')).toEqual({ ok: true, reap: null });
    expect(tmux.killSession).not.toHaveBeenCalled();
  });

  it('closePaneInLayout passes each non-browser tab its own id', async () => {
    const store = await import('@/lib/layout-store');
    await store.closePaneInLayout(WS, 'pane-a');
    expect(tmux.killSession.mock.calls).toEqual(expect.arrayContaining([
      ['s-a1', { tabId: 'tab-a1' }],
      ['s-a2', { tabId: 'tab-a2' }],
    ]));
    expect(tmux.killSession).toHaveBeenCalledTimes(2);
  });

  it('deleteWorkspace passes every tab its own id', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir);
    const store = await import('@/lib/layout-store');
    await store.writeLayoutFile(layout(), store.resolveLayoutFile(ws.id));
    tmux.killSession.mockClear();
    expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
    expect(tmux.killSession.mock.calls).toEqual(expect.arrayContaining([
      ['s-a1', { tabId: 'tab-a1' }],
      ['s-a2', { tabId: 'tab-a2' }],
      ['s-b1', { tabId: 'tab-b1' }],
    ]));
  });

  it('deleteWorkspace also closes, through the reaper, a session its name marks that no layout tab holds (G3)', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-orphan');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir);
    const other = await workspaces.createWorkspace(dir);
    const store = await import('@/lib/layout-store');
    // A layout tab whose session the name marks: the sweep must skip it, the layout pass closes it once.
    const listed = `pt-${ws.id}-pane-p1-tab-listed`;
    const named = layout();
    (named.root as unknown as { children: Array<{ tabs: Array<Record<string, unknown>> }> }).children[0].tabs[0].sessionName = listed;
    await store.writeLayoutFile(named, store.resolveLayoutFile(ws.id));
    tmux.listSessions.mockResolvedValueOnce([
      listed,
      `pt-${ws.id}-pane-x1-tab-emuZG_`,
      `pt-${other.id}-pane-x2-tab-keepme`,
    ]);
    tmux.killSession.mockClear();
    expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
    const calls = tmux.killSession.mock.calls;
    expect(calls).toContainEqual([`pt-${ws.id}-pane-x1-tab-emuZG_`, { tabId: 'tab-emuZG_' }]);
    // A live workspace's session is never closed; the listed tab's session is closed once, by the layout pass.
    expect(calls.map((c) => c[0])).not.toContain(`pt-${other.id}-pane-x2-tab-keepme`);
    expect(calls.filter((c) => c[0] === listed)).toEqual([[listed, { tabId: 'tab-a1' }]]);
  });

  it('a deleted workspace\'s layout is never made again: getLayout refuses it and no session is created (r1 #1)', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-refetch');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir);
    expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
    const tmuxMock = await import('@/lib/tmux');
    vi.mocked(tmuxMock.createSession).mockClear();
    const store = await import('@/lib/layout-store');
    await expect(store.getLayout(ws.id, dir)).rejects.toMatchObject({ name: 'WorkspaceNotListedError', code: 'workspace-not-found', workspaceId: ws.id });
    expect(tmuxMock.createSession).not.toHaveBeenCalled();
    expect(await store.readLayoutFile(store.resolveLayoutFile(ws.id))).toBeNull();
    // A listed workspace still gets its layout made on first read.
    const live = await workspaces.createWorkspace(dir);
    await fs.rm(path.dirname(store.resolveLayoutFile(live.id)), { recursive: true, force: true });
    vi.mocked(tmuxMock.createSession).mockClear();
    expect((await store.getLayout(live.id, dir)).root).toBeTruthy();
    expect(tmuxMock.createSession).toHaveBeenCalledTimes(1);
  });

  it('deleteWorkspace records the delete (id, name, time) before the store forgets it (r1 #2)', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-record');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir, 'Beta-Data');
    expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
    const { readWorkspaceDeletionsStrict } = await import('@/lib/workspace-deletions');
    expect(await readWorkspaceDeletionsStrict()).toEqual([{ id: ws.id, name: 'Beta-Data', deletedAt: expect.any(Number), recordedBy: 'delete' }]);
  });

  it('only the dialog\'s delete (closeMissionWork: true) closes the workspace\'s Mission Control items (§8.2; R2b r1 #2)', async () => {
    const g = globalThis as Record<string, unknown>;
    delete g.__ptMissionControlStore;
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-mc');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir, 'Invented-MC');
    const { getMissionControlStore } = await import('@/lib/mission-control-store');
    const mc = getMissionControlStore();
    try {
      const identity = { tabId: 'tab-orch', providerId: 'claude' as const, sessionId: 's-1', runtimeGeneration: 'l-1' };
      const env = (eventId: string, expectedRevision: number, bindingGeneration = 1) =>
        ({ eventId, schemaVersion: 1 as const, workspaceId: ws.id, runId: 'run-mc', expectedRevision, producerAt: Date.now(), bindingGeneration });
      mc.applyEvents([{ ...env('ev-start', 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: 'tab-orch' } }], new Map([['ev-start', identity]]));
      mc.applyEvents([{
        ...env('ev-open', 0), type: 'attention.opened',
        payload: {
          itemId: 'item-mc', kind: 'question', title: 'Invented question', context: 'Invented.', storyIds: [],
          options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
          humanReview: { humanNeed: 'decision', humanReason: 'Only the owner chooses.', handling: 'Checked.', reviewerTabId: 'tab-orch' },
        },
      }], new Map([['ev-open', { resolvedIdentity: identity, configuredOrchestratorTabId: 'tab-orch' }]]));
      mc.submitAnswer('item-mc', { submissionId: 'sub-mc', expectedRevision: 1, optionIds: ['yes'], text: '', actionCompleted: false }, 'user');
      expect(await workspaces.deleteWorkspace('ws-not-there', { closeMissionWork: true })).toBe(false);
      expect(mc.attentionItem('item-mc')?.state).toBe('answered');
      expect(await workspaces.deleteWorkspace(ws.id, { closeMissionWork: true })).toBe(true);
      expect(mc.attentionItem('item-mc')).toMatchObject({ state: 'cancelled', resolution: expect.stringMatching(/^Workspace Invented-MC deleted .+ AEDT by the owner$/) });
      expect(mc.snapshot().runs.find((r) => r.id === 'run-mc')?.state).toBe('cancelled');
    } finally {
      mc.close();
      delete g.__ptMissionControlStore;
    }
  });

  it.each([
    ['no body (the web auto-delete of an empty workspace)', undefined],
    ['closeMissionWork: false', { closeMissionWork: false }],
  ] as const)('a delete with %s closes nothing: the items read orphaned (R2b r1 #2)', async (_label, options) => {
    const g = globalThis as Record<string, unknown>;
    delete g.__ptMissionControlStore;
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, `proj-mc-implicit-${options === undefined ? 'none' : 'false'}`);
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir, 'Invented-Implicit');
    const { getMissionControlStore } = await import('@/lib/mission-control-store');
    const mc = getMissionControlStore();
    try {
      const identity = { tabId: 'tab-orch', providerId: 'claude' as const, sessionId: 's-1', runtimeGeneration: 'l-1' };
      const env = (eventId: string, expectedRevision: number, bindingGeneration = 1) =>
        ({ eventId, schemaVersion: 1 as const, workspaceId: ws.id, runId: 'run-imp', expectedRevision, producerAt: Date.now(), bindingGeneration });
      mc.applyEvents([{ ...env('ev-start', 0, 0), type: 'run.started', payload: { objective: 'Ship', tabId: 'tab-orch' } }], new Map([['ev-start', identity]]));
      mc.applyEvents([{
        ...env('ev-open', 0), type: 'attention.opened',
        payload: {
          itemId: 'item-imp', kind: 'question', title: 'Invented question', context: 'Invented.', storyIds: [],
          options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], recommendation: 'yes', blockingScope: 'story', canContinue: true,
          humanReview: { humanNeed: 'decision', humanReason: 'Only the owner chooses.', handling: 'Checked.', reviewerTabId: 'tab-orch' },
        },
      }], new Map([['ev-open', { resolvedIdentity: identity, configuredOrchestratorTabId: 'tab-orch' }]]));
      mc.submitAnswer('item-imp', { submissionId: 'sub-imp', expectedRevision: 1, optionIds: ['yes'], text: '', actionCompleted: false }, 'user');
      expect(await workspaces.deleteWorkspace(ws.id, options)).toBe(true);
      expect(mc.attentionItem('item-imp')).toMatchObject({ state: 'answered', revision: 2 });
      expect(mc.snapshot().runs.find((r) => r.id === 'run-imp')?.state).not.toBe('cancelled');
      // The strict read no longer lists it: the answer reads orphaned, left to the orphaned line and close-deleted.
      const gone = { listed: new Set<string>(), orchestratorOf: () => null, isLive: () => false };
      expect(mc.watchAnswers(Date.now(), gone).map((a) => [a.itemId, a.receipt.state])).toEqual([['item-imp', 'orphaned']]);
      expect(mc.deletedWorkspaceItems(ws.id, Date.now()).map((i) => i.itemId)).toEqual(['item-imp']);
    } finally {
      mc.close();
      delete g.__ptMissionControlStore;
    }
  });

  it('a workspace store that does not parse refuses create and delete, and is left as it was (r1 #2)', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-corrupt');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir);
    const file = path.join(mockHome.value, '.purplemux', 'workspaces.json');
    await fs.writeFile(file, '{ "workspaces": [ truncated');
    tmux.killSession.mockClear();
    const tmuxMock = await import('@/lib/tmux');
    vi.mocked(tmuxMock.createSession).mockClear();
    await expect(workspaces.createWorkspace(dir)).rejects.toMatchObject({ code: 'workspace-store-unreadable' });
    await expect(workspaces.deleteWorkspace(ws.id)).rejects.toMatchObject({ code: 'workspace-store-unreadable' });
    expect(await fs.readFile(file, 'utf-8')).toBe('{ "workspaces": [ truncated');
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmuxMock.createSession).not.toHaveBeenCalled();
    const { readWorkspaceDeletionsStrict } = await import('@/lib/workspace-deletions');
    expect(await readWorkspaceDeletionsStrict()).toEqual([]);
  });

  it('a deletion record that does not parse refuses the delete before any tab dies (r2 #1)', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-badrecord');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir);
    await fs.writeFile(path.join(mockHome.value, '.purplemux', 'workspace-deletions.json'), '{ broken');
    tmux.killSession.mockClear();
    await expect(workspaces.deleteWorkspace(ws.id)).rejects.toMatchObject({ code: 'workspace-store-unreadable' });
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect((await workspaces.getWorkspaces()).workspaces.map((w) => w.id)).toContain(ws.id);
  });

  it('createPane makes no session for a deleted workspace (r2 #2)', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-pane');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir);
    expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
    const tmuxMock = await import('@/lib/tmux');
    vi.mocked(tmuxMock.createSession).mockClear();
    const store = await import('@/lib/layout-store');
    await expect(store.createPane(ws.id, dir)).rejects.toMatchObject({ code: 'workspace-not-found', workspaceId: ws.id });
    expect(tmuxMock.createSession).not.toHaveBeenCalled();
  });

  it('a store that cannot be read (not absent) refuses a create too', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-eacces');
    await fs.mkdir(dir);
    await workspaces.createWorkspace(dir);
    const file = path.join(mockHome.value, '.purplemux', 'workspaces.json');
    await fs.rm(file);
    await fs.mkdir(file); // EISDIR on read: present, unreadable
    await expect(workspaces.createWorkspace(dir)).rejects.toMatchObject({ code: 'workspace-store-unreadable' });
  });

  it('a stray session that cannot be closed does not stop the delete', async () => {
    const workspaces = await import('@/lib/workspace-store');
    const dir = path.join(mockHome.value, 'proj-orphan-fail');
    await fs.mkdir(dir);
    const ws = await workspaces.createWorkspace(dir);
    tmux.listSessions.mockResolvedValueOnce([`pt-${ws.id}-pane-x1-tab-stuck`]);
    tmux.killSession.mockImplementation(async (name: string) => {
      if (name.endsWith('tab-stuck')) throw new Error('tmux did not answer');
      return REAP;
    });
    expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
    expect((await workspaces.getWorkspaces()).workspaces.map((w) => w.id)).not.toContain(ws.id);
  });

  describe('a workspace with a remote tab (ADR-0022, review r1 B3)', () => {
    const withRemote = (): ILayoutData => {
      const l = layout();
      const paneB = (l.root as unknown as { children: Array<{ tabs: ILayoutData['root'] extends never ? never : Array<Record<string, unknown>> }> }).children[1];
      paneB.tabs.push({ id: 'tab-r', sessionName: 's-r', name: 'r', order: 1, host: 'host-b' });
      return l;
    };
    const create = async () => {
      const workspaces = await import('@/lib/workspace-store');
      const dir = path.join(mockHome.value, `proj-${Math.random().toString(36).slice(2)}`);
      await fs.mkdir(dir);
      const ws = await workspaces.createWorkspace(dir);
      const store = await import('@/lib/layout-store');
      await store.writeLayoutFile(withRemote(), store.resolveLayoutFile(ws.id));
      tmux.killSession.mockClear();
      return { workspaces, ws, store };
    };

    it('a host that does not answer refuses the delete before any tab is reaped or any file changes', async () => {
      const { workspaces, ws, store } = await create();
      const { RemoteHostError } = await import('@/lib/remote-host');
      tmux.assertRemoteHostsAnswer.mockRejectedValueOnce(new RemoteHostError('host-b', 'did not answer'));
      await expect(workspaces.deleteWorkspace(ws.id)).rejects.toMatchObject({ name: 'RemoteHostError', host: 'host-b' });
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect((await workspaces.getWorkspaces()).workspaces.map((w) => w.id)).toContain(ws.id);
      expect(await store.readLayoutFile(store.resolveLayoutFile(ws.id))).not.toBeNull();
    });

    it('a remote kill that fails after the check stops the delete with every local tab untouched', async () => {
      const { workspaces, ws } = await create();
      const { RemoteHostError } = await import('@/lib/remote-host');
      tmux.killSession.mockImplementation(async (name: string) => {
        if (name === 's-r') throw new RemoteHostError('host-b', 'could not close');
        return REAP;
      });
      await expect(workspaces.deleteWorkspace(ws.id)).rejects.toMatchObject({ name: 'RemoteHostError' });
      expect(tmux.killSession.mock.calls.map((c) => c[0])).toEqual(['s-r']);
      expect((await workspaces.getWorkspaces()).workspaces.map((w) => w.id)).toContain(ws.id);
    });

    it('an unknown local session refuses the delete before any kill, remote or local (#152 r1 (4))', async () => {
      const { workspaces, ws } = await create();
      const { RemoteHostError } = await import('@/lib/remote-host');
      const { onTabClosing } = await import('@/lib/tab-lifecycle');
      const events: string[] = [];
      const off = onTabClosing((e) => events.push(`${e.phase}:${e.tabId}`));
      tmux.assertLocalSessionsKnown.mockRejectedValueOnce(new RemoteHostError('unknown', 'the agent side did not answer', true));
      try {
        await expect(workspaces.deleteWorkspace(ws.id)).rejects.toMatchObject({ name: 'RemoteHostError', nothingClosed: true });
      } finally {
        off();
      }
      expect(tmux.assertLocalSessionsKnown).toHaveBeenCalledWith(expect.arrayContaining(['s-a1', 's-a2', 's-b1']));
      expect(tmux.assertLocalSessionsKnown.mock.calls[0][0]).not.toContain('s-r');
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(events).toEqual([]);
      expect((await workspaces.getWorkspaces()).workspaces.map((w) => w.id)).toContain(ws.id);
    });

    it('a local kill refused at entry aborts that tab\'s closing; a tab refused after its kill stays closing', async () => {
      const { RemoteHostError } = await import('@/lib/remote-host');
      const { onTabClosing } = await import('@/lib/tab-lifecycle');
      for (const nothingClosed of [true, false]) {
        const { workspaces, ws } = await create();
        const events: string[] = [];
        const off = onTabClosing((e) => events.push(`${e.phase}:${e.sessionName}`));
        tmux.killSession.mockImplementation(async (name: string) => {
          if (name === 's-a2') throw new RemoteHostError('unknown', 'the agent side did not answer', nothingClosed);
          return REAP;
        });
        try {
          await expect(workspaces.deleteWorkspace(ws.id)).rejects.toMatchObject({ name: 'RemoteHostError' });
        } finally {
          off();
        }
        expect(events.includes('aborted:s-a2')).toBe(nothingClosed);
        expect(events).toContain('closing:s-a2');
        expect(events).not.toContain('aborted:s-a1');
        tmux.killSession.mockReset();
        tmux.killSession.mockResolvedValue(REAP);
      }
    });

    it('closes the remote tab first, then the local ones, then deletes', async () => {
      const { workspaces, ws } = await create();
      expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
      expect(tmux.killSession.mock.calls[0]).toEqual(['s-r', { tabId: 'tab-r' }]);
      const names = tmux.killSession.mock.calls.map((c) => c[0]);
      expect(names).toEqual(expect.arrayContaining(['s-a1', 's-a2', 's-b1']));
      expect(names.filter((n) => n === 's-r')).toHaveLength(1);
    });
  });

  // L38: a deliberate close announces itself BEFORE the reap, so the watchdog never reads it as a death.
  describe('tab-closing is announced before the reap (L38)', () => {
    const record = async () => {
      const { onTabClosing } = await import('@/lib/tab-lifecycle');
      const events: string[] = [];
      tmux.killSession.mockImplementation(async (session: string) => {
        events.push(`kill:${session}`);
        return REAP;
      });
      const off = onTabClosing((e) => events.push(`${e.phase}:${e.tabId}:${e.sessionName}:${e.workspaceId}`));
      return { events, off };
    };

    it('closeTab announces closing, then reaps; no abort on success', async () => {
      const { events, off } = await record();
      const store = await import('@/lib/layout-store');
      try {
        expect((await store.closeTab(WS, 'pane-a', 'tab-a2')).ok).toBe(true);
        expect(events).toEqual([`closing:tab-a2:s-a2:${WS}`, 'kill:s-a2']);
      } finally {
        off();
      }
    });

    it('closeTab announces aborted when the reap throws, and rethrows', async () => {
      const { events, off } = await record();
      tmux.killSession.mockRejectedValueOnce(new Error('tmux unreachable'));
      const store = await import('@/lib/layout-store');
      try {
        await expect(store.closeTab(WS, 'pane-a', 'tab-a2')).rejects.toThrow('tmux unreachable');
        expect(events).toEqual([`closing:tab-a2:s-a2:${WS}`, `aborted:tab-a2:s-a2:${WS}`]);
      } finally {
        off();
      }
    });

    it('closeTab announces nothing for a tab it cannot find', async () => {
      const { events, off } = await record();
      const store = await import('@/lib/layout-store');
      try {
        expect((await store.closeTab(WS, 'pane-a', 'tab-nope')).ok).toBe(false);
        expect(events).toEqual([]);
      } finally {
        off();
      }
    });

    it('deleteWorkspace announces each tab before its reap', async () => {
      const workspaces = await import('@/lib/workspace-store');
      const dir = path.join(mockHome.value, 'proj2');
      await fs.mkdir(dir);
      const ws = await workspaces.createWorkspace(dir);
      const store = await import('@/lib/layout-store');
      await store.writeLayoutFile(layout(), store.resolveLayoutFile(ws.id));
      const { events, off } = await record();
      try {
        expect(await workspaces.deleteWorkspace(ws.id)).toBe(true);
        const closingA1 = events.indexOf(`closing:tab-a1:s-a1:${ws.id}`);
        expect(closingA1).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('kill:s-a1')).toBeGreaterThan(closingA1);
      } finally {
        off();
      }
    });
  });

  describe('a local session whose presence is unknown (S5d r1 gate, part 2)', () => {
    const agentSideSilent = async (session: string) =>
      new (await import('@/lib/remote-host')).RemoteHostError('unknown', `the agent side did not answer; ${session} may still run on this host`);
    const tabIds = async () => {
      const store = await import('@/lib/layout-store');
      const saved = await store.readLayoutFile(store.resolveLayoutFile(WS));
      return saved ? store.collectAllTabs(saved.root).map((t) => t.id) : [];
    };

    it('closeTab refuses the close and keeps the tab when the kill cannot tell the session is gone', async () => {
      tmux.killSession.mockRejectedValueOnce(await agentSideSilent('s-a2'));
      const store = await import('@/lib/layout-store');
      const { RemoteHostError } = await import('@/lib/remote-host');
      await expect(store.closeTab(WS, 'pane-a', 'tab-a2')).rejects.toBeInstanceOf(RemoteHostError);
      expect(await tabIds()).toContain('tab-a2');
    });

    it('closePaneInLayout checks its local sessions once, before any kill (#152 r1 (4))', async () => {
      const store = await import('@/lib/layout-store');
      const { RemoteHostError } = await import('@/lib/remote-host');
      tmux.assertLocalSessionsKnown.mockRejectedValueOnce(new RemoteHostError('unknown', 'the agent side did not answer', true));
      await expect(store.closePaneInLayout(WS, 'pane-a')).rejects.toBeInstanceOf(RemoteHostError);
      expect(tmux.assertLocalSessionsKnown).toHaveBeenCalledWith(['s-a1', 's-a2']);
      expect(tmux.killSession).not.toHaveBeenCalled();
      expect(await tabIds()).toEqual(expect.arrayContaining(['tab-a1', 'tab-a2', 'tab-web']));
    });

    it('the revive of a local tab throws before any create', async () => {
      tmux.hasSessionOrUnreachable.mockRejectedValueOnce(await agentSideSilent('s-a1'));
      const store = await import('@/lib/layout-store');
      const { RemoteHostError } = await import('@/lib/remote-host');
      await expect(store.restartTabSessionUnguarded(WS, 'pane-a', 'tab-a1')).rejects.toBeInstanceOf(RemoteHostError);
      expect(tmux.hasSessionOrUnreachable).toHaveBeenCalledWith('s-a1');
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it('the revive of a local tab that tmux says is gone creates it, and one that is present does not', async () => {
      const store = await import('@/lib/layout-store');
      tmux.hasSessionOrUnreachable.mockResolvedValueOnce(true);
      expect(await store.restartTabSessionUnguarded(WS, 'pane-a', 'tab-a1')).toEqual({ found: true, cwdLost: false });
      expect(tmux.createSession).not.toHaveBeenCalled();
      tmux.hasSessionOrUnreachable.mockResolvedValueOnce(false);
      expect((await store.restartTabSessionUnguarded(WS, 'pane-a', 'tab-a1')).found).toBe(true);
      expect(tmux.createSession).toHaveBeenCalledTimes(1);
    });
  });
});
