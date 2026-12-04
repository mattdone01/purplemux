import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentProvider } from '@/lib/providers/types';
import type { ILayoutData } from '@/types/terminal';
import { removeTempHome } from './temp-home';

// later_resume_keys_lock (from #163 r2): the boot pass read the restart flag once, with no lock, before it typed its
// resume line. A whole restart in the pass's shell wait then gave a second launch line. The pass now records the
// count of restarts begun when it reads a target, and sends under the locks the restart holds from its kill to its
// launch, in the restart's order (send gate, mapping read, target lock). The real restart runs here; tmux and the
// launcher are fakes that count what each path did.

const mockHome = vi.hoisted(() => ({ value: '' }));
const fake = vi.hoisted(() => ({
  live: new Set<string>(),
  /** What each path did, in order: `pass launch`, `restart launch`, `kill`, and each lock as it is asked for. */
  events: [] as string[],
  onCreate: null as (() => void) | null,
  /** When set, the boot pass's launch waits for it (the restart's launch never does). */
  passLaunchGate: null as Promise<void> | null,
  /** One-shot: the next call of that tmux read waits for the promise, then the gate is spent. */
  gates: {} as Partial<Record<'hasSessionOrUnreachable' | 'sessionPresence', Promise<void>>>,
  /** The presence read answers what tmux held before its gate, not after. */
  presenceBeforeGate: false,
  /** Each create, with the cwd it was given: the restart's revive passes the tab's, the boot pass none. */
  creates: [] as Array<string | undefined>,
}));
/** The one-shot gate of `read`, if one is set: the first call waits on it and spends it. */
const passGate = async (read: 'hasSessionOrUnreachable' | 'sessionPresence') => {
  const gate = fake.gates[read];
  if (!gate) return;
  delete fake.gates[read];
  fake.events.push(`${read} held`);
  await gate;
};

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', () => ({
  sessionPresence: vi.fn(async (name: string) => {
    const before = fake.live.has(name);
    await passGate('sessionPresence');
    return (fake.presenceBeforeGate ? before : fake.live.has(name)) ? 'present' : 'absent';
  }),
  hasSessionOrUnreachable: vi.fn(async (name: string) => { await passGate('hasSessionOrUnreachable'); return fake.live.has(name); }),
  hasSession: vi.fn(async (name: string) => fake.live.has(name)),
  createSession: vi.fn(async (name: string, _cols: number, _rows: number, cwd?: string) => {
    fake.creates.push(cwd);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const onCreate = fake.onCreate;
    fake.onCreate = null;
    onCreate?.();
    fake.live.add(name);
  }),
  killSession: vi.fn(async (name: string) => {
    fake.events.push('kill');
    fake.live.delete(name);
    return { reaper: 'linux', envMarker: 'present', killed: [], survivors: [], unknown: [] };
  }),
  probeRemoteKit: vi.fn(async () => {}),
  resolveExistingDir: vi.fn(async (cwd?: string) => cwd),
  getPaneCurrentCommand: vi.fn(async () => 'bash'),
  getSessionPanePid: vi.fn(async () => null),
  listSessions: vi.fn(async () => []),
  sendKeys: vi.fn(async () => {}),
  observeTabSessionsStrict: vi.fn(async () => ({ state: 'absent' })),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/agent-launch', () => ({
  // The restart always passes resetAgentSession; the boot pass never does.
  launchAgentInTab: vi.fn(async (_target: unknown, options: { resetAgentSession?: boolean }) => {
    const who = options.resetAgentSession === undefined ? 'pass' : 'restart';
    fake.events.push(`${who} launch`);
    if (who === 'pass' && fake.passLaunchGate) {
      await fake.passLaunchGate;
      fake.events.push('pass launch returned');
    }
    return { kind: 'command', resumed: true };
  }),
  confirmCodexLaunch: vi.fn(),
}));
// Each lock records its name when it is asked for, then runs the real lock.
vi.mock('@/lib/send-proof-gate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/send-proof-gate')>();
  return {
    ...actual,
    withSendProofGate: (workspaceId: string, tabId: string, work: () => Promise<unknown>) => {
      fake.events.push(`gate ${tabId}`);
      return actual.withSendProofGate(workspaceId, tabId, work);
    },
  };
});
vi.mock('@/lib/orchestration-mapping-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/orchestration-mapping-lock')>();
  return {
    ...actual,
    withOrchestrationMappingRead: (workspaceId: string, work: () => Promise<unknown>) => {
      fake.events.push(`read ${workspaceId}`);
      return actual.withOrchestrationMappingRead(workspaceId, work);
    },
    withOrchestrationMappingsRead: (workspaceIds: string[], work: () => Promise<unknown>) => {
      fake.events.push(`reads ${workspaceIds.join(',')}`);
      return actual.withOrchestrationMappingsRead(workspaceIds, work);
    },
  };
});
vi.mock('@/lib/providers/codex/launch-lifecycle', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/providers/codex/launch-lifecycle')>();
  return {
    ...actual,
    withCodexTargetLock: (workspaceId: string, tabId: string, work: () => Promise<unknown>) => {
      fake.events.push(`target ${tabId}`);
      return actual.withCodexTargetLock(workspaceId, tabId, work);
    },
  };
});
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/workspace-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/workspace-store')>()),
  getWorkspaceById: vi.fn(async (id: string) => ({ id, name: 'k', directories: ['/srv/k'] })),
}));
vi.mock('@/lib/status-manager', () => ({
  getStatusManager: () => ({ getTabAgentState: () => null, markAgentLaunch: vi.fn(), markCodexLaunchPending: vi.fn() }),
}));
vi.mock('@/lib/orchestration-runtime', () => ({ observeOrchestrationProcess: vi.fn(async () => ({ state: 'absent' })) }));

const WS = 'ws-k';
const SESSION = `pt-${WS}-pane-a-tab-a`;
const SESSION_ID = '5d1e7c2a-3b4f-4a6e-8c9d-0e1f2a3b4c5d';
const LOCKS = /^(gate|read|reads|target) /;

const layout = (): ILayoutData => ({
  root: {
    type: 'pane',
    id: 'pane-a',
    activeTabId: 'tab-a',
    tabs: [{
      id: 'tab-a', sessionName: SESSION, name: 'agent', order: 0, panelType: 'claude-code', cwd: '/srv/k',
      agentState: { providerId: 'claude', sessionId: SESSION_ID, jsonlPath: null, summary: null },
    }],
  },
  activePaneId: 'pane-a',
  updatedAt: '2026-12-04T00:00:00.000Z',
});

const provider = { id: 'claude', displayName: 'Claude' } as unknown as IAgentProvider;
const target = () => ({ workspaceId: WS, tabId: 'tab-a', tmuxSession: SESSION, sessionId: SESSION_ID, provider, launchOptions: {} });
const restart = async () => {
  const { restartTab } = await import('@/lib/tab-restart');
  return restartTab({ workspaceId: WS, tabId: 'tab-a', clear: false, interrupt: false, by: { kind: 'human', actor: 'owner' } });
};
/** Settles to 'deadlock' if `work` does not settle in time. */
const orDeadlock = <T>(work: Promise<T>): Promise<T | 'deadlock'> => Promise.race([
  work,
  new Promise<'deadlock'>((resolve) => { setTimeout(() => resolve('deadlock'), 2_000).unref?.(); }),
]);
/** A gate and its release. */
const gate = (): { promise: Promise<void>; release: () => void } => {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
};
const launches = () => fake.events.filter((event) => event.endsWith('launch'));
const turns = async (count: number) => {
  for (let turn = 0; turn < count; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
};

describe('the boot pass types its resume line under the restart\'s locks (later_resume_keys_lock)', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    fake.live.clear();
    fake.events.length = 0;
    fake.onCreate = null;
    fake.passLaunchGate = null;
    fake.gates = {};
    fake.presenceBeforeGate = false;
    fake.creates.length = 0;
    for (const key of [
      '__ptTabLifecycle', '__ptSendProofGates', '__ptCodexLaunchLifecycle', '__ptOrchestrationMappingGates', '__ptSessionCreateGates',
      '__ptAutoResumeClaims', '__ptUnknownChain', '__ptTabTokens', '__ptTabTokenLock', '__ptLayoutContentCache', '__ptLayoutLock',
    ]) Reflect.deleteProperty(globalThis, key);
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-resume-keys-'));
    const store = await import('@/lib/layout-store');
    await store.writeLayoutFile(layout(), store.resolveLayoutFile(WS));
  });

  afterEach(async () => {
    await (globalThis as { __ptTabTokenLock?: Promise<void> }).__ptTabTokenLock;
    await removeTempHome(mockHome.value);
  });

  it('a whole restart in the shell wait, after the pass read the session: the restart launches once, the pass not at all', async () => {
    const { executeAutoResume } = await import('@/lib/auto-resume');
    const { isSessionRestarting } = await import('@/lib/tab-lifecycle');
    let restarted: Promise<unknown> = Promise.resolve();
    const order: string[] = [];
    // The pass creates the absent session; the restart starts there and ends inside the pass's shell wait.
    fake.onCreate = () => { restarted = restart().then((answer) => { order.push('restart ended'); return answer; }); };

    expect(await executeAutoResume([target()])).toEqual([]);
    order.push('pass ended');

    expect(await restarted).toMatchObject({ status: 200, body: { resumed: true } });
    // The restart was over before the pass's send: no restart was open for the old flag check to see.
    expect(order).toEqual(['restart ended', 'pass ended']);
    expect(isSessionRestarting(SESSION)).toBe(false);
    expect(fake.events.filter((event) => event.endsWith('launch'))).toEqual(['restart launch']);
  });

  it('a restart that begins while the pass types its line: the restart kills and launches only after the line returns', async () => {
    const { executeAutoResume } = await import('@/lib/auto-resume');
    fake.live.add(SESSION);
    let releaseLaunch = () => {};
    fake.passLaunchGate = new Promise<void>((resolve) => { releaseLaunch = resolve; });

    const pass = executeAutoResume([target()]);
    await vi.waitFor(() => expect(fake.events).toContain('pass launch'));
    const restarted = restart();
    await turns(50);
    // The restart waits on the locks the pass holds: nothing killed yet.
    expect(fake.events).not.toContain('kill');
    releaseLaunch();

    expect(await orDeadlock(Promise.all([pass, restarted]))).toEqual([[], expect.objectContaining({ status: 200 })]);
    expect(fake.events.filter((event) => !LOCKS.test(event))).toEqual(['pass launch', 'pass launch returned', 'kill', 'restart launch']);
  });

  it('a restart holds its locks before its begin event, and the pass reads the count before: the pass waits, then sends nothing', async () => {
    // (#175 r1 (i)) The restart stops at its pre-kill probe (tab-restart.ts, under all three locks, before `restarting`).
    // The pass read the count, found the session, and now waits for the send gate the restart holds. Released, the
    // restart begins (the count moves), kills and launches; the pass then reads the count inside the locks and skips.
    const { executeAutoResume } = await import('@/lib/auto-resume');
    fake.live.add(SESSION);
    const probe = gate();
    fake.gates.hasSessionOrUnreachable = probe.promise;

    const restarted = restart();
    await vi.waitFor(() => expect(fake.events).toContain('hasSessionOrUnreachable held'));
    const pass = executeAutoResume([target()]);
    await vi.waitFor(() => expect(fake.events.filter((event) => event === 'gate tab-a')).toHaveLength(2));
    await turns(20);
    expect(launches()).toEqual([]);
    probe.release();

    expect(await orDeadlock(Promise.all([restarted, pass]))).toEqual([expect.objectContaining({ status: 200 }), []]);
    expect(launches()).toEqual(['restart launch']);
  });

  it('a restart that begins and kills while the pass reads the session: the pass, which read the count first, sends nothing', async () => {
    // (#175 r1 (ii)) The pass reads the count, then waits in its presence read, which answers 'present' (tmux's answer
    // before the gate). The restart begins and kills there, revives the session and launches. The count the pass read
    // before its presence read differs from the count at its send: no line.
    const { executeAutoResume } = await import('@/lib/auto-resume');
    fake.live.add(SESSION);
    const presence = gate();
    fake.gates.sessionPresence = presence.promise;
    fake.presenceBeforeGate = true;

    const pass = executeAutoResume([target()]);
    await vi.waitFor(() => expect(fake.events).toContain('sessionPresence held'));
    const restarted = restart();
    await vi.waitFor(() => expect(fake.events).toContain('kill'));
    presence.release();

    expect(await orDeadlock(Promise.all([restarted, pass]))).toEqual([expect.objectContaining({ status: 200 }), []]);
    expect(launches()).toEqual(['restart launch']);
  });

  it('a restart that kills during the pass\'s presence read: the pass, which reads it absent, leaves the create to the restart', async () => {
    // (#175 r2) The presence read answers 'absent' (the kill came first). The pass checks the restart flag again before
    // its create and skips the target; the restart's revive makes the session in the tab's cwd and launches.
    const { executeAutoResume } = await import('@/lib/auto-resume');
    fake.live.add(SESSION);
    const presence = gate();
    fake.gates.sessionPresence = presence.promise;

    const pass = executeAutoResume([target()]);
    await vi.waitFor(() => expect(fake.events).toContain('sessionPresence held'));
    const restarted = restart();
    await vi.waitFor(() => expect(fake.events).toContain('kill'));
    presence.release();

    expect(await orDeadlock(Promise.all([restarted, pass]))).toEqual([expect.objectContaining({ status: 200 }), []]);
    expect(fake.creates).toEqual(['/srv/k']);
    expect(launches()).toEqual(['restart launch']);
  });

  it('with no restart the pass types its line once (the control)', async () => {
    const { executeAutoResume } = await import('@/lib/auto-resume');
    await executeAutoResume([target()]);
    expect(fake.events.filter((event) => event.endsWith('launch'))).toEqual(['pass launch']);
  });

  it('the pass asks for its send locks in the restart\'s order, and holds no mapping read while it waits for the gate', async () => {
    const { executeAutoResume } = await import('@/lib/auto-resume');
    fake.live.add(SESSION);
    await executeAutoResume([target()]);
    const passLocks = fake.events.slice(fake.events.indexOf(`reads ${WS}`) + 1, fake.events.indexOf('pass launch'));
    fake.events.length = 0;
    await restart();
    const restartLocks = fake.events.slice(0, fake.events.indexOf('kill'));

    expect(passLocks).toEqual(['gate tab-a', `read ${WS}`, 'target tab-a']);
    expect(passLocks).toEqual(restartLocks);
  });

  it('a gate holder that takes a mapping read behind a queued writer, and the pass that waits for its gate: all finish', async () => {
    const { executeAutoResume } = await import('@/lib/auto-resume');
    const { withSendProofGate } = await import('@/lib/send-proof-gate');
    const { withOrchestrationMappingRead, withOrchestrationMappingWrite } = await import('@/lib/orchestration-mapping-lock');
    fake.live.add(SESSION);
    let go = () => {};
    const holderGo = new Promise<void>((resolve) => { go = resolve; });
    // A dispatch to the tab: the gate first, then (later) a mapping read.
    const holder = withSendProofGate(WS, 'tab-a', async () => {
      await holderGo;
      return withOrchestrationMappingRead(WS, async () => 'holder');
    });

    const pass = executeAutoResume([target()]);
    // The pass reached its send and waits on the holder's gate.
    await vi.waitFor(() => expect(fake.events.filter((event) => event === 'gate tab-a')).toHaveLength(2));
    await turns(20);
    const writer = withOrchestrationMappingWrite(WS, async () => 'writer');
    await turns(5);
    go();

    expect(await orDeadlock(Promise.all([holder, writer, pass]))).toEqual(['holder', 'writer', []]);
    expect(fake.events.filter((event) => event.endsWith('launch'))).toEqual(['pass launch']);
  });

  it('under a server reset with a mapping writer waiting on it, the reset pass takes only the target lock and finishes', async () => {
    const { executeAutoResumeUnderReset } = await import('@/lib/auto-resume');
    const { withOrchestrationReset, withOrchestrationMappingWrite } = await import('@/lib/orchestration-mapping-lock');
    fake.live.add(SESSION);
    let writer: Promise<string> = Promise.resolve('');
    const reset = withOrchestrationReset(async () => {
      // A mapping writer holds the workspace's write while it waits for the reset's lease.
      writer = withOrchestrationMappingWrite(WS, async () => 'writer');
      await turns(5);
      fake.events.length = 0;
      return executeAutoResumeUnderReset([target()]);
    });

    expect(await orDeadlock(reset)).toEqual([]);
    expect(await writer).toBe('writer');
    expect(fake.events.filter((event) => LOCKS.test(event))).toEqual(['target tab-a']);
    expect(fake.events.filter((event) => event.endsWith('launch'))).toEqual(['pass launch']);
  });
});
