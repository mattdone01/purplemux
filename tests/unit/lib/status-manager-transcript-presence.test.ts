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
  getChildPids: vi.fn(async () => []),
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
    isAgentRunning: async () => true,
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
    expect(await (await manager()).readTabMetadata(pane, fake, tab)).toMatchObject({ jsonlPath: null, lastAssistantSnippet: null });
    expect(snapshot).not.toHaveBeenCalled();
    expect(detect).not.toHaveBeenCalled();
  });

  it('a remote tab\'s copy is read when it is there, and gives nothing when it is absent', async () => {
    const copy = path.join(mockHome.value, '.purplemux', 'remote-transcripts', 'h', `${SESSION}.jsonl`);
    const { fake, snapshot } = provider(copy);
    const remotePane = { ...pane, host: 'h' };
    expect(await (await manager()).readTabMetadata(remotePane, fake, tab)).toMatchObject({ jsonlPath: null });
    expect(snapshot).not.toHaveBeenCalled();
    await writeFile(copy, '{}\n');
    expect(await (await manager()).readTabMetadata(remotePane, fake, tab)).toMatchObject({ jsonlPath: copy });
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
