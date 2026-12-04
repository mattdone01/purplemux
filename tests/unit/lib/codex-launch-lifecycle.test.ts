import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { agentSide } from '@/lib/agent-side';
import type { ITab } from '@/types/terminal';

const SESSION_ID = '11111111-1111-4111-8111-111111111111';
const LAUNCHER = '/home/test/.purplemux/codex-launcher.js';

const mocks = vi.hoisted(() => ({
  tab: null as ITab | null,
  findTab: vi.fn(),
  findSession: vi.fn(),
  panePid: vi.fn(),
  children: vi.fn(),
  argv: vi.fn(),
  start: vi.fn(),
  running: vi.fn(),
  modelStatus: vi.fn(),
  beforeMutate: null as (() => void) | null,
  warn: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ trace: () => {}, debug: () => {}, info: () => {}, warn: mocks.warn, error: () => {}, fatal: () => {} }) }));

vi.mock('@/lib/cli-utils', () => ({ findTab: mocks.findTab }));
vi.mock('@/lib/layout-store', () => ({
  mutateTabAtomically: vi.fn(async (
    _workspaceId: string,
    tabId: string,
    mutator: (tab: ITab) => { changed: boolean; value: unknown },
  ) => {
    if (!mocks.tab || mocks.tab.id !== tabId) return { found: false };
    const beforeMutate = mocks.beforeMutate;
    mocks.beforeMutate = null;
    beforeMutate?.();
    const result = mutator(mocks.tab);
    return { found: true, value: result.value, tab: { ...mocks.tab } };
  }),
  parseSessionName: vi.fn(() => ({ wsId: 'ws-test', paneId: 'pane-p', tabId: 'tab-t' })),
}));
vi.mock('@/lib/providers/codex', () => ({
  CODEX_LAUNCHER_SCRIPT: '/home/test/.purplemux/codex-launcher.js',
  codexProvider: {
    isValidSessionId: (value: unknown) => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value),
    readSessionId: (tab: ITab) => tab.agentState?.providerId === 'codex' ? tab.agentState.sessionId : null,
    readJsonlPath: (tab: ITab) => tab.agentState?.providerId === 'codex' ? tab.agentState.jsonlPath : null,
    writeSessionId: (tab: ITab, value: string | null) => {
      tab.agentState = { providerId: 'codex', sessionId: value, jsonlPath: null, summary: null };
    },
    writeJsonlPath: (tab: ITab, value: string | null) => { if (tab.agentState) tab.agentState.jsonlPath = value; },
    writeSummary: (tab: ITab, value: string | null) => { if (tab.agentState) tab.agentState.summary = value; },
  },
}));
vi.mock('@/lib/providers/codex/session-detection', () => ({ findCodexSessionByIdOrFail: mocks.findSession }));
vi.mock('@/lib/tmux', () => ({ getSessionPanePid: mocks.panePid }));
vi.mock('@/lib/process-utils', () => ({
  readChildPids: mocks.children,
  getProcessArgv: mocks.argv,
  getProcessStartTimeMs: mocks.start,
  processState: mocks.running,
}));
vi.mock('@/lib/providers/codex/model-observation', () => ({ getCodexModelStatus: mocks.modelStatus }));

import {
  beginCodexLaunch,
  CODEX_MAX_PROCESS_TREE_NODES,
  claimCodexBootstrap,
  confirmCodexLaunchReceipt,
  markCodexLaunchSubmitted,
  reconcileCodexLaunchTimeout,
  resolveCodexLaunchIntent,
  validateCodexHookGeneration,
  withCodexTargetLock,
  withReplayedCodexHookGeneration,
  withValidatedCodexHookGeneration,
  withValidatedLegacyCodexHook,
} from '@/lib/providers/codex/launch-lifecycle';

const makeTab = (): ITab => ({
  id: 'tab-t',
  sessionName: 'pt-ws-test-pane-p-tab-t',
  name: 'worker',
  order: 0,
  panelType: 'codex-cli',
  agentState: {
    providerId: 'codex',
    sessionId: '22222222-2222-4222-8222-222222222222',
    jsonlPath: '/old/a.jsonl',
    summary: 'old summary',
  },
  lastUserMessage: 'old prompt',
  agentLaunchConfig: { model: 'gpt-6-astra', effort: 'high' },
});

/** A server that tracks no launch in memory for the tab (e.g. since its restart). */
const untracked = () => null;

const installValidProcessTree = (generation: string, resume = true): void => {
  mocks.panePid.mockResolvedValue(10);
  mocks.children.mockImplementation(async (pid: number) => pid === 10 ? [20] : pid === 20 ? [30] : []);
  mocks.argv.mockImplementation(async (pid: number) => pid === 20
    ? ['node', LAUNCHER, '--generation', generation, '--workspace-id', 'ws-test', '--tab-id', 'tab-t', '--session-name', 'pt-ws-test-pane-p-tab-t']
    : pid === 30
      ? ['codex', ...(resume ? ['resume', SESSION_ID] : []), '--model', 'gpt-6-astra', '-c', 'model_reasoning_effort=high']
      : ['bash']);
  mocks.start.mockImplementation(async (pid: number) => pid * 1_000);
  mocks.running.mockResolvedValue('running');
};

describe('Codex managed launch lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.beforeMutate = null;
    mocks.tab = makeTab();
    mocks.findTab.mockImplementation(async () => mocks.tab
      ? { workspaceId: 'ws-test', paneId: 'pane-p', tab: mocks.tab }
      : null);
    mocks.findSession.mockResolvedValue(null);
    mocks.modelStatus.mockResolvedValue({
      expected: { model: 'gpt-6-astra', effort: 'high' },
      observed: null,
      latestTurn: null,
      latestSettings: null,
      scanState: 'complete',
      hasActivity: false,
      status: 'unknown',
      reason: 'awaiting-first-turn',
    });
  });

  it('sets the resume boundary at the rollout size through the agent side; a stat it cannot make leaves no boundary', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pmux-codex-boundary-'));
    try {
      const jsonlPath = path.join(dir, `rollout-${SESSION_ID}.jsonl`);
      await fsp.writeFile(jsonlPath, '{"type":"session_meta"}\n0123456789\n');
      mocks.findSession.mockResolvedValue({ sessionId: SESSION_ID, jsonlPath });
      const files = agentSide().files;
      const stat = vi.spyOn(files, 'stat');
      await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
      expect(stat).toHaveBeenCalledWith(jsonlPath);
      expect(mocks.tab!.codexLaunchRuntime?.pending?.observationBoundary)
        .toEqual({ sessionId: SESSION_ID, jsonlPath, byteOffset: (await fsp.stat(jsonlPath)).size });

      // A path that is no file has no boundary.
      mocks.findSession.mockResolvedValue({ sessionId: SESSION_ID, jsonlPath: dir });
      mocks.tab = makeTab();
      await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
      expect(mocks.tab!.codexLaunchRuntime?.pending?.observationBoundary).toBeNull();
      mocks.findSession.mockResolvedValue({ sessionId: SESSION_ID, jsonlPath });

      // Unknown: no boundary, so the model observation of the resumed launch is unknown, never an old turn's model.
      stat.mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
      mocks.tab = makeTab();
      await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
      expect(mocks.tab!.codexLaunchRuntime?.pending?.observationBoundary).toBeNull();
    } finally {
      vi.restoreAllMocks();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it('a resumed rollout the side cannot look up leaves no boundary, and the launch is still prepared', async () => {
    mocks.findSession.mockRejectedValue(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
    expect(await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID })).toMatchObject({ ok: true, state: 'prepared' });
    expect(mocks.tab!.codexLaunchRuntime?.pending?.observationBoundary).toBeNull();
    expect(mocks.warn).toHaveBeenCalledWith(expect.objectContaining({ code: 'EACCES', resumeSessionId: SESSION_ID }), expect.any(String));
  });

  it('persists an immutable prepared intent before resolving launcher arguments', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
    expect(prepared).toMatchObject({
      ok: true,
      state: 'prepared',
      intent: {
        workspaceId: 'ws-test',
        tabId: 'tab-t',
        sessionName: 'pt-ws-test-pane-p-tab-t',
        resumeSessionId: SESSION_ID,
        launchedConfig: { model: 'gpt-6-astra', effort: 'high' },
      },
    });
    if (!prepared.ok) throw new Error('expected prepared launch');
    mocks.tab!.agentLaunchConfig = { model: 'gpt-5.6-luna', effort: 'medium' };

    expect(await resolveCodexLaunchIntent(
      'ws-test',
      'tab-t',
      prepared.intent.generation,
      prepared.intent.sessionName,
    )).toMatchObject({ launchedConfig: { model: 'gpt-6-astra', effort: 'high' } });
    expect(await resolveCodexLaunchIntent(
      'ws-test',
      'tab-t',
      prepared.intent.generation,
      'wrong-session',
    )).toBeNull();
  });

  it.each(['terminal', 'agent-sessions'] as const)(
    'atomically changes an allowed %s surface when managed begin requests it',
    async (panelType) => {
      mocks.tab!.panelType = panelType;

      const prepared = await beginCodexLaunch('ws-test', 'tab-t', {
        transitionToCodexPanel: true,
      });

      expect(prepared).toMatchObject({ ok: true, state: 'prepared' });
      expect(mocks.tab).toMatchObject({
        panelType: 'codex-cli',
        codexLaunchRuntime: { pending: { phase: 'prepared' } },
      });
    },
  );

  it('rejects managed panel transition from a non-terminal surface', async () => {
    mocks.tab!.panelType = 'web-browser';

    expect(await beginCodexLaunch('ws-test', 'tab-t', {
      transitionToCodexPanel: true,
    })).toEqual({ ok: false, state: 'invalid', reason: 'not-codex-tab' });
    expect(mocks.tab!.panelType).toBe('web-browser');
    expect(mocks.tab!.codexLaunchRuntime).toBeUndefined();
  });

  it('activates only the exact submitted generation and clears stale binding atomically', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation);
    expect(await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation)).toMatchObject({
      ok: true,
      state: 'submitted',
    });

    const confirmed = await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: prepared.intent.generation,
      launcherPid: 20,
      childPid: 30,
    });
    expect(confirmed).toMatchObject({ ok: true, state: 'confirmed' });
    expect(mocks.tab).toMatchObject({
      agentState: { sessionId: SESSION_ID, jsonlPath: null, summary: null },
      lastUserMessage: null,
      codexLaunchRuntime: {
        active: { generation: prepared.intent.generation, bootstrap: 'unused', phase: 'active' },
      },
    });
    expect(mocks.tab!.codexLaunchRuntime?.pending).toBeUndefined();

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: prepared.intent.generation,
      launcherPid: 20,
      childPid: 30,
    })).toMatchObject({ ok: true, state: 'duplicate' });
    expect(mocks.tab!.codexLaunchRuntime?.active?.bootstrap).toBe('unused');
  });

  it('revalidates only the identical held runtime after a transient identity read', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation);
    await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    });
    const active = mocks.tab!.codexLaunchRuntime!.active!;
    active.phase = 'held';
    active.heldReason = 'process-identity-unavailable';
    active.bootstrap = 'consumed';
    mocks.tab!.agentState!.jsonlPath = '/sessions/current.jsonl';
    mocks.tab!.agentState!.summary = 'current summary';
    mocks.tab!.lastUserMessage = 'current prompt';
    const before = JSON.parse(JSON.stringify(mocks.tab)) as ITab;
    mocks.start.mockClear();
    let launcherReads = 0;
    mocks.start.mockImplementation(async (pid: number) => {
      if (pid === 20 && launcherReads++ === 0) return null;
      return pid * 1_000;
    });

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toMatchObject({ ok: true, state: 'revalidated' });
    expect(mocks.start.mock.calls.filter(([pid]) => pid === 20)).toHaveLength(2);
    const expectedActive = { ...before.codexLaunchRuntime!.active! };
    expectedActive.phase = 'active';
    delete expectedActive.heldReason;
    expect(mocks.tab!.agentState).toEqual(before.agentState);
    expect(mocks.tab!.agentLaunchConfig).toEqual(before.agentLaunchConfig);
    expect(mocks.tab!.lastUserMessage).toBe(before.lastUserMessage);
    expect(mocks.tab!.codexLaunchRuntime!.active).toEqual(expectedActive);
    expect(mocks.tab!.codexLaunchRuntime!.active!.heldReason).toBeUndefined();
  });

  it('a persistent identity failure leaves the hold as it is, and a negative identity proof is not retried and replaces it', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    });
    const active = mocks.tab!.codexLaunchRuntime!.active!;
    active.phase = 'held';
    active.heldReason = 'process-identity-unavailable';
    mocks.start.mockClear();
    mocks.start.mockImplementation(async (pid: number) => pid === 20 ? null : pid * 1_000);

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toEqual({ ok: false, state: 'unread', reason: 'process-identity-unavailable' });
    expect(mocks.start.mock.calls.filter(([pid]) => pid === 20)).toHaveLength(5);
    expect(active).toMatchObject({ phase: 'held', heldReason: 'process-identity-unavailable' });

    mocks.start.mockClear();
    mocks.start.mockImplementation(async (pid: number) => pid === 20 ? 99_999 : pid * 1_000);
    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toEqual({ ok: false, state: 'held', reason: 'process-identity-replaced' });
    expect(mocks.start.mock.calls.filter(([pid]) => pid === 20)).toHaveLength(1);
    expect(active).toMatchObject({ phase: 'held', heldReason: 'process-identity-replaced' });
  });

  it('rejects held recovery for wrong identity, pending launch, and non-recoverable holds', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    });
    const active = mocks.tab!.codexLaunchRuntime!.active!;
    active.phase = 'held';
    active.heldReason = 'process-identity-unavailable';

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: 'wrong-generation',
      launcherPid: 20, childPid: 30,
    })).toMatchObject({ ok: false, state: 'stale' });
    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 21, childPid: 30,
    })).toEqual({ ok: false, state: 'stale', reason: 'receipt-process-identity-mismatch' });

    mocks.tab!.codexLaunchRuntime!.pending = {
      generation: 'new-generation', workspaceId: 'ws-test', tabId: 'tab-t',
      sessionName: mocks.tab!.sessionName, resumeSessionId: null, launchedConfig: {},
      observationBoundary: null, priorLauncher: null, priorAgent: null,
      phase: 'prepared', preparedAt: new Date().toISOString(),
    };
    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toMatchObject({ ok: false, state: 'stale' });

    delete mocks.tab!.codexLaunchRuntime!.pending;
    active.heldReason = 'process-lineage-mismatch';
    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toEqual({ ok: false, state: 'held', reason: 'process-lineage-mismatch' });
  });

  it('fails the held-runtime CAS when policy or binding changes during proof', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    });
    const active = mocks.tab!.codexLaunchRuntime!.active!;
    active.phase = 'held';
    active.heldReason = 'process-identity-unavailable';
    mocks.tab!.agentState!.jsonlPath = '/sessions/current.jsonl';
    mocks.beforeMutate = () => {
      mocks.tab!.agentLaunchConfig = { model: 'gpt-5.6-sol', effort: 'high' };
      mocks.tab!.agentState!.jsonlPath = '/sessions/replaced.jsonl';
    };

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toEqual({ ok: false, state: 'stale', reason: 'launch-runtime-changed' });
    expect(active.phase).toBe('held');
  });

  it.each([
    ['launcher argv', 'launcher-identity-mismatch'],
    ['pane lineage', 'process-lineage-mismatch'],
    ['competing process', 'competing-agent-process'],
  ])('keeps recovery held when %s no longer matches', async (failure, reason) => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    });
    const active = mocks.tab!.codexLaunchRuntime!.active!;
    active.phase = 'held';
    active.heldReason = 'process-identity-unavailable';

    if (failure === 'launcher argv') {
      mocks.argv.mockImplementation(async (pid: number) => pid === 20
        ? ['node', LAUNCHER, '--generation', 'wrong-generation']
        : pid === 30
          ? ['codex', '--model', 'gpt-6-astra', '-c', 'model_reasoning_effort=high']
          : ['bash']);
    } else if (failure === 'pane lineage') {
      mocks.children.mockImplementation(async (pid: number) => pid === 10 ? [20] : []);
    } else {
      mocks.children.mockImplementation(async (pid: number) => pid === 10
        ? [20, 40]
        : pid === 20
          ? [30]
          : []);
      mocks.argv.mockImplementation(async (pid: number) => pid === 20
        ? ['node', LAUNCHER, '--generation', prepared.intent.generation, '--workspace-id', 'ws-test', '--tab-id', 'tab-t', '--session-name', 'pt-ws-test-pane-p-tab-t']
        : pid === 30
          ? ['codex', '--model', 'gpt-6-astra', '-c', 'model_reasoning_effort=high']
          : pid === 40 ? ['codex'] : ['bash']);
    }

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toEqual({ ok: false, state: 'held', reason });
    expect(active.phase).toBe('held');
  });

  it('reads the tree once more when one read misses a live child, and still holds a persistent miss', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    // The first read of the pane misses the launcher (a /proc children read racing a thread exit).
    let paneReads = 0;
    mocks.children.mockImplementation(async (pid: number) => {
      if (pid === 10) {
        paneReads += 1;
        return paneReads === 1 ? [] : [20];
      }
      return pid === 20 ? [30] : [];
    });
    await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation);

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toMatchObject({ ok: true, state: 'confirmed' });
    expect(paneReads).toBe(2);

    // A miss on every read is still a hold, after exactly one extra read.
    const again = await beginCodexLaunch('ws-test', 'tab-t');
    if (!again.ok) throw new Error('expected prepared launch');
    installValidProcessTree(again.intent.generation, false);
    paneReads = 0;
    mocks.children.mockImplementation(async (pid: number) => {
      if (pid === 10) {
        paneReads += 1;
        return [];
      }
      return pid === 20 ? [30] : [];
    });
    await markCodexLaunchSubmitted('ws-test', 'tab-t', again.intent.generation);

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test', tabId: 'tab-t', generation: again.intent.generation,
      launcherPid: 20, childPid: 30,
    })).toEqual({ ok: false, state: 'held', reason: 'process-lineage-mismatch' });
    expect(paneReads).toBe(2);
  });

  describe('a process read that failed is "cannot tell" in the proof (S5b2-2d 4c)', () => {
    const receipt = (generation: string) => ({ workspaceId: 'ws-test', tabId: 'tab-t', generation, launcherPid: 20, childPid: 30 });
    const UNREAD = { ok: false, state: 'unread', reason: 'process-identity-unavailable' };
    const submitted = async () => {
      const prepared = await beginCodexLaunch('ws-test', 'tab-t');
      if (!prepared.ok) throw new Error('expected prepared launch');
      installValidProcessTree(prepared.intent.generation, false);
      await markCodexLaunchSubmitted('ws-test', 'tab-t', prepared.intent.generation);
      return prepared.intent.generation;
    };
    /** `pid`'s children cannot be listed for its first `times` reads. */
    const unlisted = (pid: number, times: number) => {
      const reads = new Map<number, number>();
      mocks.children.mockImplementation(async (parent: number) => {
        const count = (reads.get(parent) ?? 0) + 1;
        reads.set(parent, count);
        if (parent === pid && count <= times) return null;
        return parent === 10 ? [20] : parent === 20 ? [30] : [];
      });
    };

    it.each([10, 20, 30])('the children of %i could not be listed once: asked again, and confirmed', async (pid) => {
      const generation = await submitted();
      unlisted(pid, 1);
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toMatchObject({ ok: true, state: 'confirmed' });
    });

    it.each([10, 20, 30])('the children of %i could not be listed at all: unread, the launch stays submitted, and a receipt sent again confirms it', async (pid) => {
      const generation = await submitted();
      unlisted(pid, Infinity);
      const before = structuredClone(mocks.tab);
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual(UNREAD);
      expect(mocks.tab).toEqual(before);
      expect(mocks.tab!.codexLaunchRuntime!.pending!.phase).toBe('submitted');
      unlisted(pid, 0);
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toMatchObject({ ok: true, state: 'confirmed' });
    });

    it('a pane whose pid tmux does not give once is asked again, and confirmed', async () => {
      const generation = await submitted();
      mocks.panePid.mockResolvedValueOnce(null);
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toMatchObject({ ok: true, state: 'confirmed' });
    });

    it.each(['the pane', 'the processes'])('an active generation stays active when %s could not be read', async (what) => {
      const generation = await submitted();
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toMatchObject({ ok: true, state: 'confirmed' });
      if (what === 'the pane') mocks.panePid.mockResolvedValue(null);
      else unlisted(10, Infinity);
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual(UNREAD);
      expect(mocks.tab!.codexLaunchRuntime!.active!.phase).toBe('active');
      mocks.panePid.mockResolvedValue(10);
      unlisted(10, 0);
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toMatchObject({ ok: true, state: 'duplicate' });
    });

    it('a launcher whose direct children alone fail to list is unread too', async () => {
      const generation = await submitted();
      // The walk lists 20 first, then the proof lists it again for the direct child.
      let reads = 0;
      mocks.children.mockImplementation(async (pid: number) => {
        if (pid === 20) return (reads += 1) % 2 === 0 ? null : [30];
        return pid === 10 ? [20] : [];
      });
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual(UNREAD);
    });

    it('an agent whose own children alone fail to list is unread, never an ambiguous tree', async () => {
      const generation = await submitted();
      // One walk of the pane lists the agent's children too (#208 r1 (2)): that list alone fails.
      mocks.children.mockImplementation(async (pid: number) => {
        if (pid === 30) return null;
        return pid === 10 ? [20] : pid === 20 ? [30] : [];
      });
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual(UNREAD);
    });

    it.each(['state', 'start time'])('a prior runtime whose %s cannot be read never counts as gone; one that is gone does', async (what) => {
      const first = await submitted();
      expect(await confirmCodexLaunchReceipt(receipt(first))).toMatchObject({ ok: true });
      // The relaunch runs as 21 and 31; the prior runtime is 20 and 30.
      const relaunch = async (prior: string) => {
        const prepared = await beginCodexLaunch('ws-test', 'tab-t');
        if (!prepared.ok) throw new Error('expected prepared launch');
        const { generation } = prepared.intent;
        installValidProcessTree(generation, false);
        const argv = mocks.argv.getMockImplementation() as (pid: number) => Promise<string[]>;
        mocks.argv.mockImplementation(async (pid: number) => (pid === 21 ? argv(20) : pid === 31 ? argv(30) : ['bash']));
        mocks.children.mockImplementation(async (pid: number) => (pid === 10 ? [21] : pid === 21 ? [31] : []));
        mocks.running.mockImplementation(async (pid: number) => (pid === 20 || pid === 30 ? prior : 'running'));
        const start = mocks.start.getMockImplementation() as (pid: number) => Promise<number | null>;
        mocks.start.mockImplementation(async (pid: number) => (prior === 'running' && (pid === 20 || pid === 30) ? null : start(pid)));
        await markCodexLaunchSubmitted('ws-test', 'tab-t', generation);
        return confirmCodexLaunchReceipt({ ...receipt(generation), launcherPid: 21, childPid: 31 });
      };
      const active = structuredClone(mocks.tab!.codexLaunchRuntime!);
      expect(await relaunch(what === 'state' ? 'unknown' : 'running')).toEqual(UNREAD);
      mocks.tab!.codexLaunchRuntime = active;
      expect(await relaunch('gone')).toMatchObject({ ok: true, state: 'confirmed' });
    });
  });

  describe('a proof that could not be read changes nothing (later_codex_unread_proof)', () => {
    const REASON = 'process-identity-unavailable';
    const UNREAD = { ok: false, reason: REASON };
    const receipt = (generation: string) => ({ workspaceId: 'ws-test', tabId: 'tab-t', generation, launcherPid: 20, childPid: 30 });
    const runtime = () => mocks.tab!.codexLaunchRuntime!.active!;
    const activated = async () => {
      const prepared = await beginCodexLaunch('ws-test', 'tab-t');
      if (!prepared.ok) throw new Error('expected prepared launch');
      const { generation } = prepared.intent;
      installValidProcessTree(generation, false);
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toMatchObject({ ok: true, state: 'confirmed' });
      const work = vi.fn(() => 'applied');
      return {
        generation,
        work,
        live: (inMs?: number) => withValidatedCodexHookGeneration(
          mocks.tab!.sessionName, generation, work, inMs === undefined ? undefined : performance.now() + inMs),
        replay: () => withReplayedCodexHookGeneration(mocks.tab!.sessionName, generation, work, untracked),
      };
    };
    const unreadable = () => mocks.children.mockResolvedValue(null);
    /** The agent is no child of the launcher any more. */
    const wrongProcess = () => mocks.children.mockImplementation(async (pid: number) => (pid === 10 ? [20] : []));
    const heldFor = (heldReason: string) => Object.assign(runtime(), { phase: 'held', heldReason });

    it('five unread proofs of a live hook hold nothing and run nothing; a wrong process after them still holds', async () => {
      const { generation, work, live, replay } = await activated();
      const before = structuredClone(mocks.tab);
      unreadable();
      for (let i = 0; i < 5; i += 1) expect(await live()).toEqual(UNREAD);
      expect(mocks.tab).toEqual(before);
      expect(work).not.toHaveBeenCalled();

      wrongProcess();
      expect(await live()).toEqual({ ok: false, reason: 'process-lineage-mismatch' });
      expect(runtime()).toMatchObject({ phase: 'held', heldReason: 'process-lineage-mismatch' });
      expect(await replay()).toEqual({ ok: false, reason: 'generation-not-active' });
      installValidProcessTree(generation, false);
      expect(await live()).toEqual({ ok: false, reason: 'generation-not-active' });
      expect(work).not.toHaveBeenCalled();
    });

    it('a generation held for an unread proof: a good proof clears it and the hook applies', async () => {
      const { work, live } = await activated();
      heldFor(REASON);
      expect(await live()).toEqual({ ok: true, value: 'applied' });
      expect(runtime().phase).toBe('active');
      expect(runtime()).not.toHaveProperty('heldReason');
      expect(work).toHaveBeenCalledOnce();
    });

    it('a generation held for an unread proof: an unread one leaves it, and a wrong one replaces the reason for good', async () => {
      const { generation, work, live } = await activated();
      heldFor(REASON);
      unreadable();
      expect(await live()).toEqual(UNREAD);
      expect(runtime()).toMatchObject({ phase: 'held', heldReason: REASON });
      wrongProcess();
      expect(await live()).toEqual({ ok: false, reason: 'process-lineage-mismatch' });
      expect(runtime()).toMatchObject({ phase: 'held', heldReason: 'process-lineage-mismatch' });
      installValidProcessTree(generation, false);
      expect(await live()).toEqual({ ok: false, reason: 'generation-not-active' });
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual({ ok: false, state: 'held', reason: 'process-lineage-mismatch' });
      expect(work).not.toHaveBeenCalled();
    });

    it('a hold for a wrong process that lands during a good proof is not cleared, and the hook does not apply', async () => {
      const { work, live } = await activated();
      heldFor(REASON);
      mocks.beforeMutate = () => { runtime().heldReason = 'process-identity-replaced'; };
      expect(await live()).toEqual({ ok: false, reason: 'generation-not-active' });
      expect(runtime()).toMatchObject({ phase: 'held', heldReason: 'process-identity-replaced' });
      expect(work).not.toHaveBeenCalled();
    });

    it('a replay applies on a generation held for an unread proof, reads no process and leaves the hold', async () => {
      const { work, replay } = await activated();
      heldFor(REASON);
      vi.clearAllMocks();
      expect(await replay()).toEqual({ ok: true, value: 'applied' });
      expect(work).toHaveBeenCalledOnce();
      expect(runtime()).toMatchObject({ phase: 'held', heldReason: REASON });
      for (const read of [mocks.panePid, mocks.children, mocks.argv, mocks.start, mocks.running]) expect(read).not.toHaveBeenCalled();
    });

    it('a receipt of an active generation: unread holds nothing, a wrong process holds', async () => {
      const { generation } = await activated();
      unreadable();
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual({ ok: false, state: 'unread', reason: REASON });
      expect(runtime().phase).toBe('active');
      wrongProcess();
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual({ ok: false, state: 'held', reason: 'process-lineage-mismatch' });
      expect(runtime()).toMatchObject({ phase: 'held', heldReason: 'process-lineage-mismatch' });
    });

    it('a receipt of a generation held for an unread proof: a wrong process replaces the reason', async () => {
      const { generation } = await activated();
      heldFor(REASON);
      wrongProcess();
      expect(await confirmCodexLaunchReceipt(receipt(generation))).toEqual({ ok: false, state: 'held', reason: 'process-lineage-mismatch' });
      expect(runtime().heldReason).toBe('process-lineage-mismatch');
    });

    it.each([
      ['after four unread ones', [null, null, null, null, [], [20]]],
      ['that is not counted as an unread one', [null, null, null, [], null, [20]]],
    ])('a wrong tree read %s is read once more before it holds', async (_what, answers) => {
      const { live } = await activated();
      let reads = 0;
      mocks.children.mockImplementation(async (pid: number) => {
        if (pid === 10) reads += 1;
        return pid === 10 ? answers[reads - 1] as number[] | null : pid === 20 ? [30] : [];
      });
      expect(await live()).toEqual({ ok: true, value: 'applied' });
      expect(reads).toBe(6);
    });

    describe('the argv of a process in the pane', () => {
      /** 40 is a second child of the pane: the argv it answers decides. */
      const withNeighbour = (argvOf40: () => Promise<string[] | null>) => {
        mocks.children.mockImplementation(async (pid: number) => (pid === 10 ? [20, 40] : pid === 20 ? [30] : []));
        const argv = mocks.argv.getMockImplementation() as (pid: number) => Promise<string[]>;
        mocks.argv.mockImplementation((pid: number) => (pid === 40 ? argvOf40() : argv(pid)));
      };

      it('that could not be read is unread: it may be a competing agent', async () => {
        const { live } = await activated();
        withNeighbour(async () => null);
        expect(await live()).toEqual(UNREAD);
        expect(runtime().phase).toBe('active');
      });

      it('that is empty (the process ended) is no competitor', async () => {
        const { live } = await activated();
        withNeighbour(async () => []);
        expect(await live()).toEqual({ ok: true, value: 'applied' });
      });

      it.each([
        ['codex', 'competing-agent-process', ['codex']],
        ['a launcher', 'competing-launcher-process', ['node', LAUNCHER]],
      ])('that names %s holds, also when another one could not be read', async (_what, reason, argv) => {
        const { live } = await activated();
        withNeighbour(async () => argv);
        mocks.children.mockImplementation(async (pid: number) => (pid === 10 ? [20, 40, 41] : pid === 20 ? [30] : []));
        const known = mocks.argv.getMockImplementation() as (pid: number) => Promise<string[] | null>;
        mocks.argv.mockImplementation(async (pid: number) => (pid === 41 ? null : known(pid)));
        expect(await live()).toEqual({ ok: false, reason });
        expect(runtime()).toMatchObject({ phase: 'held', heldReason: reason });
      });

      // #208 r1 (1): node (or nodejs) running the launcher script is a launcher; another program given its path is not.
      it.each([[['python3', LAUNCHER]], [['/usr/bin/cat', LAUNCHER]], [['/usr/bin/less', LAUNCHER, '--tab-id', 'tab-t']]])(
        'that only names the launcher\'s path (%j) is no competing launcher', async (argv) => {
          const { live } = await activated();
          withNeighbour(async () => argv);
          expect(await live()).toEqual({ ok: true, value: 'applied' });
          expect(runtime().phase).toBe('active');
        });

      it.each(['node', '/usr/bin/nodejs'])('that is %s running the launcher holds', async (node) => {
        const { live } = await activated();
        withNeighbour(async () => [node, LAUNCHER]);
        expect(await live()).toEqual({ ok: false, reason: 'competing-launcher-process' });
      });

      it('the proven launcher is read once for each proof: a second read that fails is no competing launcher', async () => {
        const { live } = await activated();
        const argv = mocks.argv.getMockImplementation() as (pid: number) => Promise<string[]>;
        let reads = 0;
        mocks.argv.mockImplementation(async (pid: number) => {
          if (pid === 20) reads += 1;
          return pid === 20 && reads > 1 ? null : argv(pid);
        });
        expect(await live()).toEqual({ ok: true, value: 'applied' });
        expect(reads).toBe(1);
      });

      it.each([null, []])('of the launcher itself as %j is unread, never another launcher', async (answer) => {
        const { live } = await activated();
        const argv = mocks.argv.getMockImplementation() as (pid: number) => Promise<string[]>;
        mocks.argv.mockImplementation(async (pid: number) => (pid === 20 ? answer : argv(pid)));
        expect(await live()).toEqual(UNREAD);
        expect(runtime().phase).toBe('active');
      });
    });

    describe('a large pane', () => {
      /** The agent runs `count` processes; the pane then has `count + 2` below it. */
      const agentRuns = (count: number) => {
        const builds = Array.from({ length: count }, (_, i) => 1_000 + i);
        mocks.children.mockImplementation(async (pid: number) => (pid === 10 ? [20] : pid === 20 ? [30] : pid === 30 ? builds : []));
      };

      it.each([129, CODEX_MAX_PROCESS_TREE_NODES - 2])('with %i processes below the agent proves good', async (count) => {
        const { live } = await activated();
        agentRuns(count);
        expect(await live()).toEqual({ ok: true, value: 'applied' });
      });

      it('over the limit cannot be decided: no hold, and it is walked once, not five times', async () => {
        const { live, work } = await activated();
        agentRuns(CODEX_MAX_PROCESS_TREE_NODES - 1);
        mocks.panePid.mockClear();
        expect(await live()).toEqual({ ...UNREAD, cause: 'process-tree-over-limit' });
        expect(runtime().phase).toBe('active');
        expect(mocks.panePid).toHaveBeenCalledOnce();
        expect(work).not.toHaveBeenCalled();
      });

      // #208 r1 (2): the agent's lineage comes from the pane walk's parents, so nothing below the pane is listed twice.
      it('lists each process\'s children once for each proof: the agent\'s lineage needs no second walk', async () => {
        const { live } = await activated();
        agentRuns(300);
        const children = mocks.children.getMockImplementation() as (pid: number) => Promise<number[]>;
        const listed = new Map<number, number>();
        mocks.children.mockImplementation(async (pid: number) => {
          listed.set(pid, (listed.get(pid) ?? 0) + 1);
          return children(pid);
        });
        expect(await live()).toEqual({ ok: true, value: 'applied' });
        // The launcher (20) is listed twice: once in the walk, once for its direct children (agent-not-launcher-child).
        expect([...listed].filter(([pid, n]) => n > (pid === 20 ? 2 : 1))).toEqual([]);
        expect(listed.get(30)).toBe(1);
      });

      it('codex deep below the agent is its own; codex below another child of the pane is a competitor', async () => {
        const { live } = await activated();
        const argv = mocks.argv.getMockImplementation() as (pid: number) => Promise<string[]>;
        mocks.argv.mockImplementation(async (pid: number) => (pid === 33 || pid === 42 ? ['codex'] : argv(pid)));
        // 30 (agent) -> 31 -> 32 -> 33 (codex); 40 -> 41 -> 42 (codex)
        const tree: Record<number, number[]> = { 10: [20, 40], 20: [30], 30: [31], 31: [32], 32: [33], 40: [41], 41: [42] };
        mocks.children.mockImplementation(async (pid: number) => tree[pid] ?? []);
        expect(await live()).toEqual({ ok: false, reason: 'competing-agent-process' });
        mocks.argv.mockImplementation(async (pid: number) => (pid === 33 ? ['codex'] : argv(pid)));
        Object.assign(runtime(), { phase: 'active', heldReason: undefined });
        expect(await live()).toEqual({ ok: true, value: 'applied' });
      });

      it('is walked in batches, not one process at a time', async () => {
        const { live } = await activated();
        agentRuns(200);
        const children = mocks.children.getMockImplementation() as (pid: number) => Promise<number[]>;
        let open = 0;
        let most = 0;
        mocks.children.mockImplementation(async (pid: number) => {
          open += 1;
          most = Math.max(most, open);
          await new Promise((resolve) => setImmediate(resolve));
          open -= 1;
          return children(pid);
        });
        expect(await live()).toEqual({ ok: true, value: 'applied' });
        expect(most).toBe(32);
      });
    });

    describe('the deadline of a live hook', () => {
      const deferred = <T,>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((settle) => { resolve = settle; });
        return { promise, resolve };
      };
      const lockFree = () => withCodexTargetLock('ws-test', 'tab-t', async () => {});

      it('a read that never settles is unread at the deadline; a good proof that comes later applies nothing', async () => {
        const { live, work } = await activated();
        const pane = deferred<number>();
        mocks.panePid.mockReturnValueOnce(pane.promise);
        expect(await live(60)).toEqual(UNREAD);
        pane.resolve(10);
        await lockFree();
        expect(work).not.toHaveBeenCalled();
        expect(runtime().phase).toBe('active');
      });

      it('a wrong process found after the deadline still holds', async () => {
        const { live, work } = await activated();
        const pane = deferred<number>();
        mocks.panePid.mockReturnValueOnce(pane.promise);
        expect(await live(60)).toEqual(UNREAD);
        wrongProcess();
        pane.resolve(10);
        await lockFree();
        expect(runtime()).toMatchObject({ phase: 'held', heldReason: 'process-lineage-mismatch' });
        expect(work).not.toHaveBeenCalled();
      });

      it('a hook that waits for the lock past the deadline is unread, and runs no proof when its turn comes', async () => {
        const { live, work } = await activated();
        const held = deferred<void>();
        const other = withCodexTargetLock('ws-test', 'tab-t', () => held.promise);
        mocks.panePid.mockClear();
        expect(await live(60)).toEqual(UNREAD);
        held.resolve();
        await other;
        await lockFree();
        expect(mocks.panePid).not.toHaveBeenCalled();
        expect(work).not.toHaveBeenCalled();
      });

      // #208 r1 (3)
      it('a hook whose read of the tab ends past the deadline runs no proof', async () => {
        const { live, work } = await activated();
        const found = deferred<unknown>();
        const real = mocks.findTab.getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
        mocks.findTab.mockImplementationOnce(() => found.promise);
        mocks.panePid.mockClear();
        expect(await live(40)).toEqual(UNREAD);
        found.resolve(await real('ws-test', 'tab-t'));
        await lockFree();
        expect(mocks.panePid).not.toHaveBeenCalled();
        expect(work).not.toHaveBeenCalled();
      });

      it('an unread proof is not asked again when one more would end past the deadline', async () => {
        const { live } = await activated();
        // Each attempt takes 60 ms: at 60 ms, 60 + 40 + 60 passes 150, so one attempt only (the old rule allowed a second).
        mocks.panePid.mockClear();
        mocks.panePid.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(null), 60)));
        expect(await live(150)).toEqual(UNREAD);
        await lockFree();
        expect(mocks.panePid).toHaveBeenCalledOnce();
      });

      it('unread proofs are not asked again past the deadline', async () => {
        const { live } = await activated();
        unreadable();
        mocks.panePid.mockClear();
        expect(await live(20)).toEqual(UNREAD);
        await lockFree();
        expect(mocks.panePid).toHaveBeenCalledOnce();
      });

      it('work that has started is answered as applied, however long it takes', async () => {
        const { generation } = await activated();
        const work = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 150));
          return 'applied';
        });
        expect(await withValidatedCodexHookGeneration(mocks.tab!.sessionName, generation, work, performance.now() + 100))
          .toEqual({ ok: true, value: 'applied' });
      });
    });
  });

  it('holds wrapper-only or ambiguous process proof and never binds the resume session', async () => {
    const originalSession = mocks.tab!.agentState!.sessionId;
    const prepared = await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
    if (!prepared.ok) throw new Error('expected prepared launch');
    mocks.panePid.mockResolvedValue(10);
    mocks.children.mockImplementation(async (pid: number) => pid === 10 ? [20] : []);

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: prepared.intent.generation,
      launcherPid: 20,
      childPid: 30,
    })).toMatchObject({ ok: false, state: 'held' });
    expect(mocks.tab!.agentState!.sessionId).toBe(originalSession);
    expect(mocks.tab!.codexLaunchRuntime?.pending?.phase).toBe('held');
  });

  it('rejects a superseded receipt without changing the newer generation', async () => {
    const first = await beginCodexLaunch('ws-test', 'tab-t', { resumeSessionId: SESSION_ID });
    const second = await beginCodexLaunch('ws-test', 'tab-t');
    if (!first.ok || !second.ok) throw new Error('expected prepared launches');

    expect(await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: first.intent.generation,
      launcherPid: 20,
      childPid: 30,
    })).toEqual({ ok: false, state: 'stale', reason: 'launch-generation-not-current' });
    expect(mocks.tab!.codexLaunchRuntime?.pending?.generation).toBe(second.intent.generation);
  });

  it('holds an overdue intent without inferring launch success', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    const preparedAt = Date.parse(mocks.tab!.codexLaunchRuntime!.pending!.preparedAt);

    expect(await reconcileCodexLaunchTimeout('ws-test', 'tab-t', preparedAt + 60_001)).toMatchObject({
      ok: true,
      state: 'held',
    });
    expect(mocks.tab!.codexLaunchRuntime?.active).toBeUndefined();
    expect(mocks.tab!.codexLaunchRuntime?.pending).toMatchObject({
      generation: prepared.intent.generation,
      phase: 'held',
      heldReason: 'launch-submission-timeout',
    });
  });

  it('persists one irreversible bootstrap claim and rejects stale hooks', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: prepared.intent.generation,
      launcherPid: 20,
      childPid: 30,
    });

    expect(await claimCodexBootstrap('ws-test', 'tab-t')).toEqual({
      ok: true,
      generation: prepared.intent.generation,
    });
    expect(await claimCodexBootstrap('ws-test', 'tab-t')).toEqual({
      ok: false,
      reason: 'bootstrap-consumed',
    });
    mocks.tab!.agentLaunchConfig = undefined;
    mocks.tab!.agentLaunchConfig = { model: 'gpt-6-astra', effort: 'high' };
    expect(mocks.tab!.codexLaunchRuntime?.active?.bootstrap).toBe('consumed');

    expect(await validateCodexHookGeneration(mocks.tab!.sessionName, 'stale-generation')).toEqual({
      ok: false,
      reason: 'generation-not-active',
    });
    expect(await validateCodexHookGeneration(
      mocks.tab!.sessionName,
      prepared.intent.generation,
    )).toMatchObject({ ok: true, tabId: 'tab-t' });
  });

  it('a replayed hook applies on the recorded active generation with no process proof, never waits for the tab lock, and never holds (ADR-0020)', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: prepared.intent.generation,
      launcherPid: 20,
      childPid: 30,
    });
    expect(mocks.tab!.codexLaunchRuntime!.active!.phase).toBe('active');
    // The process the spooled event came from has exited since.
    mocks.children.mockImplementation(async (pid: number) => (pid === 10 ? [20] : []));
    vi.clearAllMocks();

    // A live hook of the same tab holds the target lock (28 Sep: each live
    // proof walked the process tree for ~10 s, and the replays queued behind them).
    let releaseLive!: () => void;
    const liveHeld = new Promise<void>((resolve) => { releaseLive = resolve; });
    const live = withCodexTargetLock('ws-test', 'tab-t', () => liveHeld);

    const work = vi.fn(() => 'applied');
    const replay = await withReplayedCodexHookGeneration(mocks.tab!.sessionName, prepared.intent.generation, work, untracked);
    expect(replay).toEqual({ ok: true, value: 'applied' });
    expect(work).toHaveBeenCalledWith({ workspaceId: 'ws-test', tabId: 'tab-t', generation: prepared.intent.generation });
    // No live condition: no tmux query, no process-tree walk, no process check.
    expect(mocks.panePid).not.toHaveBeenCalled();
    expect(mocks.children).not.toHaveBeenCalled();
    expect(mocks.running).not.toHaveBeenCalled();

    // Attribution still decides: another generation, a malformed session, no generation.
    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, 'stale-generation', work, untracked))
      .toEqual({ ok: false, reason: 'generation-not-active' });
    expect(await withReplayedCodexHookGeneration('pt-ws-test-pane-p-tab-other', prepared.intent.generation, work, untracked))
      .toEqual({ ok: false, reason: 'generation-not-active' });
    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, null, work, untracked))
      .toEqual({ ok: false, reason: 'generation-required' });
    expect(work).toHaveBeenCalledTimes(1);
    expect(mocks.tab!.codexLaunchRuntime!.active!.phase).toBe('active');

    releaseLive();
    await live;

    // The live gate still proves the process running now, and holds on a wrong one.
    const livePath = await withValidatedCodexHookGeneration(mocks.tab!.sessionName, prepared.intent.generation, work);
    expect(livePath.ok).toBe(false);
    expect(mocks.tab!.codexLaunchRuntime!.active!.phase).toBe('held');

    // A generation held for a wrong process applies no replay either.
    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, prepared.intent.generation, work, untracked))
      .toEqual({ ok: false, reason: 'generation-not-active' });
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('a replay racing a relaunch applies nothing: the layout read still shows the old generation active, but the tracked launch is pending or newer (ADR-0020)', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: prepared.intent.generation,
      launcherPid: 20,
      childPid: 30,
    });
    const old = prepared.intent.generation;
    // The layout read returns the tab as it was just before the relaunch wrote `pending`.
    expect(mocks.tab!.codexLaunchRuntime!.active!.generation).toBe(old);
    const work = vi.fn(() => 'applied');

    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, old, work,
      () => ({ generation: 'codex-relaunch', phase: 'pending' as const })))
      .toEqual({ ok: false, reason: 'launch-changed' });
    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, old, work,
      () => ({ generation: old, phase: 'pending' as const })))
      .toEqual({ ok: false, reason: 'launch-changed' });
    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, old, work,
      () => ({ generation: 'codex-relaunch', phase: 'active' as const })))
      .toEqual({ ok: false, reason: 'launch-changed' });
    expect(work).not.toHaveBeenCalled();

    // The tracked launch agrees, or none is tracked: the replay applies.
    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, old, work,
      (tabId) => (tabId === 'tab-t' ? { generation: old, phase: 'active' as const } : null)))
      .toEqual({ ok: true, value: 'applied' });
    expect(await withReplayedCodexHookGeneration(mocks.tab!.sessionName, old, work, untracked))
      .toEqual({ ok: true, value: 'applied' });
    expect(work).toHaveBeenCalledTimes(2);
  });

  it('a replay\'s work is synchronous by type: an async work does not type-check (ADR-0020)', () => {
    type TReplayWork = Parameters<typeof withReplayedCodexHookGeneration>[2];
    expectTypeOf<() => { applied: null }>().toExtend<TReplayWork>();
    expectTypeOf<() => string>().toExtend<TReplayWork>();
    expectTypeOf<() => Promise<{ applied: null }>>().not.toExtend<TReplayWork>();
    expectTypeOf<() => PromiseLike<string>>().not.toExtend<TReplayWork>();
  });

  it('does not claim when PATCH changed desired pins after launch', async () => {
    const prepared = await beginCodexLaunch('ws-test', 'tab-t');
    if (!prepared.ok) throw new Error('expected prepared launch');
    installValidProcessTree(prepared.intent.generation, false);
    await confirmCodexLaunchReceipt({
      workspaceId: 'ws-test',
      tabId: 'tab-t',
      generation: prepared.intent.generation,
      launcherPid: 20,
      childPid: 30,
    });
    mocks.tab!.agentLaunchConfig = { model: 'gpt-5.6-luna', effort: 'medium' };

    expect(await claimCodexBootstrap('ws-test', 'tab-t')).toEqual({
      ok: false,
      reason: 'launch-policy-changed',
    });
    expect(mocks.tab!.codexLaunchRuntime?.active?.bootstrap).toBe('unused');
  });

  it('allows a bound matching legacy hook without creating lifecycle state', async () => {
    mocks.tab!.agentState = {
      providerId: 'codex',
      sessionId: SESSION_ID,
      jsonlPath: '/sessions/current.jsonl',
      summary: null,
    };
    mocks.modelStatus.mockResolvedValue({
      expected: { model: 'gpt-6-astra', effort: 'high' },
      observed: {
        model: 'gpt-6-astra',
        effort: 'high',
        source: 'turn_context',
        timestamp: '2026-09-10T10:00:00.000Z',
        sessionId: SESSION_ID,
      },
      latestTurn: null,
      latestSettings: null,
      scanState: 'complete',
      hasActivity: true,
      status: 'match',
      reason: null,
    });
    const applied = vi.fn(() => 'applied');

    expect(await withValidatedLegacyCodexHook(mocks.tab!.sessionName, {
      sessionId: SESSION_ID,
      jsonlPath: '/sessions/current.jsonl',
    }, applied)).toEqual({ ok: true, value: 'applied' });
    expect(applied).toHaveBeenCalledOnce();
    expect(mocks.tab!.codexLaunchRuntime).toBeUndefined();

    mocks.tab!.agentState!.sessionId = null;
    expect(await withValidatedLegacyCodexHook(mocks.tab!.sessionName, {
      sessionId: SESSION_ID,
      jsonlPath: '/sessions/current.jsonl',
    }, applied)).toEqual({ ok: false, reason: 'legacy-session-binding-mismatch' });

    mocks.tab!.agentState!.sessionId = SESSION_ID;
    await beginCodexLaunch('ws-test', 'tab-t');
    expect(await withValidatedLegacyCodexHook(mocks.tab!.sessionName, {
      sessionId: SESSION_ID,
      jsonlPath: '/sessions/current.jsonl',
    }, applied)).toEqual({ ok: false, reason: 'managed-generation-present' });
  });
});
