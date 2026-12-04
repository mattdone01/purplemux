import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentProvider } from '@/lib/providers/types';
import type { ILayoutData } from '@/types/terminal';
import { removeTempHome } from './temp-home';

// later_resume_revive_race (from #152 r1): the boot resume, the revive route and the boot reconcile each read a tab's
// session as absent and then create it, under a read lease only. Driven at once, they made the session twice. Each
// now reads and creates under the session's create gate, so the second one reads the session the first one made.

const mockHome = vi.hoisted(() => ({ value: '' }));
/**
 * A fake tmux. Its presence read is a barrier (N1): the first read answers only when a second path also reads, or when
 * a second path queues on the session's create gate (the gate map's tail changes), so two unguarded paths both read
 * absent, every time, and a guarded pair never waits on the barrier. `onCreate` runs inside a create.
 */
const fake = vi.hoisted(() => ({
  live: new Set<string>(),
  creates: [] as string[],
  /** The cwd of each create: the restart's revive passes the tab's cwd, the boot pass none. */
  createCwds: [] as Array<string | undefined>,
  reads: 0,
  /** The agent launches (resume lines) the code under test made. Counted here, not on an imported mock (N1). */
  launches: 0,
  onCreate: null as (() => void) | null,
}));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', () => {
  const tail = (name: string) => (globalThis as { __ptSessionCreateGates?: Map<string, unknown> }).__ptSessionCreateGates?.get(name);
  /** Both paths arrived: a second read, or a second path queued on the gate. Bounded so a lone path never hangs. */
  const barrier = async (name: string) => {
    fake.reads += 1;
    if (fake.reads > 1) return;
    const queuedBehind = tail(name);
    for (let turn = 0; turn < 2_000 && fake.reads < 2 && tail(name) === queuedBehind; turn += 1) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
  };
  return {
    sessionPresence: vi.fn(async (name: string) => { await barrier(name); return fake.live.has(name) ? 'present' : 'absent'; }),
    hasSessionOrUnreachable: vi.fn(async (name: string) => { await barrier(name); return fake.live.has(name); }),
    hasSession: vi.fn(async (name: string) => fake.live.has(name)),
    createSession: vi.fn(async (name: string, _cols: number, _rows: number, cwd?: string) => {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      fake.onCreate?.();
      fake.creates.push(name);
      fake.createCwds.push(cwd);
      fake.live.add(name);
    }),
    resolveExistingDir: vi.fn(async (cwd?: string) => cwd),
    sendKeys: vi.fn(async () => {}),
    sendTypedText: vi.fn(async () => {}),
    sendBracketedPasteText: vi.fn(async () => {}),
    submitComposer: vi.fn(async () => {}),
    getPaneCurrentCommand: vi.fn(async () => 'bash'),
    getSessionPanePid: vi.fn(async () => null),
    listSessions: vi.fn(async () => []),
    killSession: vi.fn(async () => null),
    assertRemoteHostsAnswer: vi.fn(async () => {}),
    assertLocalSessionsKnown: vi.fn(async () => {}),
    workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
  };
});
vi.mock('@/lib/agent-launch', () => ({
  launchAgentInTab: vi.fn(async () => { fake.launches += 1; return { kind: 'command', resumed: true }; }),
  confirmCodexLaunch: vi.fn(),
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));

const WS = 'ws-race';
const SESSION = 'pt-ws-race-pane-a-tab-a';

const layout = (): ILayoutData => ({
  root: {
    type: 'pane',
    id: 'pane-a',
    activeTabId: 'tab-a',
    tabs: [{ id: 'tab-a', sessionName: SESSION, name: 'agent', order: 0, panelType: 'claude-code', cwd: '/tmp' }],
  },
  activePaneId: 'pane-a',
  updatedAt: '2026-12-04T00:00:00.000Z',
});

const provider = { id: 'claude', displayName: 'Claude' } as unknown as IAgentProvider;
const target = () => ({
  workspaceId: WS, tabId: 'tab-a', tmuxSession: SESSION, sessionId: '3f0c2b1e-7a44-4c1d-9e0f-1a2b3c4d5e6f', provider, launchOptions: {},
});

describe('the boot resume, the revive route and the boot reconcile make a session once (later_resume_revive_race)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    fake.live.clear();
    fake.creates.length = 0;
    fake.createCwds.length = 0;
    fake.reads = 0;
    fake.launches = 0;
    fake.onCreate = null;
    Reflect.deleteProperty(globalThis, '__ptSessionCreateGates');
    Reflect.deleteProperty(globalThis, '__ptAutoResumeClaims');
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-resume-revive-'));
    const store = await import('@/lib/layout-store');
    await store.writeLayoutFile(layout(), store.resolveLayoutFile(WS));
  });

  afterEach(async () => {
    const { emitTabRestart } = await import('@/lib/tab-lifecycle');
    emitTabRestart({ workspaceId: WS, tabId: 'tab-a', sessionName: SESSION, restartId: 'restart-1', phase: 'restarted' });
    await removeTempHome(mockHome.value);
  });

  const openRestart = async () => {
    const { emitTabRestart } = await import('@/lib/tab-lifecycle');
    emitTabRestart({ workspaceId: WS, tabId: 'tab-a', sessionName: SESSION, restartId: 'restart-1', phase: 'restarting' });
  };

  it('a restart between its kill and its revive while the boot pass runs: the pass skips, the revive creates once (#163 r1 L1)', async () => {
    const [{ executeAutoResume }, store] = await Promise.all([import('@/lib/auto-resume'), import('@/lib/layout-store')]);
    await openRestart();

    const [unknown, revived] = await Promise.all([
      executeAutoResume([target()]),
      store.restartTabSessionUnguarded(WS, 'pane-a', 'tab-a'),
    ]);

    // The restart's revive made it, in the tab's cwd; the boot pass would make it with none (#163 r1 L1).
    expect(fake.creates).toEqual([SESSION]);
    expect(fake.createCwds).toEqual(['/tmp']);
    expect(revived.found).toBe(true);
    expect(unknown).toEqual([]);
    expect(fake.launches).toBe(0);
  });

  it('a restart that opens after the boot pass made the session: the pass types no resume line (#163 r1 L1)', async () => {
    const [{ executeAutoResume }, { emitTabRestart }] = await Promise.all([import('@/lib/auto-resume'), import('@/lib/tab-lifecycle')]);
    fake.onCreate = () => {
      emitTabRestart({ workspaceId: WS, tabId: 'tab-a', sessionName: SESSION, restartId: 'restart-1', phase: 'restarting' });
    };

    expect(await executeAutoResume([target()])).toEqual([]);
    expect(fake.creates).toEqual([SESSION]);
    expect(fake.launches).toBe(0);
  });

  it('with no restart open the boot pass types its resume line (the control)', async () => {
    const { executeAutoResume } = await import('@/lib/auto-resume');
    await executeAutoResume([target()]);
    expect(fake.creates).toEqual([SESSION]);
    expect(fake.launches).toBe(1);
  });

  it('the boot reconcile leaves a restarting session to its restart: no create (#163 r1 L1)', async () => {
    const store = await import('@/lib/layout-store');
    await openRestart();
    expect(await store.crossCheckLayout(layout(), [], WS, '/tmp')).toBe(false);
    expect(fake.creates).toEqual([]);
  });

  it('the boot resume and the revive route, driven at once, create the session once', async () => {
    const [{ executeAutoResume }, store] = await Promise.all([import('@/lib/auto-resume'), import('@/lib/layout-store')]);

    const [unknown, revived] = await Promise.all([
      executeAutoResume([target()]),
      store.restartTabSessionUnguarded(WS, 'pane-a', 'tab-a'),
    ]);

    expect(fake.creates).toEqual([SESSION]);
    expect(unknown).toEqual([]);
    expect(revived.found).toBe(true);
    expect(fake.launches).toBe(1);
  });

  it('the revive route first, then the boot resume, still at once: one create', async () => {
    const [{ executeAutoResume }, store] = await Promise.all([import('@/lib/auto-resume'), import('@/lib/layout-store')]);

    await Promise.all([
      store.restartTabSessionUnguarded(WS, 'pane-a', 'tab-a'),
      executeAutoResume([target()]),
    ]);

    expect(fake.creates).toEqual([SESSION]);
  });

  it('the boot reconcile (crossCheckLayout, from a list read before) and the revive route at once: one create', async () => {
    const store = await import('@/lib/layout-store');

    const [changed] = await Promise.all([
      store.crossCheckLayout(layout(), [], WS, '/tmp'),
      store.restartTabSessionUnguarded(WS, 'pane-a', 'tab-a'),
    ]);

    expect(fake.creates).toEqual([SESSION]);
    expect(typeof changed).toBe('boolean');
  });

  it('the boot reconcile reads the presence again: a session made since its list read is not made twice', async () => {
    const store = await import('@/lib/layout-store');
    fake.live.add(SESSION);
    expect(await store.crossCheckLayout(layout(), [], WS, '/tmp')).toBe(false);
    expect(fake.creates).toEqual([]);
  });
});

describe('withSessionCreateGate', () => {
  beforeEach(() => { Reflect.deleteProperty(globalThis, '__ptSessionCreateGates'); });

  it('runs the works for one session one at a time, in arrival order', async () => {
    const { withSessionCreateGate } = await import('@/lib/session-create-gate');
    const order: string[] = [];
    const work = (id: string) => withSessionCreateGate('s-1', async () => {
      order.push(`start ${id}`);
      await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
      order.push(`end ${id}`);
    });
    await Promise.all([work('a'), work('b'), work('c')]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  });

  it('runs the works for two sessions at once', async () => {
    const { withSessionCreateGate } = await import('@/lib/session-create-gate');
    const order: string[] = [];
    let releaseA!: () => void;
    const a = withSessionCreateGate('s-a', async () => {
      order.push('start a');
      await new Promise<void>((resolve) => { releaseA = resolve; });
      order.push('end a');
    });
    await vi.waitFor(() => expect(order).toEqual(['start a']));
    await withSessionCreateGate('s-b', async () => { order.push('b'); });
    releaseA();
    await a;
    expect(order).toEqual(['start a', 'b', 'end a']);
  });

  it('a work that throws releases the gate, and the gate keeps no entry once idle', async () => {
    const { withSessionCreateGate } = await import('@/lib/session-create-gate');
    await expect(withSessionCreateGate('s-1', async () => { throw new Error('tmux failed'); })).rejects.toThrow('tmux failed');
    expect(await withSessionCreateGate('s-1', async () => 'next')).toBe('next');
    const gates = (globalThis as { __ptSessionCreateGates?: Map<string, unknown> }).__ptSessionCreateGates;
    expect(gates?.size ?? 0).toBe(0);
  });
});
