import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import type { ILayoutData } from '@/types/terminal';
import { removeTempHome } from './temp-home';

// later_local_presence_unknown: the boot of a server that runs tmux itself, through the real boot steps in server.ts's
// order (workspace store and its cross-check, tab tokens, auto-resume) and the real tmux module. Only the tmux command is
// a fake. No tmux server yet: every agent tab gets its session. A tmux that does not answer: nothing changes.

const mockHome = vi.hoisted(() => ({ value: '' }));
const launch = vi.hoisted(() => ({ launchAgentInTab: vi.fn(async (_target: { sessionName: string }) => ({ kind: 'command', resumed: true })), confirmCodexLaunch: vi.fn() }));
const warnings = vi.hoisted(() => [] as string[]);

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); }, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/agent-launch', () => launch);
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/grok-home', () => ({ ensureWorkspaceGrokHome: vi.fn(async () => '/fake/grok-home'), removeWorkspaceGrokHome: vi.fn() }));
vi.mock('@/lib/providers/grok/hook-config', () => ({ writeGrokHookFile: vi.fn(async () => {}) }));
vi.mock('@/lib/workspace-home', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspace-home')>()),
  ensureWorkspaceClaudeHome: vi.fn(async () => '/fake/claude-home'),
}));
vi.mock('@/lib/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers')>();
  return {
    ...actual,
    getProviderByPanelType: (type: string) => (type === 'claude-code'
      ? { id: 'claude', displayName: 'Claude', preflight: async () => ({ installed: true }), readSessionId: (tab: { agentState?: { sessionId?: string } }) => tab.agentState?.sessionId ?? null }
      : null),
  };
});

const WS = 'ws-k';
const session = (tab: string) => `pt-${WS}-pane-a-${tab}`;
const SESSION_ID = '5d1e7c2a-3b4f-4a6e-8c9d-0e1f2a3b4c5d';

/** tab-a has an agent session to resume, tab-b is an agent tab with none, tab-c is a shell: only an open makes its session. */
const layout = (): ILayoutData => ({
  root: {
    type: 'pane', id: 'pane-a', activeTabId: 'tab-a',
    tabs: [
      { id: 'tab-a', sessionName: session('tab-a'), name: 'a', order: 0, panelType: 'claude-code', cwd: mockHome.value, agentState: { providerId: 'claude', sessionId: SESSION_ID, jsonlPath: null, summary: null } },
      { id: 'tab-b', sessionName: session('tab-b'), name: 'b', order: 1, panelType: 'claude-code', cwd: mockHome.value },
      { id: 'tab-c', sessionName: session('tab-c'), name: 'c', order: 2, cwd: mockHome.value },
    ],
  },
  activePaneId: 'pane-a',
  updatedAt: '2026-12-04T00:00:00.000Z',
});

const failed = (code: string | number, stderr = '', over: Record<string, unknown> = {}) =>
  Object.assign(new Error(`tmux failed ${code}`), { code, stderr, stdout: '', killed: false, signal: null, ...over });

/** A tmux command over `live`, as tmux 3.6 answers; `silent` makes every call time out. */
const tmux = {
  live: new Set<string>(),
  silent: false,
  calls: [] as string[][],
  /** By session: how many of its creates time out. */
  stall: new Map<string, number>(),
  /** A create that times out made its session anyway, as a slow tmux does. */
  stallStarts: false,
  /** The next call after a create that times out times out too. */
  stallSilent: false,
  silentOnce: false,
  missing: false,
  /** The failure of a create that stalls: a timeout, in the form the side gives. */
  stallError: (): Error => failed('ETIMEDOUT', '', { killed: true, signal: 'SIGTERM' }),
};
const exec = async (request: IAgentExecRequest) => {
  if (request.file !== 'tmux' || tmux.missing) throw failed('ENOENT');
  const args = [...request.args];
  tmux.calls.push(args);
  const timedOut = () => failed('ETIMEDOUT', '', { killed: true, signal: 'SIGTERM' });
  if (tmux.silent) throw timedOut();
  if (tmux.silentOnce) {
    tmux.silentOnce = false;
    throw timedOut();
  }
  const after = (flag: string) => args[args.indexOf(flag) + 1];
  if (args.includes('new-session')) {
    const stalls = tmux.stall.get(after('-s')) ?? 0;
    if (stalls > 0) {
      tmux.stall.set(after('-s'), stalls - 1);
      if (tmux.stallStarts) tmux.live.add(after('-s'));
      tmux.silentOnce = tmux.stallSilent;
      throw tmux.stallError();
    }
    tmux.live.add(after('-s'));
    return { stdout: '', stderr: '' };
  }
  if (tmux.live.size === 0) throw failed(1, 'error connecting to /tmp/tmux-1000/purple (No such file or directory)\n');
  if (args.includes('has-session')) {
    if (!tmux.live.has(after('-t').replace(/^=/, ''))) throw failed(1, `can't find session: ${after('-t')}\n`);
    return { stdout: '', stderr: '' };
  }
  if (args.includes('ls')) return { stdout: [...tmux.live].map((name) => `${name}\n`).join(''), stderr: '' };
  if (args.includes('#{pane_current_command}')) return { stdout: 'bash\n', stderr: '' };
  return { stdout: '', stderr: '' };
};
const changes = () => tmux.calls.filter((args) => args.some((arg) => ['new-session', 'kill-session', 'kill-server', 'send-keys', 'paste-buffer'].includes(arg)));
const created = () => tmux.calls.filter((args) => args.includes('new-session')).map((args) => args[args.indexOf('-s') + 1]).sort();

const layoutFile = async () => (await import('@/lib/layout-store')).resolveLayoutFile(WS);
const tokens = async () => {
  const file = path.join(mockHome.value, '.purplemux', 'tab-tokens.json');
  return Object.keys((JSON.parse(await fs.readFile(file, 'utf-8')) as { tokens?: Record<string, unknown> }).tokens ?? JSON.parse(await fs.readFile(file, 'utf-8'))).sort();
};

const boot = async () => {
  const { scanSessions } = await import('@/lib/tmux');
  const { initWorkspaceStore } = await import('@/lib/workspace-store');
  const { initTabTokens } = await import('@/lib/tab-token');
  const { autoResumeOnStartup, localAutoResumeDone } = await import('@/lib/auto-resume');
  await scanSessions();
  await initWorkspaceStore(true);
  await initTabTokens();
  await autoResumeOnStartup();
  await localAutoResumeDone();
};

const resetGlobals = () => {
  for (const key of Object.keys(globalThis).filter((name) => name.startsWith('__pt') && name !== '__ptAgentSide')) Reflect.deleteProperty(globalThis, key);
};

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  warnings.length = 0;
  resetGlobals();
  Object.assign(tmux, { live: new Set<string>(), silent: false, calls: [], stall: new Map(), stallStarts: false, stallSilent: false, silentOnce: false, missing: false, stallError: () => failed('ETIMEDOUT', '', { killed: true, signal: 'SIGTERM' }) });
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-boot-tmux-'));
  await fs.mkdir(path.join(mockHome.value, '.purplemux'), { recursive: true });
  await fs.writeFile(path.join(mockHome.value, '.purplemux', 'workspaces.json'), JSON.stringify({
    workspaces: [{ id: WS, name: 'k', directories: [mockHome.value] }], groups: [], sidebarCollapsed: false, sidebarWidth: 220,
  }));
  const { setAgentSide } = await import('@/lib/agent-side');
  const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
  setAgentSide({ ...LOCAL_AGENT_SIDE, exec } as IAgentSide);
  const store = await import('@/lib/layout-store');
  await store.writeLayoutFile(layout(), await layoutFile());
  // One token of a tab in the layout, and one of a tab that no layout names.
  const { ensureTabToken } = await import('@/lib/tab-token');
  await ensureTabToken({ workspaceId: WS, tabId: 'tab-a' }, session('tab-a'));
  await ensureTabToken({ workspaceId: WS, tabId: 'tab-gone' }, session('tab-gone'));
});

afterEach(async () => {
  await (globalThis as { __ptTabTokenLock?: Promise<void> }).__ptTabTokenLock;
  resetGlobals();
  await removeTempHome(mockHome.value);
});

describe('the boot of a server that runs tmux itself', () => {
  it('no tmux server yet (a reboot): each agent tab gets its session, the agent resumes, and the dead token goes', async () => {
    await boot();
    expect(created()).toEqual([session('tab-a'), session('tab-b')]);
    expect(launch.launchAgentInTab.mock.calls.map(([target]) => target.sessionName)).toEqual([session('tab-a')]);
    expect(await tokens()).toEqual(['tab-a', 'tab-b']);
    expect(warnings.filter((line) => line.includes('unknown'))).toEqual([]);
  });

  it('a tmux that does not answer: nothing is created, killed, typed, adopted or swept; the log names tmux', async () => {
    tmux.live = new Set([session('tab-a'), session('tab-gone'), session('tab-stray')]);
    tmux.silent = true;
    const before = await fs.readFile(await layoutFile(), 'utf-8');
    await boot();
    expect(tmux.calls.length).toBeGreaterThan(0);
    expect(changes()).toEqual([]);
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();
    expect(await tokens()).toEqual(['tab-a', 'tab-gone']);
    expect(await fs.readFile(await layoutFile(), 'utf-8')).toBe(before);
    const unknown = warnings.filter((line) => line.includes('unknown'));
    expect(unknown).toHaveLength(4);
    for (const line of unknown) expect(line).toMatch(/\(tmux did not answer\)$/);
  });

  it('tmux answers again, with the session gone: the next pass of the retry chain creates it and resumes', async () => {
    tmux.silent = true;
    await boot();
    const chain = (globalThis as unknown as { __ptUnknownChain: { pending: Map<string, never> } }).__ptUnknownChain;
    expect([...chain.pending.keys()]).toEqual(['tab-a']);
    tmux.silent = false;
    const { resumeUnknownAgain } = await import('@/lib/auto-resume');
    expect(await resumeUnknownAgain([...chain.pending.values()])).toEqual([]);
    expect(created()).toEqual([session('tab-a')]);
    expect(launch.launchAgentInTab).toHaveBeenCalledTimes(1);
  });
});

describe('a tmux that is not installed', () => {
  it('nothing changes, and the log says tmux is not installed', async () => {
    tmux.missing = true;
    await boot();
    expect(changes()).toEqual([]);
    expect(launch.launchAgentInTab).not.toHaveBeenCalled();
    const unknown = warnings.filter((line) => line.includes('unknown'));
    expect(unknown.length).toBeGreaterThan(0);
    for (const line of unknown) expect(line).toMatch(/\(tmux is not installed\)$/);
  });
});

// #202 r1 (1): a tmux new-session can time out while tmux makes the session. One such create stops no other tab.
describe('a create that times out at the boot', () => {
  const TABS = ['t0', 't1', 't2', 't3'];
  const id = (index: number) => `5d1e7c2a-3b4f-4a6e-8c9d-0e1f2a3b4c5${index}`;
  const resumed = () => launch.launchAgentInTab.mock.calls.map(([target]) => target.sessionName).sort();
  const chain = () => (globalThis as unknown as { __ptUnknownChain?: { pending: Map<string, never> } }).__ptUnknownChain?.pending ?? new Map();

  beforeEach(async () => {
    const store = await import('@/lib/layout-store');
    const tabs = TABS.map((tab, index) => ({
      id: tab, sessionName: session(tab), name: tab, order: index, panelType: 'claude-code' as const, cwd: mockHome.value,
      agentState: { providerId: 'claude', sessionId: id(index), jsonlPath: null, summary: null },
    }));
    await store.writeLayoutFile({ ...layout(), root: { type: 'pane', id: 'pane-a', activeTabId: 't0', tabs } }, await layoutFile());
  });

  it('it did not make the session: every other tab is made and resumed; the boot pass makes this one again', async () => {
    tmux.stall.set(session('t1'), 1);
    await boot();
    expect(resumed()).toEqual(TABS.map(session));
    expect(created()).toEqual([...TABS, 't1'].map(session).sort());
    expect(chain().size).toBe(0);
  });

  it('it timed out at both creates: every other tab is resumed, and the retry pass makes and resumes this one', async () => {
    tmux.stall.set(session('t1'), 2);
    await boot();
    expect(resumed()).toEqual(['t0', 't2', 't3'].map(session));
    expect([...chain().keys()]).toEqual(['t1']);
    const { resumeUnknownAgain } = await import('@/lib/auto-resume');
    expect(await resumeUnknownAgain([...chain().values()])).toEqual([]);
    expect(resumed()).toEqual(TABS.map(session));
    expect(created().filter((name) => name === session('t1'))).toHaveLength(3);
  });

  it.each([
    ["the local side's ETIMEDOUT", () => failed('ETIMEDOUT', '', { killed: true, signal: 'SIGTERM' })],
    ["Node's kill", () => failed(null as unknown as string, '', { killed: true, signal: 'SIGTERM' })],
    ["the runner's result timeout", () => failed('ETIMEDOUT')],
  ])('it made the session (%s): a success, made once and resumed once, with no warning', async (_name, stallError) => {
    Object.assign(tmux, { stallStarts: true, stallError });
    tmux.stall.set(session('t1'), 1);
    await boot();
    expect(resumed()).toEqual(TABS.map(session));
    expect(created()).toEqual(TABS.map(session));
    expect(warnings).toEqual([]);
  });

  it('its presence after it is unknown: no second create while unknown, every other tab is resumed, and the retry pass resumes it', async () => {
    Object.assign(tmux, { stallStarts: true, stallSilent: true });
    tmux.stall.set(session('t1'), 1);
    await boot();
    expect(warnings.some((line) => line.includes(`the create of ${session('t1')} timed out, and tmux did not answer after it`))).toBe(true);
    expect(created().filter((name) => name === session('t1'))).toHaveLength(1);
    expect(resumed()).toEqual(TABS.map(session));
  });
});

describe('createSession, on this host', () => {
  it('a failure that is no timeout stays a failure, even when the session is there after it', async () => {
    Object.assign(tmux, { stallStarts: true, stallError: () => failed(1, 'some tmux error\n') });
    tmux.stall.set(session('t9'), 1);
    const { createSession } = await import('@/lib/tmux');
    await expect(createSession(session('t9'), 80, 24)).rejects.toMatchObject({ stderr: 'some tmux error\n' });
  });
});

// #202 r2 (2): a target can end on the chain because its create failed, not only because tmux did not answer.
describe('the retry chain that gives up', () => {
  it('names the sessions, and no cause of its own: the line of each failure says why', async () => {
    const { mergeUnknownTargets, newUnknownChain } = await import('@/lib/auto-resume');
    const target = { workspaceId: WS, tabId: 'tab-a', tmuxSession: session('tab-a'), sessionId: SESSION_ID } as Parameters<typeof mergeUnknownTargets>[1][number];
    await mergeUnknownTargets(newUnknownChain(), [target], { runner: () => null, sleep: async () => {}, resume: async (left) => left });
    const gaveUp = warnings.filter((line) => line.includes('gave up'));
    expect(gaveUp).toEqual([`auto-resume gave up after 3 passes: ${session('tab-a')} not resumed; each was unknown, or its create failed (the lines above say which)`]);
  });
});
