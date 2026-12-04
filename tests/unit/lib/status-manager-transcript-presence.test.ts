import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';
import type { IAgentProvider } from '@/lib/providers/types';
import type { ITabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';
import { removeTempHome } from './temp-home';

// S5b2-2d (claude sessions): the status manager asks whether a tab's transcript is there through the agent side. An
// absent one lets the next way look; one the side cannot read is unknown, so no other transcript stands in for it.

const mockHome = vi.hoisted(() => ({ value: '' }));
const state = vi.hoisted(() => ({ tab: null as ITab | null, cwd: null as string | null }));
const scan = vi.hoisted(() => ({ detect: null as unknown as ReturnType<typeof import('vitest').vi.fn> }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/lease-sweeper', () => ({ getLeaseSweeper: () => ({ sweep: vi.fn(async () => []) }), setLeaseAgentStateSource: vi.fn() }));
vi.mock('@/lib/workspace-store', () => ({
  getWorkspaces: vi.fn(async () => ({ workspaces: [] })),
  getWorkspaceByIdCached: vi.fn(async () => undefined),
  getWorkspacesCached: vi.fn(async () => ({ workspaces: [] })),
}));
vi.mock('@/lib/liveness-manager', () => ({
  getLivenessManager: () => ({ tick: vi.fn(async () => {}), removeTab: vi.fn(), statusForTab: vi.fn() }),
}));
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux')>()),
  getAllPanesInfo: vi.fn(async () => new Map()),
  getSessionCwd: vi.fn(async () => state.cwd),
  getSessionPanePid: vi.fn(async () => 4242),
}));
vi.mock('@/lib/process-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/process-utils')>()),
  readChildPids: vi.fn(async () => []),
}));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/layout-store')>()),
  resolveLayoutFile: () => '/nonexistent/layout.json',
  readLayoutFile: vi.fn(async () => ({ root: {} })),
  collectAllTabs: () => (state.tab ? [state.tab] : []),
}));
vi.mock('@/lib/providers/session-scan', async (importOriginal) => {
  const { vi: v } = await import('vitest');
  scan.detect = v.fn(async () => ({ provider: null, info: { status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null } }));
  return { ...(await importOriginal<typeof import('@/lib/providers/session-scan')>()), detectAnyActiveSession: scan.detect };
});

const SESSION = '3f0c2b1e-7a44-4c1d-9e0f-1a2b3c4d5e6f';
const CWD = '/srv/project';
const TMUX = 'pt-ws-1-pane-a-tab-a';

const projectTranscript = () => path.join(mockHome.value, '.claude', 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'), `${SESSION}.jsonl`);

const writeFile = async (file: string, content: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};

const sideFiles = async (): Promise<IAgentFiles> => (await import('@/lib/agent-side')).agentSide().files;
const refuseTail = async (target: string) => {
  const files = await sideFiles();
  const real = files.tail.bind(files);
  return vi.spyOn(files, 'tail').mockImplementation(async (file, request) => {
    if (file === target) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return real(file, request);
  });
};

interface IPrivate {
  tabs: Map<string, ITabStatusEntry>;
  readTabMetadata(paneInfo: unknown, provider: IAgentProvider, tab?: ITab): Promise<{ lastAssistantSnippet: string | null; jsonlPath: string | null }>;
  resolveAndWatchJsonl(tabId: string, tmuxSession: string): Promise<void>;
  scanAll(): Promise<void>;
  poll(): Promise<void>;
  shutdown(): Promise<void>;
}

const manager = async (): Promise<IPrivate> => {
  // The providers register on their index's load, as the server's boot loads it.
  await import('@/lib/providers');
  const { StatusManager } = await import('@/lib/status-manager');
  return new StatusManager(undefined, vi.fn(async () => true), vi.fn(async () => {})) as unknown as IPrivate;
};

/** A provider whose agent runs, with a persisted transcript and a detect that names another one. */
const provider = (persisted: string | null) => {
  const snapshot = vi.fn(async (jsonlPath: string) => ({ lastAssistantSnippet: `read ${path.basename(jsonlPath)}`, currentAction: null }));
  const detect = vi.fn(async () => ({ status: 'running', sessionId: 'other', jsonlPath: '/elsewhere/other.jsonl', pid: 1, startedAt: null, cwd: null }));
  const fake = {
    id: 'claude',
    matchesProcess: () => true,
    agentRunState: async () => 'running',
    readJsonlPath: () => persisted,
    readSessionId: () => null,
    readRuntimeSnapshot: snapshot,
    detectActiveSession: detect,
  } as unknown as IAgentProvider;
  return { fake, snapshot, detect };
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-status-presence-'));
  state.tab = null;
  state.cwd = null;
  // The claude projects folder is fixed when session-list loads: each test loads it under its own home.
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await removeTempHome(mockHome.value);
});

describe('readTabMetadata: the persisted transcript', () => {
  const pane = { pid: 4242, command: 'claude', path: CWD };
  const tab = { id: 'tab-a' } as ITab;

  it('reads a persisted transcript that is there', async () => {
    await writeFile(projectTranscript(), '{}\n');
    const { fake, snapshot, detect } = provider(projectTranscript());
    const metadata = await (await manager()).readTabMetadata(pane, fake, tab);
    expect(metadata).toMatchObject({ jsonlPath: projectTranscript(), lastAssistantSnippet: `read ${SESSION}.jsonl` });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(detect).not.toHaveBeenCalled();
  });

  it('an absent persisted transcript lets the detect look', async () => {
    const { fake, detect } = provider(projectTranscript());
    await (await manager()).readTabMetadata(pane, fake, tab);
    expect(detect).toHaveBeenCalledTimes(1);
  });

  it('a persisted transcript the side cannot read is unknown: no snapshot, and no detect picks another one', async () => {
    await writeFile(projectTranscript(), '{}\n');
    await refuseTail(projectTranscript());
    const { fake, snapshot, detect } = provider(projectTranscript());
    expect(await (await manager()).readTabMetadata(pane, fake, tab)).toEqual({ jsonlPath: null, lastAssistantSnippet: null, currentAction: null, unreadable: true });
    expect(snapshot).not.toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
  });

  it('a detect that is unknown is unreadable; one that finds no session is not', async () => {
    const { fake, detect } = provider(null);
    const none = { sessionId: null as unknown as string, jsonlPath: null as unknown as string, pid: 1, startedAt: null, cwd: null };
    detect.mockResolvedValueOnce({ status: 'unknown', ...none }).mockResolvedValueOnce({ status: 'not-running', ...none });
    const m = await manager();
    expect(await m.readTabMetadata(pane, fake, tab)).toMatchObject({ unreadable: true });
    expect(await m.readTabMetadata(pane, fake, tab)).not.toHaveProperty('unreadable');
  });

  it('a run state that is unknown is unreadable, and no transcript is read for it; an agent that is gone gives nothing', async () => {
    await writeFile(projectTranscript(), '{}\n');
    const { fake, snapshot } = provider(projectTranscript());
    const runState = vi.fn(async () => 'unknown');
    Object.assign(fake, { agentRunState: runState });
    const m = await manager();
    expect(await m.readTabMetadata(pane, fake, tab)).toMatchObject({ jsonlPath: null, unreadable: true });
    runState.mockResolvedValue('not-running');
    expect(await m.readTabMetadata(pane, fake, tab)).not.toHaveProperty('unreadable');
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('a running session whose transcript is unread is unreadable, never a session without one', async () => {
    const { fake, detect } = provider(null);
    detect.mockResolvedValue({ status: 'running', sessionId: SESSION, jsonlPath: null, pid: 1, startedAt: null, cwd: null, unread: 'EIO' } as never);
    expect(await (await manager()).readTabMetadata(pane, fake, tab)).toMatchObject({ unreadable: true });
  });

  it.each(['codex', 'grok'])('a %s store the side cannot list is unreadable: no detect picks another session', async (id) => {
    const { fake, detect } = provider(null);
    Object.assign(fake, { id, readSessionId: () => SESSION });
    const list = vi.spyOn(await sideFiles(), 'list').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    const m = await manager();
    expect(await m.readTabMetadata(pane, fake, tab)).toMatchObject({ unreadable: true });
    expect(detect).not.toHaveBeenCalled();
    list.mockRestore();
    expect(await m.readTabMetadata(pane, fake, tab)).not.toHaveProperty('unreadable');
  });

  it('a remote tab\'s copy is read when it is there, and gives nothing when it is absent', async () => {
    const copy = path.join(mockHome.value, '.purplemux', 'remote-transcripts', 'h', `${SESSION}.jsonl`);
    const { fake, snapshot } = provider(copy);
    const remotePane = { ...pane, host: 'h' };
    expect(await (await manager()).readTabMetadata(remotePane, fake, tab)).toMatchObject({ jsonlPath: null });
    expect(snapshot).not.toHaveBeenCalled();
    await writeFile(copy, '{}\n');
    expect(await (await manager()).readTabMetadata(remotePane, fake, tab)).toMatchObject({ jsonlPath: copy });
    const files = (await import('@/lib/agent-side/local-files')).LOCAL_AGENT_FILES;
    vi.spyOn(files, 'tail').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    expect(await (await manager()).readTabMetadata(remotePane, fake, tab)).toMatchObject({ jsonlPath: null, unreadable: true });
  });
});

describe('a scan and a poll keep the entry of a transcript the side cannot read (#188 r1 (6))', () => {
  const OTHER = '7a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
  const ACTION = { toolName: 'Bash', summary: 'ls' };
  /** The entry's session came from a detect: the layout names none, or `bound`. */
  const setUp = async (panelType: ITab['panelType'] = 'claude-code', bound?: string) => {
    state.tab = { id: 'tab-a', sessionName: TMUX, name: 'agent', order: 0, panelType: 'claude-code', cliState: 'idle' } as unknown as ITab;
    const m = await manager();
    // The agent runs: a pane with none clears the entry for another reason.
    const { getProviderByPanelType } = await import('@/lib/providers');
    const claude = getProviderByPanelType('claude-code')!;
    vi.spyOn(claude, 'agentRunState').mockResolvedValue('running');
    vi.spyOn(claude, 'readSessionId').mockReturnValue(bound ?? null);
    const { getWorkspaces } = await import('@/lib/workspace-store');
    vi.mocked(getWorkspaces).mockResolvedValue({ workspaces: [{ id: 'ws-1', name: 'w', directories: [] }] } as never);
    const { getAllPanesInfo } = await import('@/lib/tmux');
    vi.mocked(getAllPanesInfo).mockResolvedValue(new Map([[TMUX, { pid: 4242, command: 'claude', path: CWD }]]) as never);
    m.tabs.set('tab-a', {
      cliState: 'idle', workspaceId: 'ws-1', tabName: 'agent', tmuxSession: TMUX, panelType,
      agentSessionId: SESSION, jsonlPath: projectTranscript(), lastAssistantMessage: 'the last words', currentAction: ACTION,
    } as unknown as ITabStatusEntry);
    return m;
  };
  const kept = { agentSessionId: SESSION, lastAssistantMessage: 'the last words', currentAction: ACTION };
  const metadata = (over: Record<string, unknown> = {}) => ({ lastAssistantSnippet: null, currentAction: null, jsonlPath: null, ...over });

  it('a scan keeps the old fields when the transcript is unreadable, and takes the absence when it is absent', async () => {
    const m = await setUp();
    const read = vi.spyOn(m, 'readTabMetadata').mockResolvedValue(metadata({ unreadable: true }));
    await m.scanAll();
    expect(m.tabs.get('tab-a')).toMatchObject({ ...kept, jsonlPath: projectTranscript() });
    read.mockResolvedValue(metadata());
    await m.scanAll();
    expect(m.tabs.get('tab-a')).toMatchObject({ agentSessionId: null, jsonlPath: null, lastAssistantMessage: null, currentAction: null });
    await m.shutdown();
  });

  it('a scan keeps a session that has no transcript path', async () => {
    const m = await setUp();
    m.tabs.get('tab-a')!.jsonlPath = null;
    vi.spyOn(m, 'readTabMetadata').mockResolvedValue(metadata({ unreadable: true }));
    await m.scanAll();
    expect(m.tabs.get('tab-a')).toMatchObject({ ...kept, jsonlPath: null });
    await m.shutdown();
  });

  it.each([
    ['of another panel type', 'codex-cli', undefined, null],
    ['of another session than the layout binds', 'claude-code', OTHER, OTHER],
  ] as const)('a scan does not keep the fields %s', async (_name, panelType, bound, sessionId) => {
    const m = await setUp(panelType, bound);
    vi.spyOn(m, 'readTabMetadata').mockResolvedValue(metadata({ unreadable: true }));
    await m.scanAll();
    expect(m.tabs.get('tab-a')).toMatchObject({ agentSessionId: sessionId, jsonlPath: null, lastAssistantMessage: null });
    await m.shutdown();
  });

  it('a poll keeps the session and the transcript when it is unreadable', async () => {
    const m = await setUp();
    const read = vi.spyOn(m, 'readTabMetadata').mockResolvedValue(metadata({ unreadable: true }));
    await m.poll();
    expect(read).toHaveBeenCalled();
    expect(m.tabs.get('tab-a')).toMatchObject({ agentSessionId: SESSION, jsonlPath: projectTranscript() });
    read.mockResolvedValue(metadata());
    await m.poll();
    expect(m.tabs.get('tab-a')).toMatchObject({ agentSessionId: null });
    await m.shutdown();
  });
});

describe('resolveAndWatchJsonl: the transcript of the tab\'s session id in its cwd', () => {
  const setUp = async () => {
    state.tab = {
      id: 'tab-a', sessionName: TMUX, name: 'agent', order: 0, panelType: 'claude-code', claudeSessionId: SESSION,
    } as unknown as ITab;
    state.cwd = CWD;
    const m = await manager();
    m.tabs.set('tab-a', { cliState: 'inactive', workspaceId: 'ws-1', tabName: 'agent', tmuxSession: TMUX, panelType: 'claude-code' });
    scan.detect.mockClear();
    return m;
  };

  it('takes the transcript that is there', async () => {
    await writeFile(projectTranscript(), '{}\n');
    const m = await setUp();
    await m.resolveAndWatchJsonl('tab-a', TMUX);
    expect(m.tabs.get('tab-a')?.jsonlPath).toBe(projectTranscript());
    expect(scan.detect).not.toHaveBeenCalled();
  });

  it('an absent transcript lets the pane detect look', async () => {
    const m = await setUp();
    await m.resolveAndWatchJsonl('tab-a', TMUX);
    expect(scan.detect).toHaveBeenCalledTimes(1);
    expect(m.tabs.get('tab-a')?.jsonlPath).toBeUndefined();
  });

  it('a transcript the side cannot read is unknown: no detect, no path; a later resolve asks again', async () => {
    await writeFile(projectTranscript(), '{}\n');
    const m = await setUp();
    const tail = await refuseTail(projectTranscript());
    await m.resolveAndWatchJsonl('tab-a', TMUX);
    expect(scan.detect).not.toHaveBeenCalled();
    expect(m.tabs.get('tab-a')?.jsonlPath).toBeUndefined();
    tail.mockRestore();
    await m.resolveAndWatchJsonl('tab-a', TMUX);
    expect(m.tabs.get('tab-a')?.jsonlPath).toBe(projectTranscript());
  });
});
