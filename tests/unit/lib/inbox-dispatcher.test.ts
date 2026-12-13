import { describe, expect, it, vi } from 'vitest';
import { InboxDispatcher, registerInboxPreflight, type IInboxDispatcherDeps } from '@/lib/inbox-dispatcher';
import { awaitsDelivery, CLAIM_STALE_MS, enqueueInState, INBOX_MAX_REFUSALS, lineMayShow, withdrawInState } from '@/lib/inbox-store';
import type { IInboxItem, IInboxState } from '@/types/inbox';
import type { IClientTabStatusEntry } from '@/types/status';
import type { ITab, TPanelType } from '@/types/terminal';
import type { TCliState } from '@/types/timeline';

const T0 = Date.parse('2026-09-26T06:00:00.000Z');
const EMPTY_CLAUDE = 'output\n────────\n❯ \n────────\n';
const TYPED_CLAUDE = 'output\n────────\n❯ half a sentence\n────────\n';

interface IWorld {
  clock: number;
  state: IInboxState;
  cliState: TCliState;
  waiting: boolean;
  pane: string | null;
  panelType: TPanelType;
  tabPresent: boolean;
  gone: boolean | null;
  sessionName: string;
  alive: boolean;
  policy: { ok: boolean; error?: string };
  permission: boolean;
  halted: boolean;
  deliverFails: boolean;
  stranded: boolean;
  turnEndAt: number | null;
  recordFails?: boolean;
  compacting?: boolean;
  unreadShell?: boolean;
  provider?: string;
}

const setup = (overrides: Partial<IWorld> = {}, extra: Partial<IInboxDispatcherDeps> = {}) => {
  const world: IWorld = {
    clock: T0, state: { items: [] }, cliState: 'idle', waiting: false, pane: EMPTY_CLAUDE, panelType: 'claude-code',
    tabPresent: true, gone: true, sessionName: 'pt-ws-1-pane-a-tab-w', alive: true, policy: { ok: true }, permission: false, halted: false, deliverFails: false, stranded: false, turnEndAt: null,
    ...overrides,
  };
  const deliver = vi.fn(async (_session: string, _line: string) => {
    if (world.deliverFails) throw new Error('tmux paste failed');
  });
  const tab = (): ITab => ({ id: 'tab-w', name: 'w', order: 0, sessionName: world.sessionName, panelType: world.panelType });
  const calls: string[] = [];
  const recorded: string[] = [];
  const deps: IInboxDispatcherDeps = {
    now: () => world.clock,
    mutate: async (fn) => {
      const { state, value } = fn(world.state);
      world.state = state;
      return value;
    },
    findTab: async () => { calls.push('findTab'); return world.tabPresent ? tab() : null; },
    tabGone: async () => world.gone,
    hasSession: async () => world.alive,
    status: () => ({
      cliState: world.cliState,
      permissionRequest: world.permission ? { id: 'p' } : null,
      turnEnd: world.turnEndAt === null ? null : { kind: 'turn-marker', at: world.turnEndAt },
      ...(world.unreadShell ? { shellOverUnreadAgent: true } : {}),
      ...(world.compacting ? { compactingSince: world.clock - 1_000 } : {}),
      agentProviderId: world.provider ?? 'claude',
    } as unknown as IClientTabStatusEntry),
    waitingAtPrompt: () => world.waiting,
    halted: () => world.halted,
    capture: async () => { calls.push('capture'); return world.pane; },
    withDispatchLock: async (_ws, _tab, work) => {
      calls.push('lock:enter');
      try {
        return await work(async () => { calls.push('policy'); return world.policy as never; });
      } finally {
        calls.push('lock:exit');
      }
    },
    deliver: async (session: string, line: string) => { calls.push('deliver'); await deliver(session, line); },
    isPending: async () => world.stranded,
    recordDelivered: (item) => { if (world.recordFails) throw new Error('ledger down'); recorded.push(item.id); },
  };
  const dispatcher = new InboxDispatcher({ ...deps, ...extra });
  const enqueue = (dedupeKey = 'k1', resumeId = 'r-abcd12') => {
    const result = enqueueInState(world.state, {
      kind: 'resume', targetWorkspaceId: 'ws-1', targetTabId: 'tab-w', dedupeKey, fields: { resumeId },
    }, world.clock, () => `i-${dedupeKey}`);
    world.state = result.state;
    return result.item;
  };
  const enqueueWatch = (dedupeKey = 'k1', watchId = 'w-abcd12') => {
    const result = enqueueInState(world.state, {
      kind: 'watch', targetWorkspaceId: 'ws-1', targetTabId: 'tab-w', dedupeKey, fields: { watchId, target: 'merge:o/r', notice: 'free' },
    }, world.clock, () => `i-${dedupeKey}`);
    world.state = result.state;
    return result.item;
  };
  const item = (id = 'i-k1') => world.state.items.find((i) => i.id === id)!;
  return { world, dispatcher, deliver, enqueue, enqueueWatch, item, calls, recorded };
};

const LINE = '[purplemux resume r-abcd12] the last turn ended on an API error — continue from where it was cut off';

describe('inbox dispatcher (ADR-0012)', () => {
  it('records each delivered notice in the tab event log once, and only a delivered one (ADR-0035)', async () => {
    const { dispatcher, enqueue, recorded, world } = setup({ cliState: 'busy' });
    enqueue();
    await dispatcher.tick();
    expect(recorded).toEqual([]);
    world.cliState = 'idle';
    await dispatcher.tick();
    await dispatcher.tick();
    expect(recorded).toEqual(['i-k1']);
  });

  it('a log that cannot be written leaves the delivery delivered', async () => {
    const { dispatcher, enqueue, item } = setup({ recordFails: true });
    enqueue();
    await dispatcher.tick();
    expect(item()).toMatchObject({ state: 'delivered' });
  });

  it('delivers the exact rendered line once to an idle agent with an empty composer', async () => {
    const { dispatcher, deliver, enqueue, item } = setup();
    enqueue();
    await dispatcher.tick();
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith('pt-ws-1-pane-a-tab-w', LINE);
    expect(item()).toMatchObject({ state: 'delivered', deliveredAt: T0 });
  });

  it('types nothing into a mid-turn busy agent, then delivers within one tick of it turning idle', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup({ cliState: 'busy' });
    enqueue();
    await dispatcher.tick();
    expect(item()).toMatchObject({ state: 'queued', attempts: 1, lastRefusal: 'composer-not-ready:busy', notBefore: T0 + 10_000 });
    world.clock += 2_000;
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    world.cliState = 'idle';
    world.clock += 2_000; // one tick, far inside the 10 s backoff
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(item().state).toBe('delivered');
  });

  it('waits over a shell whose agent could not be read, with its backoff, then delivers within one tick (#200 r1 (3))', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup({ unreadShell: true });
    enqueue();
    await dispatcher.tick();
    expect(item()).toMatchObject({ state: 'queued', attempts: 1, lastRefusal: 'composer-not-ready:agent-unread' });
    world.clock += 2_000;
    await dispatcher.tick();
    expect(item().attempts).toBe(1);
    world.unreadShell = false;
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('delivers to a WAITING agent (ruling A′-inbox) within one tick of its stop being classified', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup({ cliState: 'busy', waiting: false });
    enqueue();
    await dispatcher.tick();
    expect(item().lastRefusal).toBe('composer-not-ready:busy');
    world.waiting = true; // the stop was classified WAITING; cliState stays busy
    world.clock += 2_000;
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledWith('pt-ws-1-pane-a-tab-w', LINE);
    expect(item().state).toBe('delivered');
  });

  it('types nothing into a busy agent that is not waiting at its prompt (e.g. after a relaunch)', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup({ cliState: 'busy', waiting: false });
    enqueue();
    for (let i = 0; i < 5; i++) {
      world.clock += 300_000;
      await dispatcher.tick();
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(item()).toMatchObject({ state: 'queued', attempts: 5, lastRefusal: 'composer-not-ready:busy' });
  });

  it('types nothing into a composer that holds text, and names the refusal', async () => {
    const { dispatcher, deliver, enqueue, item } = setup({ pane: TYPED_CLAUDE });
    enqueue();
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(item().lastRefusal).toBe('composer-not-empty');
  });

  it('does not early-wake a composer-not-empty refusal: it waits out its backoff', async () => {
    const { world, dispatcher, deliver, enqueue } = setup({ pane: TYPED_CLAUDE });
    enqueue();
    await dispatcher.tick();
    world.pane = EMPTY_CLAUDE;
    world.clock += 2_000;
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    world.clock += 10_000;
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a native permission prompt', { permission: true }, 'native-prompt-active'],
    ['an option list on screen', { pane: 'Do you want to proceed?\n❯ 1. Yes\n  2. No\n' }, 'interactive-prompt-active'],
    ['an unreadable pane', { pane: null }, 'composer-unreadable'],
    ['a dead session', { alive: false }, 'session-not-running'],
    ['a model-policy hold', { policy: { ok: false, error: 'agent-model-mismatch' } }, 'policy:agent-model-mismatch'],
    ['a usage-limit halt (story 26)', { halted: true }, 'usage-limit-halt'],
  ] as Array<[string, Partial<IWorld>, string]>)('refuses %s', async (_label, overrides, reason) => {
    const { dispatcher, deliver, enqueue, item } = setup(overrides);
    enqueue();
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(item()).toMatchObject({ state: 'queued', lastRefusal: reason });
  });

  it('holds after 30 consecutive refusals, then delivers once the tab\'s turn ends', async () => {
    const { world, dispatcher, deliver, enqueueWatch, item, calls } = setup({ cliState: 'busy' });
    enqueueWatch();
    for (let i = 0; i < INBOX_MAX_REFUSALS; i++) {
      await dispatcher.tick();
      world.clock += 300_000;
    }
    expect(item()).toMatchObject({ state: 'held', attempts: 30, heldReason: 'composer-not-ready:busy (30 refusals)' });
    calls.length = 0;
    world.clock = item().lastAttemptAt! + 2_000;
    await dispatcher.tick();
    expect(calls).toEqual([]);
    world.cliState = 'idle';
    world.turnEndAt = world.clock;
    world.clock += 2_000;
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(item()).toMatchObject({ state: 'delivered', deliveredAt: world.clock });
  });

  it('keeps a held resume held: its orchestrator was told, and no preflight guards a late paste (story 26)', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup({ cliState: 'busy' });
    enqueue();
    for (let i = 0; i < INBOX_MAX_REFUSALS; i++) {
      await dispatcher.tick();
      world.clock += 300_000;
    }
    world.cliState = 'idle';
    world.turnEndAt = world.clock;
    world.clock += 3_600_000;
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(item()).toMatchObject({ state: 'held', heldReason: 'composer-not-ready:busy (30 refusals)' });
  });

  it('re-probes a composer-not-empty hold every 5 minutes and delivers it before the notice queued behind it', async () => {
    const { world, dispatcher, deliver, enqueueWatch, item, calls } = setup({ pane: TYPED_CLAUDE });
    enqueueWatch('k1', 'w-first1');
    for (let i = 0; i < INBOX_MAX_REFUSALS; i++) {
      await dispatcher.tick();
      world.clock += 300_000;
    }
    expect(item('i-k1')).toMatchObject({ state: 'held', heldReason: 'composer-not-empty (30 refusals)' });
    enqueueWatch('k2', 'w-second');
    world.pane = EMPTY_CLAUDE;
    world.clock = item('i-k1').lastAttemptAt! + 2_000;
    calls.length = 0;
    await dispatcher.tick();
    expect(calls).toEqual([]);
    world.clock = item('i-k1').lastAttemptAt! + 300_000;
    await dispatcher.tick();
    world.clock += 2_000;
    await dispatcher.tick();
    expect(deliver.mock.calls.map(([, line]) => line.split(' ')[2])).toEqual(['w-first1]', 'w-second]']);
    expect(item('i-k1').state).toBe('delivered');
    expect(item('i-k2').state).toBe('delivered');
  });

  it('keeps a re-probed hold held while its composer still holds a draft, and never re-notifies it', async () => {
    const { world, dispatcher, deliver, enqueueWatch, item } = setup({ pane: TYPED_CLAUDE });
    enqueueWatch();
    for (let i = 0; i < INBOX_MAX_REFUSALS + 2; i++) {
      await dispatcher.tick();
      world.clock += 300_000;
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(item()).toMatchObject({ state: 'held', attempts: 32, heldReason: 'composer-not-empty (32 refusals)' });
  });

  it('never re-probes a hold whose re-probe stranded the paste', async () => {
    const { world, dispatcher, deliver, enqueueWatch, item } = setup({ cliState: 'busy' });
    enqueueWatch();
    for (let i = 0; i < INBOX_MAX_REFUSALS; i++) {
      await dispatcher.tick();
      world.clock += 300_000;
    }
    world.cliState = 'idle';
    world.stranded = true;
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(item()).toMatchObject({ state: 'held', heldReason: 'stranded-in-composer' });
    world.stranded = false;
    world.clock += 3_600_000;
    world.turnEndAt = world.clock;
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it('holds a paste that throws as transport-uncertain and never retries it', async () => {
    const { dispatcher, deliver, enqueue, item } = setup({ deliverFails: true });
    enqueue();
    await dispatcher.tick();
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(item()).toMatchObject({ state: 'held', heldReason: 'transport-uncertain:tmux paste failed' });
  });

  it('holds a line still pending in the composer after the paste as stranded-in-composer', async () => {
    const { dispatcher, deliver, enqueue, item } = setup({ stranded: true });
    enqueue();
    await dispatcher.tick();
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(item()).toMatchObject({ state: 'held', heldReason: 'stranded-in-composer' });
  });

  it('refuses, never drops, a missing tab it cannot confirm gone (an unreadable store is not a close)', async () => {
    const { dispatcher, enqueue, item } = setup({ tabPresent: false, gone: null });
    enqueue();
    await dispatcher.tick();
    expect(item()).toMatchObject({ state: 'queued', lastRefusal: 'target-unresolved', attempts: 1 });
  });

  it('checks, re-finds, applies policy, reads the screen and pastes inside the dispatch lock, in that order', async () => {
    const { dispatcher, enqueue, calls } = setup();
    enqueue();
    await dispatcher.tick();
    expect(calls).toEqual(['findTab', 'lock:enter', 'findTab', 'policy', 'capture', 'deliver', 'lock:exit']);
  });

  it('refuses target-changed when the tab was replaced between the first look and the lock', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup();
    enqueue();
    let looks = 0;
    const original = world.sessionName;
    Object.defineProperty(world, 'sessionName', { get: () => (++looks > 1 ? 'pt-ws-1-pane-a-tab-w2' : original) });
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(item().lastRefusal).toBe('target-changed');
  });

  it('does not paste a notice its owner withdrew while the attempt was under way', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup();
    enqueue();
    const original = world.pane;
    world.pane = null;
    let withdrawn = false;
    Object.defineProperty(world, 'pane', {
      configurable: true,
      get: () => {
        if (!withdrawn) {
          withdrawn = true;
          world.state = { items: world.state.items.map((i) => ({ ...i, state: 'dropped', droppedReason: 'episode-closed' })) };
        }
        return original;
      },
    });
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(item()).toMatchObject({ state: 'dropped', droppedReason: 'episode-closed' });
  });

  it('lets shutdown wait for a delivery in flight to be recorded', async () => {
    const { world, dispatcher, deliver, enqueue } = setup();
    let release!: () => void;
    deliver.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    enqueue();
    const tick = dispatcher.tick();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalled());
    let idle = false;
    const waiting = dispatcher.idle().then(() => { idle = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idle).toBe(false);
    release();
    await Promise.all([tick, waiting]);
    expect(world.state.items[0].state).toBe('delivered');
  });

  it('drops the queue of a tab missing from its layout, and holds a notice for a non-agent tab', async () => {
    const gone = setup({ tabPresent: false });
    gone.enqueue();
    await gone.dispatcher.tick();
    expect(gone.item()).toMatchObject({ state: 'dropped', droppedReason: 'target-tab-closed' });

    const shell = setup({ panelType: 'terminal' });
    shell.enqueue();
    await shell.dispatcher.tick();
    expect(shell.deliver).not.toHaveBeenCalled();
    expect(shell.item()).toMatchObject({ state: 'held', heldReason: 'target-not-agent' });
  });

  it('drops queued and held items when the target tab closes', async () => {
    const { world, dispatcher, enqueue, item } = setup({ deliverFails: true });
    enqueue('k1');
    await dispatcher.tick(); // k1 held
    enqueue('k2', 'r-efgh34');
    const dropped = await dispatcher.dropForTab('ws-1', 'tab-w');
    expect(dropped.map((i) => i.id).sort()).toEqual(['i-k1', 'i-k2']);
    expect(item('i-k1')).toMatchObject({ state: 'dropped', droppedReason: 'target-tab-closed' });
    expect(world.state.items.every((i) => i.state === 'dropped')).toBe(true);
  });

  it('delivers one notice per tab per tick, in order', async () => {
    const { world, dispatcher, deliver, enqueue } = setup();
    enqueue('k1', 'r-first1');
    world.clock += 1;
    enqueue('k2', 'r-second');
    await dispatcher.tick();
    expect(deliver.mock.calls.map(([, line]) => line.split(' ')[2])).toEqual(['r-first1]']);
    await dispatcher.tick();
    expect(deliver.mock.calls.map(([, line]) => line.split(' ')[2])).toEqual(['r-first1]', 'r-second]']);
  });

  it('prunes a terminal item 7 days after its transition on a tick', async () => {
    const { world, dispatcher, enqueue } = setup();
    enqueue();
    await dispatcher.tick();
    world.clock += 7 * 24 * 60 * 60 * 1000;
    await dispatcher.tick();
    expect(world.state.items).toEqual([]);
  });

  it('batches 7-day retention pruning between INBOX_PRUNE_INTERVAL_MS intervals so quiet 2s ticks skip rewrites', async () => {
    const { world, dispatcher, enqueue } = setup();
    enqueue();
    await dispatcher.tick();
    const deliveredAt = world.state.items[0].transitionAt;
    // Tick just before 7d: sets lastPruneAt near 7d - 2s.
    world.clock = deliveredAt + 7 * 24 * 60 * 60 * 1000 - 2_000;
    await dispatcher.tick();
    expect(world.state.items).toHaveLength(1);

    // 4 seconds later the delivered item is past 7d, but within INBOX_PRUNE_INTERVAL_MS: quiet tick defers the rewrite.
    world.clock += 4_000;
    const before = world.state;
    await dispatcher.tick();
    expect(world.state).toBe(before);
    expect(world.state.items).toHaveLength(1);

    // Once 15 minutes pass, the next tick prunes the aged terminal item in a batch.
    world.clock += 15 * 60_000;
    await dispatcher.tick();
    expect(world.state.items).toEqual([]);
  });

  it('never runs two ticks at once', async () => {
    const { world, dispatcher, deliver, enqueue } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    deliver.mockImplementationOnce(async () => { await gate; });
    enqueue();
    const first = dispatcher.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await dispatcher.tick();
    release();
    await first;
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(world.state.items[0].state).toBe('delivered');
  });
});

describe('per-kind paste-time preflight (story 12, consult ruling A′)', () => {
  const MISSION = { answerId: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b', workspaceId: 'ws-1', readyAt: T0 };
  const withMission = () => {
    const env = setup();
    const add = (dedupeKey: string) => {
      const result = enqueueInState(env.world.state, {
        kind: 'mission', targetWorkspaceId: 'ws-1', targetTabId: 'tab-w', dedupeKey, fields: MISSION,
      }, env.world.clock, () => `i-${dedupeKey}`);
      env.world.state = result.state;
    };
    return { ...env, add };
  };

  it('never types a mission notice while no preflight is registered: a refusal inside the bound', async () => {
    const { dispatcher, deliver, add, item } = withMission();
    add('m1');
    await dispatcher.tick();
    expect(deliver).not.toHaveBeenCalled();
    expect(item('i-m1')).toMatchObject({ state: 'queued', attempts: 1, lastRefusal: 'preflight-unregistered' });
  });

  it('runs the preflight inside the lock, after policy and the screen read, immediately before the paste', async () => {
    const { dispatcher, deliver, add, item, calls } = withMission();
    const unregister = registerInboxPreflight('mission', async (candidate) => {
      calls.push(`preflight:${candidate.id}`);
      return { ok: true };
    });
    try {
      add('m1');
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(deliver).toHaveBeenCalledOnce();
    expect(item('i-m1').state).toBe('delivered');
    expect(calls.slice(calls.indexOf('lock:enter'))).toEqual(['lock:enter', 'findTab', 'policy', 'capture', 'preflight:i-m1', 'deliver', 'lock:exit']);
  });

  it('settles a claimed preflight only after the paste outcome is recorded', async () => {
    const { dispatcher, add, item } = withMission();
    let stateAtSettle: string | null = null;
    const unregister = registerInboxPreflight('mission', async () => ({
      ok: true,
      settle: () => { stateAtSettle = item('i-m1').state; },
    }));
    try {
      add('m1');
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(stateAtSettle).toBe('delivered');
  });

  it('types the line the preflight rendered again at paste time in place of the queued one (R2c)', async () => {
    const { dispatcher, deliver, add, item } = withMission();
    const now = '[purplemux mission invented-id] the count read at paste time';
    const unregister = registerInboxPreflight('mission', async () => ({ ok: true, line: now }));
    try {
      add('m1');
      expect(item('i-m1').line).not.toBe(now);
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][1]).toBe(now);
    expect(item('i-m1').state).toBe('delivered');
  });

  it('records the re-rendered line in the tab event log, never the stale queued one (R2c r1)', async () => {
    const logged: IInboxItem[] = [];
    const { world, dispatcher } = setup({}, { recordDelivered: (delivered) => { logged.push(delivered); } });
    const queued = enqueueInState(world.state, {
      kind: 'mission', targetWorkspaceId: 'ws-1', targetTabId: 'tab-w', dedupeKey: 'm1', fields: MISSION,
    }, world.clock, () => 'i-m1');
    world.state = queued.state;
    const now = '[purplemux mission invented-id] the count read at paste time';
    const unregister = registerInboxPreflight('mission', async () => ({ ok: true, line: now }));
    try {
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(logged.map((entry) => [entry.id, entry.line])).toEqual([['i-m1', now]]);
    expect(queued.item.line).not.toBe(now);
  });

  it('drops only the refused item, with the owner\'s reason, and delivers the next one', async () => {
    const { dispatcher, deliver, add, item } = withMission();
    const unregister = registerInboxPreflight('mission', async (candidate) =>
      (candidate.id === 'i-m1' ? { ok: false, reason: 'mission-record-not-waiting' } : { ok: true }));
    try {
      add('m1');
      add('m2');
      await dispatcher.tick();
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'preflight:mission-record-not-waiting' });
    expect(item('i-m2').state).toBe('delivered');
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('a preflight that throws is a refusal, never a paste', async () => {
    const { dispatcher, deliver, add, item } = withMission();
    const unregister = registerInboxPreflight('mission', async () => {
      throw new Error('database locked');
    });
    try {
      add('m1');
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(item('i-m1')).toMatchObject({ state: 'queued', lastRefusal: 'preflight-error:database locked' });
  });

  it('drops a stale note notice when its owner reports that the note is terminal', async () => {
    const env = setup();
    const result = enqueueInState(env.world.state, {
      kind: 'note',
      targetWorkspaceId: 'ws-1',
      targetTabId: 'tab-w',
      dedupeKey: 'note:n-abcd1234:delivered:tab-w',
      fields: { noteId: 'n-abcd1234', fromWorkspaceId: 'ws-2', fromTabId: 'tab-s', sentAt: T0, event: 'delivered' },
    }, env.world.clock, () => 'i-note');
    env.world.state = result.state;
    const unregister = registerInboxPreflight('note', async () => ({ ok: false, reason: 'note-terminal:acked' }));
    try {
      await env.dispatcher.tick();
    } finally {
      unregister();
    }
    expect(env.deliver).not.toHaveBeenCalled();
    expect(env.item('i-note')).toMatchObject({ state: 'dropped', droppedReason: 'preflight:note-terminal:acked' });
  });

  it('kinds without a preflight are unaffected, and unregister only removes its own hook', async () => {
    const { dispatcher, deliver, enqueue } = withMission();
    const first = vi.fn(async () => ({ ok: true as const }));
    const unregisterFirst = registerInboxPreflight('mission', first);
    const unregisterSecond = registerInboxPreflight('mission', first);
    unregisterFirst(); // the same function is still the registered one; removes it
    unregisterSecond();
    enqueue();
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledWith('pt-ws-1-pane-a-tab-w', LINE);
    expect(first).not.toHaveBeenCalled();
  });
});

// G2 fault a, prompt stalls: each delivery attempt's reading of a held screen goes to the held-input watch, which tells
// the seat's lead once past T1 (5 min), not once per retry. These run the inbox and a real watch on one fake clock.
describe('a composer held by a prompt (G2 fault a, through the held-input watch)', () => {
  const FEEDBACK_PANE = 'output\n\n  Feedback draft ready\n  1 to review · 2 to send · 0 to dismiss\n';

  const held = async () => {
    const { HeldInputWatch } = await import('@/lib/held-input-watch');
    const ctx = setup({ pane: FEEDBACK_PANE });
    const lines: string[] = [];
    const watch = new HeldInputWatch({
      now: () => ctx.world.clock,
      leadOf: async () => ({ workspaceId: 'ws-1', tabId: 'tab-orch', tabName: 'orch' }),
      scrumMaster: async () => null,
      route: async (_to, text) => { lines.push(text); return 'typed' as const; },
      push: async () => {},
      stranded: async (seat) => ctx.world.state.items
        .filter((i) => i.targetTabId === seat.tabId && awaitsDelivery(i, ctx.world.clock)).length,
    }, { bootAt: T0 - 60 * 60_000 });
    const dispatcher = new InboxDispatcher({
      ...(ctx.dispatcher as unknown as { deps: IInboxDispatcherDeps }).deps,
      observeComposer: (seat, reading) => watch.observeComposer(seat, reading),
    });
    /** Inbox ticks every 20 s from `from` for `minutes`; the watch ticks with each. */
    const run = async (from: number, minutes: number, each?: (second: number) => void) => {
      for (let second = 0; second <= minutes * 60; second += 20) {
        ctx.world.clock = from + second * 1000;
        each?.(second);
        await dispatcher.tick();
        await watch.tick();
      }
    };
    return { ...ctx, dispatcher, lines, run };
  };

  it('tells the lead once past 5 minutes, with the prompt text and the stranded count, through every retry', async () => {
    const { enqueue, enqueueWatch, lines, deliver, run } = await held();
    enqueue('k1');
    enqueueWatch('k2');
    await run(T0, 30);
    expect(deliver).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('[purplemux held-input] ws-1/tab-w has waited 5 min at a screen that is not an empty composer: "1 to review · 2 to send · 0 to dismiss".');
    expect(lines[0]).toContain('2 lines wait behind it.');
  });

  it('a delivery ends the hold: a later hold is told again', async () => {
    const { world, enqueue, lines, run } = await held();
    enqueue('k1');
    await run(T0, 10);
    expect(lines).toHaveLength(1);
    world.pane = EMPTY_CLAUDE;
    await run(T0 + 11 * 60_000, 30);
    world.pane = FEEDBACK_PANE;
    enqueue('k3', 'r-k3abcd');
    await run(T0 + 50 * 60_000, 10);
    expect(lines).toHaveLength(2);
  });

  // Review r1, item 7: a permission prompt and a needs-input state strand lines as an option list does.
  it.each([
    ['a permission prompt', { permission: true }, 'a permission prompt'],
    ['a question that waits for input', { cliState: 'needs-input' }, 'a question that waits for input'],
  ] as const)('%s is a hold: one line past 5 minutes, with the line on screen', async (_label, state, words) => {
    const { world, enqueue, lines, calls, run } = await held();
    Object.assign(world, state);
    world.pane = 'output\n\n  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n';
    enqueue('k1');
    await run(T0, 30);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`at ${words}: "2. No".`);
    expect(lines[0]).toContain('1 line waits behind it.');
    // The pane is read for the prompt text, since these states refuse before the screen check.
    expect(calls).toContain('capture');
  });

  // Review r2, item 3: a permission prompt that clears is read again at once, so two short prompts a backoff apart are
  // two holds, never one 5-minute hold.
  it('two short permission prompts 5 minutes apart send nothing; the cleared prompt is retried early', async () => {
    const { world, dispatcher, enqueue, lines, item, run } = await held();
    world.pane = EMPTY_CLAUDE;
    enqueue('k1');
    world.permission = true;
    await run(T0, 0);
    expect(item('i-k1')).toMatchObject({ lastRefusal: 'native-prompt-active' });
    // The item has backed off to the longest step (as after earlier refusals): its next turn is 5 minutes away.
    world.state = { items: world.state.items.map((i) => (i.id === 'i-k1' ? { ...i, attempts: 4, notBefore: T0 + 5 * 60_000 } : i)) };
    // The prompt is answered 20 s later; the agent goes on working.
    world.permission = false;
    world.cliState = 'busy';
    await run(T0 + 20_000, 0);
    expect(item('i-k1')).toMatchObject({ lastRefusal: 'composer-not-ready:busy', lastAttemptAt: T0 + 20_000 });
    // Later ticks before the backoff do not wake it again.
    world.clock = T0 + 40_000;
    await dispatcher.tick();
    expect(item('i-k1').lastAttemptAt).toBe(T0 + 20_000);
    // A second short prompt at 5 minutes: a new hold, so nothing is sent; it too clears early.
    world.permission = true;
    world.state = { items: world.state.items.map((i) => (i.id === 'i-k1' ? { ...i, notBefore: T0 + 5 * 60_000 } : i)) };
    await run(T0 + 5 * 60_000, 0);
    world.permission = false;
    await run(T0 + 5 * 60_000 + 20_000, 0);
    expect(lines).toEqual([]);
  });

  it('one permission prompt held past 5 minutes is told once', async () => {
    const { world, enqueue, lines, run } = await held();
    world.permission = true;
    enqueue('k1');
    await run(T0, 12);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('at a permission prompt');
  });

  it('a needs-input state does not end a hold that an option list started', async () => {
    const { world, enqueue, lines, run } = await held();
    enqueue('k1');
    await run(T0, 12, (second) => { world.cliState = second < 120 ? 'idle' : 'needs-input'; });
    expect(lines).toHaveLength(1);
  });

  it('an agent that is only busy sends nothing', async () => {
    const { world, enqueue, lines, run } = await held();
    world.cliState = 'busy';
    enqueue('k1');
    await run(T0, 30);
    expect(lines).toEqual([]);
  });
});

describe('mc-receipts §3: the reminder is typed into a busy Claude tab (busy-admitted mission notices)', () => {
  const REMINDER = { event: 'reminder', answerId: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b', workspaceId: 'ws-1', count: 2, oldestAt: T0 - 300_000 };
  const withReminder = (overrides: Partial<IWorld> = {}, extra: Partial<IInboxDispatcherDeps> = {}, dedupeKey = 'mission:reminder:tab-w') => {
    const env = setup(overrides, extra);
    const result = enqueueInState(env.world.state, {
      kind: 'mission', targetWorkspaceId: 'ws-1', targetTabId: 'tab-w', dedupeKey, fields: REMINDER,
    } as never, env.world.clock, () => 'i-rem');
    env.world.state = result.state;
    return env;
  };
  const run = async (env: ReturnType<typeof withReminder>, ticks = 1) => {
    const unregister = registerInboxPreflight('mission', async () => ({ ok: true }));
    try {
      for (let i = 0; i < ticks; i += 1) await env.dispatcher.tick();
    } finally {
      unregister();
    }
  };

  it('types the reminder into a busy Claude tab with an empty composer', async () => {
    const env = withReminder({ cliState: 'busy' });
    await run(env);
    expect(env.deliver).toHaveBeenCalledOnce();
    expect(env.deliver.mock.calls[0][1]).toMatch(/^\[purplemux mission 3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b\] reminder: 2 owner answers not read or acknowledged, oldest answered at 2026-09-26T05:55:00Z — /);
    expect(env.item('i-rem').state).toBe('delivered');
  });

  it('a busy Codex tab waits: only a Claude composer takes a busy line', async () => {
    const env = withReminder({ cliState: 'busy', panelType: 'codex-cli', provider: 'codex' });
    await run(env);
    expect(env.deliver).not.toHaveBeenCalled();
    expect(env.item('i-rem')).toMatchObject({ state: 'queued', lastRefusal: 'composer-not-ready:busy' });
  });

  it('a permission prompt, a compaction and a usage halt each refuse', async () => {
    const prompt = withReminder({ cliState: 'busy', permission: true });
    await run(prompt);
    const compaction = withReminder({ cliState: 'busy', compacting: true });
    await run(compaction);
    const halt = withReminder({ cliState: 'busy', halted: true });
    await run(halt);
    for (const env of [prompt, compaction, halt]) expect(env.deliver).not.toHaveBeenCalled();
    expect([prompt.item('i-rem').lastRefusal, compaction.item('i-rem').lastRefusal, halt.item('i-rem').lastRefusal])
      .toEqual([expect.stringMatching(/prompt|permission/), 'composer-not-ready:compacting', 'usage-limit-halt']);
  });

  it('half-typed text in the composer refuses: the line is never mixed into the owner\'s or agent\'s typing', async () => {
    const env = withReminder({ cliState: 'busy', pane: TYPED_CLAUDE });
    await run(env);
    expect(env.deliver).not.toHaveBeenCalled();
  });

  it('G2 in block refuses every message, and the reminder still passes: G2 exempts purplemux\'s own notices', async () => {
    const allowGate = vi.fn(async () => ({ ok: false, mode: 'block', reason: 'not-allowed' }) as never);
    const env = withReminder({ cliState: 'busy' }, { allowGate });
    await run(env);
    expect(env.deliver).toHaveBeenCalledOnce();
    expect(allowGate).not.toHaveBeenCalled();
  });

  it('another mission notice (line 3 to the Scrum Master) keeps the notice gate: not typed into a busy tab', async () => {
    const env = withReminder({ cliState: 'busy' }, {}, 'mission:unreceived:3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b');
    await run(env);
    expect(env.deliver).not.toHaveBeenCalled();
  });
});

describe('a notice claimed for its typing (later_notice_claim)', () => {
  const MISSION = { answerId: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b', workspaceId: 'ws-1', readyAt: T0 };
  const addMission = (world: IWorld, dedupeKey = 'm1') => {
    world.state = enqueueInState(world.state, {
      kind: 'mission', targetWorkspaceId: 'ws-1', targetTabId: 'tab-w', dedupeKey, fields: MISSION,
    }, world.clock, () => `i-${dedupeKey}`).state;
  };

  it('claims the notice after its preflight, just before the paste: the preflight sees no claim, the paste sees one', async () => {
    const { world, dispatcher, deliver, item } = setup();
    addMission(world);
    let claimAtPreflight: unknown = 'not read';
    deliver.mockImplementationOnce(async () => {
      expect(item('i-m1')).toMatchObject({ state: 'queued', noticeClaimedAt: T0 });
    });
    const unregister = registerInboxPreflight('mission', async () => {
      claimAtPreflight = item('i-m1').noticeClaimedAt;
      return { ok: true };
    });
    try {
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(claimAtPreflight).toBeUndefined();
    expect(deliver).toHaveBeenCalledOnce();
    expect(item('i-m1')).toMatchObject({ state: 'delivered', noticeClaimedAt: T0 });
  });

  it('a withdraw that lands while the line is typed changes nothing: the notice is recorded delivered (the #181 r1 F1 order)', async () => {
    const { world, dispatcher, deliver, enqueue, item, recorded } = setup();
    enqueue();
    let answered: boolean | null = null;
    deliver.mockImplementationOnce(async () => {
      const next = withdrawInState(world.state, 'i-k1', 'episode-closed', world.clock);
      answered = next !== world.state;
      world.state = next;
    });
    await dispatcher.tick();
    expect(answered).toBe(false);
    expect(item()).toMatchObject({ state: 'delivered', deliveredAt: T0, droppedReason: null });
    expect(recorded).toEqual(['i-k1']);
  });

  it('a withdraw that lands before the claim (during the preflight) types nothing, and the preflight is settled', async () => {
    const { world, dispatcher, deliver, item } = setup();
    addMission(world);
    let settled = false;
    const unregister = registerInboxPreflight('mission', async () => {
      world.state = withdrawInState(world.state, 'i-m1', 'mission-record-not-waiting', world.clock);
      return { ok: true, settle: () => { settled = true; } };
    });
    try {
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(settled).toBe(true);
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'mission-record-not-waiting' });
    expect(item('i-m1')).not.toHaveProperty('noticeClaimedAt');
  });

  it('a preflight refusal or rejection claims nothing: a retry stays typable, a rejection is dropped as before', async () => {
    const { world, dispatcher, deliver, item } = setup();
    addMission(world, 'm1');
    let verdict: { ok: false; retry?: boolean; reason: string } = { ok: false, retry: true, reason: 'bound-agent-unknown:timeout' };
    const unregister = registerInboxPreflight('mission', async () => verdict);
    try {
      await dispatcher.tick();
      expect(item('i-m1')).toMatchObject({ state: 'queued', attempts: 1, lastRefusal: 'preflight:bound-agent-unknown:timeout' });
      expect(item('i-m1')).not.toHaveProperty('noticeClaimedAt');
      verdict = { ok: false, reason: 'binding-tab-changed' };
      world.clock += 60_000;
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'preflight:binding-tab-changed' });
    expect(item('i-m1')).not.toHaveProperty('noticeClaimedAt');
  });

  it('a paste that fails or strands is held with its claim; a later withdraw drops it, and its line is still named as shown', async () => {
    for (const fault of ['deliverFails', 'stranded'] as const) {
      const { world, dispatcher, enqueue, item } = setup({ [fault]: true });
      enqueue();
      await dispatcher.tick();
      const reason = fault === 'stranded' ? 'stranded-in-composer' : 'transport-uncertain:tmux paste failed';
      expect(item(), fault).toMatchObject({ state: 'held', heldReason: reason, noticeClaimedAt: T0 });
      world.state = withdrawInState(world.state, 'i-k1', 'episode-closed', world.clock + 1);
      expect(item(), fault).toMatchObject({ state: 'dropped', droppedReason: 'episode-closed', noticeClaimedAt: T0 });
      expect(lineMayShow(item()), fault).toBe(true);
    }
  });

  it('a refusal recorded after the claim holds the notice transport-uncertain: it is never typed twice', async () => {
    const { world, dispatcher, deliver, enqueue, item } = setup({}, {
      withDispatchLock: async (_ws, _tab, work) => {
        await work(async () => ({ ok: true }) as never);
        throw new Error('lock lost');
      },
    });
    enqueue();
    await dispatcher.tick();
    expect(item()).toMatchObject({ state: 'held', heldReason: 'transport-uncertain:dispatch-error:lock lost', noticeClaimedAt: T0 });
    world.clock += 60 * 60_000;
    await dispatcher.tick();
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('a claim left by a stop calls no preflight: its owner\'s record is never claimed for a line that is not typed', async () => {
    const { world, dispatcher, deliver, item } = setup();
    addMission(world);
    world.state = { items: world.state.items.map((i) => ({ ...i, noticeClaimedAt: T0 })) };
    world.clock += 1_000;
    const preflight = vi.fn(async () => ({ ok: true as const }));
    const unregister = registerInboxPreflight('mission', preflight);
    try {
      await dispatcher.tick();
    } finally {
      unregister();
    }
    expect(preflight).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(item('i-m1')).toMatchObject({ state: 'queued', attempts: 0, noticeClaimedAt: T0 });
  });

  it('a claim left by a stop is never typed: the boot pass holds it, and without the boot pass the sweep does', async () => {
    for (const boot of [true, false]) {
      const { world, dispatcher, deliver, enqueue, item } = setup();
      enqueue();
      world.state = { items: world.state.items.map((i) => ({ ...i, noticeClaimedAt: T0 })) };
      world.clock += 1_000;
      await dispatcher.tick();
      expect(deliver).not.toHaveBeenCalled();
      // Not attempted: no refusal is spent, and the claim stays.
      expect(item()).toMatchObject({ state: 'queued', attempts: 0, lastRefusal: null, noticeClaimedAt: T0 });
      if (boot) {
        expect((await dispatcher.holdClaimed()).map((i) => i.id)).toEqual(['i-k1']);
        expect(item()).toMatchObject({ state: 'held', heldReason: 'transport-uncertain:server-stopped' });
      } else {
        world.clock = T0 + CLAIM_STALE_MS;
        await dispatcher.tick();
        expect(item()).toMatchObject({ state: 'held', heldReason: 'transport-uncertain:outcome-unrecorded' });
      }
      world.clock += 60 * 60_000;
      await dispatcher.tick();
      expect(deliver).not.toHaveBeenCalled();
    }
  });
});
