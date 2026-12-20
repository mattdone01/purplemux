import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { AutomatedPromptDispatcher, type IAutomatedPromptDispatcherDeps } from '@/lib/automated-prompt-dispatcher';
import { __testing as ledgerTesting } from '@/lib/providers/claude/background-ledger';
import { SUBAGENT_STALL_SCAN_MS } from '@/lib/subagent-stall-watch';
import type { ITabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';
import { memoryLedgerTables, memoryTabEvents } from './tab-events-harness';
import { removeTempHome } from './temp-home';

const T0 = Date.UTC(2026, 11, 20, 10, 0, 0);
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const fleetConfig = vi.hoisted(() => ({ value: null as string | null }));
const workspaceStore = vi.hoisted(() => ({ getWorkspaceByIdCached: vi.fn(), getWorkspacesCached: vi.fn() }));

vi.mock('@/lib/workspace-store', () => ({
  getWorkspaceByIdCached: workspaceStore.getWorkspaceByIdCached,
  getWorkspaces: vi.fn(async () => ({ workspaces: [] })),
  getWorkspacesCached: workspaceStore.getWorkspacesCached,
}));
vi.mock('@/lib/fleet-config-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/fleet-config-store')>()),
  readFleetConfig: vi.fn(async () => (
    fleetConfig.value === null
      ? { values: {}, versions: {}, history: [] }
      : {
          values: { 'watchdog.subagent-stall-minutes': { value: fleetConfig.value, version: 1, setAt: 0, setBy: 'test' } },
          versions: { 'watchdog.subagent-stall-minutes': 1 },
          history: [],
        }
  )),
}));
vi.mock('@/lib/liveness-manager', () => ({
  getLivenessManager: () => ({ statusForTab: vi.fn(async () => ({ probes: [], backgroundJobs: [] })), removeTab: vi.fn(), tick: vi.fn(async () => {}) }),
}));
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux')>()),
  getAllPanesInfo: vi.fn(async () => new Map()),
  capturePaneContent: vi.fn(async () => ''),
}));

const tempDirs: string[] = [];

const makeHungSession = async (hungAt: number) => {
  const root = path.join(os.homedir(), '.claude', 'projects');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'pmux-sm-substall-'));
  tempDirs.push(dir);
  const mainFile = path.join(dir, 'sess-sm.jsonl');
  const subDir = path.join(dir, 'sess-sm', 'subagents');
  await fs.mkdir(subDir, { recursive: true });
  const mainLines = [
    JSON.stringify({
      type: 'user', isSidechain: false, timestamp: iso(hungAt - 2 * MIN),
      message: { content: [{ type: 'tool_result', content: 'started' }] },
      toolUseResult: { isAsync: true, agentId: 'a_dev_hung', description: 'Dev agent' },
    }),
  ];
  await fs.writeFile(mainFile, `${mainLines.join('\n')}\n`, 'utf-8');
  const subFile = path.join(subDir, 'agent-a_dev_hung.jsonl');
  await fs.writeFile(subFile, `${JSON.stringify({
    type: 'assistant', isSidechain: true, agentId: 'a_dev_hung', timestamp: iso(hungAt),
    message: {
      role: 'assistant', stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_sm1', name: 'Bash', input: { description: 'AWS read chain' } }],
    },
  })}\n`, 'utf-8');
  await fs.utimes(subFile, hungAt / 1000, hungAt / 1000);
  return { mainFile, subFile };
};

const tab = (id: string): ITab => ({ id, name: id, order: 0, sessionName: `tmux-${id}`, panelType: 'claude-code' });

interface IInternals {
  subagentStallPass: (now: number) => Promise<void>;
  tabs: Map<string, ITabStatusEntry>;
}

const setup = async () => {
  const ws = { id: 'ws-1', name: 'ws', directories: ['/tmp'], orchestration: { enabled: true, orchestratorTabId: 'lead' } };
  workspaceStore.getWorkspaceByIdCached.mockResolvedValue(ws);
  workspaceStore.getWorkspacesCached.mockResolvedValue({ workspaces: [ws] });
  const paste = vi.fn(async () => {});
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
  const rows = () => tabEvents().list('ws-1', { since: 0, limit: 100 }).filter((r) => r.kind === 'subagent-stalled');
  const pass = async (at: number) => {
    vi.setSystemTime(at);
    await internals.subagentStallPass(at);
  };
  return { manager, internals, rows, pass, paste };
};

describe('StatusManager subagentStallPass', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    fleetConfig.value = null;
    ledgerTesting.ledgers.clear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    ledgerTesting.ledgers.clear();
    while (tempDirs.length > 0) {
      await removeTempHome(tempDirs.pop()!).catch(() => {});
    }
  });

  it('queues exactly ONE digest event for a hung subagent, never interrupts a busy tab, and never re-pings across hours', async () => {
    const { mainFile } = await makeHungSession(T0);
    const { manager, internals, rows, pass, paste } = await setup();
    internals.tabs.set('lead', {
      cliState: 'busy',
      workspaceId: 'ws-1',
      tabName: 'lead',
      tmuxSession: 'tmux-lead',
      panelType: 'claude-code',
      jsonlPath: mainFile,
      lastResumeOrStartedAt: T0 - 5 * MIN,
    });

    // At T0 + 10m: below 15m threshold -> nothing queued.
    await pass(T0 + 10 * MIN);
    expect(rows()).toHaveLength(0);
    expect(manager.getStalledSubagents('lead')).toHaveLength(0);

    // At T0 + 16m: confirmed stalled -> exactly 1 digest row queued, NOT pasted mid-turn while busy.
    await pass(T0 + 16 * MIN);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].class).toBe('digest');
    expect(rows()[0].text).toContain('a_dev_hung');
    expect(rows()[0].text).toContain('AWS read chain');
    expect(paste).not.toHaveBeenCalled();
    expect(manager.getStalledSubagents('lead')).toHaveLength(1);

    // Subsequent passes across hours (past SUBAGENT_STALL_SCAN_MS each time) queue ZERO additional rows.
    await pass(T0 + 16 * MIN + SUBAGENT_STALL_SCAN_MS + 1000);
    await pass(T0 + 60 * MIN);
    await pass(T0 + 180 * MIN);
    expect(rows()).toHaveLength(1);
  });

  it('respects watchdog.subagent-stall-minutes=off and emits nothing', async () => {
    fleetConfig.value = 'off';
    const { mainFile } = await makeHungSession(T0);
    const { manager, internals, rows, pass } = await setup();
    internals.tabs.set('lead', {
      cliState: 'idle',
      workspaceId: 'ws-1',
      tabName: 'lead',
      tmuxSession: 'tmux-lead',
      panelType: 'claude-code',
      jsonlPath: mainFile,
      lastResumeOrStartedAt: T0 - 5 * MIN,
    });

    await pass(T0 + 30 * MIN);
    expect(rows()).toHaveLength(0);
    expect(manager.getStalledSubagents('lead')).toHaveLength(0);
  });

  it('skips inactive and remote tabs', async () => {
    const { mainFile } = await makeHungSession(T0);
    const { internals, rows, pass } = await setup();
    internals.tabs.set('dead', {
      cliState: 'inactive',
      workspaceId: 'ws-1',
      tabName: 'dead',
      tmuxSession: 'tmux-dead',
      panelType: 'claude-code',
      jsonlPath: mainFile,
    });
    internals.tabs.set('remote', {
      cliState: 'idle',
      workspaceId: 'ws-1',
      tabName: 'remote',
      tmuxSession: 'tmux-remote',
      panelType: 'claude-code',
      jsonlPath: mainFile,
      host: 'mdserver1',
    });

    await pass(T0 + 30 * MIN);
    expect(rows()).toHaveLength(0);
  });
});
