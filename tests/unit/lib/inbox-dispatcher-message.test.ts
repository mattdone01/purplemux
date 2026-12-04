import { describe, expect, it, vi } from 'vitest';
import { InboxDispatcher, registerInboxPreflight, type IInboxDispatcherDeps } from '@/lib/inbox-dispatcher';
import { MESSAGE_TTL_DEFAULT_MS, claimMessageInState, deliveryOf, enqueueMessageInState } from '@/lib/inbox-messages';
import { enqueueInState } from '@/lib/inbox-store';
import type { IInboxState } from '@/types/inbox';
import type { IClientTabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';
import type { TCliState } from '@/types/timeline';

// ADR-0050: the dispatcher types a queued `message` into a busy Claude tab at an empty composer.

const T0 = Date.parse('2026-11-20T01:00:00.000Z');
const EMPTY_CLAUDE = 'output\n────────\n❯ \n────────\n';
const TYPED_CLAUDE = 'output\n────────\n❯ half a sentence\n────────\n';
const SESSION = 'pt-ws-A-pane-a-tab-1';

interface IWorld {
  clock: number;
  state: IInboxState;
  cliState: TCliState;
  pane: string | null;
  sessionName: string;
  tabPresent: boolean;
  gone: boolean | null;
  alive: boolean;
  policy: { ok: boolean; error?: string };
  permission: boolean;
  startupPrompt: boolean;
  compacting: boolean;
  halted: boolean;
  unreadShell: boolean;
  /** How many reads of the composer still show the typed text after the paste. */
  pendingReads: number;
  queueOn: boolean;
}

const setup = (overrides: Partial<IWorld> = {}) => {
  const world: IWorld = {
    clock: T0, state: { items: [] }, cliState: 'busy', pane: EMPTY_CLAUDE, sessionName: SESSION, tabPresent: true, gone: true,
    alive: true, policy: { ok: true }, permission: false, startupPrompt: false, compacting: false, halted: false, unreadShell: false, pendingReads: 0,
    queueOn: true, ...overrides,
  };
  const typed: string[] = [];
  const enters: string[] = [];
  const recorded: string[] = [];
  const deps: IInboxDispatcherDeps = {
    now: () => world.clock,
    mutate: async (fn) => {
      const { state, value } = fn(world.state);
      world.state = state;
      return value;
    },
    findTab: async (): Promise<ITab | null> => (world.tabPresent ? { id: 'tab-1', name: 'w', order: 0, sessionName: world.sessionName, panelType: 'claude-code' } : null),
    tabGone: async () => world.gone,
    hasSession: async () => world.alive,
    status: () => ({
      cliState: world.cliState,
      permissionRequest: world.permission ? { id: 'p' } : null,
      startupPrompt: world.startupPrompt ? { kind: 'folder-trust', since: T0 } : null,
      compactingSince: world.compacting ? T0 : null,
      turnEnd: null,
      ...(world.unreadShell ? { shellOverUnreadAgent: true } : {}),
    } as unknown as IClientTabStatusEntry),
    waitingAtPrompt: () => false,
    halted: () => world.halted,
    capture: async () => world.pane,
    withDispatchLock: async (_ws, _tab, work) => work(async () => world.policy as never),
    deliver: async (_session, text) => { typed.push(text); },
    isPending: async () => {
      if (world.pendingReads <= 0) return false;
      world.pendingReads--;
      return true;
    },
    pressEnter: async (session) => { enters.push(session); },
    recordDelivered: (item) => { recorded.push(item.id); },
    messageQueueEnabled: async () => world.queueOn,
  };
  const dispatcher = new InboxDispatcher(deps);
  const enqueue = (id: string, overrides: Record<string, unknown> = {}) => {
    world.state = enqueueMessageInState(world.state, {
      id, targetWorkspaceId: 'ws-A', targetTabId: 'tab-1', targetSessionName: SESSION, fromWorkspaceId: 'ws-A', fromTabId: 'tab-2',
      body: `please rebase ${id}`, supersedeKey: null, ttlMs: MESSAGE_TTL_DEFAULT_MS, ...overrides,
    }, world.clock).state;
  };
  const item = (id: string) => world.state.items.find((i) => i.id === id)!;
  return { world, dispatcher, typed, enters, recorded, enqueue, item };
};

describe('inbox dispatcher: the kind message (ADR-0050)', () => {
  it('waits over a shell whose agent could not be read, with its backoff, and is typed once it reads (#200 r1 (3))', async () => {
    const { world, dispatcher, typed, enqueue, item } = setup({ cliState: 'idle', unreadShell: true });
    enqueue('i-m1');
    await dispatcher.tick();
    expect(item('i-m1')).toMatchObject({ state: 'queued', lastRefusal: 'composer-not-ready:agent-unread' });
    const attempted = item('i-m1').lastAttemptAt;
    world.clock += 1_000;
    await dispatcher.tick();
    expect(item('i-m1').lastAttemptAt).toBe(attempted);
    expect(typed).toEqual([]);
    world.unreadShell = false;
    await dispatcher.tick();
    expect(typed).toHaveLength(1);
  });

  it('message-typed-busy-empty-composer: types the header line and the body, unchanged, into a busy tab at an empty composer', async () => {
    const { dispatcher, typed, enqueue, item, recorded } = setup({ cliState: 'busy' });
    enqueue('i-m1');
    await dispatcher.tick();
    expect(typed).toEqual(['[purplemux message i-m1 from ws-A/tab-2, queued 2026-11-20T01:00:00Z]\nplease rebase i-m1']);
    expect(item('i-m1')).toMatchObject({ state: 'delivered' });
    expect(deliveryOf(item('i-m1'))).toBe('delivered');
    expect(recorded).toEqual(['i-m1']);
  });

  it.each<TCliState>(['idle', 'ready-for-review'])('types into a %s tab at an empty composer', async (cliState) => {
    const { dispatcher, typed, enqueue } = setup({ cliState });
    enqueue('i-m1');
    await dispatcher.tick();
    expect(typed).toHaveLength(1);
  });

  it.each([
    ['needs-input', { cliState: 'needs-input' as TCliState }],
    ['a permission prompt', { permission: true }],
    ['a startup prompt', { cliState: 'startup-prompt' as TCliState, startupPrompt: true }],
    ['a compaction', { compacting: true }],
    ['a usage-limit halt', { halted: true }],
    ['a composer that holds text', { pane: TYPED_CLAUDE }],
    ['an unreadable pane', { pane: null }],
    ['an inactive agent', { cliState: 'inactive' as TCliState }],
  ])('types nothing on %s, and the item stays queued', async (_label, overrides) => {
    const { dispatcher, typed, enqueue, item } = setup(overrides as Partial<IWorld>);
    enqueue('i-m1');
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'queued', attempts: 1 });
  });

  it('presses Enter once more when the text is still in the composer, and is delivered when it then leaves', async () => {
    const { dispatcher, enters, enqueue, item } = setup({ pendingReads: 1 });
    enqueue('i-m1');
    await dispatcher.tick();
    expect(enters).toEqual([SESSION]);
    expect(item('i-m1').state).toBe('delivered');
  });

  it('holds stranded-in-composer when the text is still there after the second Enter, and never types it again', async () => {
    const { dispatcher, typed, enters, enqueue, item, world } = setup({ pendingReads: 2 });
    enqueue('i-m1');
    await dispatcher.tick();
    expect(enters).toHaveLength(1);
    expect(item('i-m1')).toMatchObject({ state: 'held', heldReason: 'stranded-in-composer' });
    world.clock += 60 * 60_000;
    await dispatcher.tick();
    expect(typed).toHaveLength(1);
  });

  it('message-workspace-recheck: a stored item whose workspaces differ is refused before the paste and never typed', async () => {
    const { dispatcher, typed, enqueue, item, world } = setup();
    enqueue('i-m1');
    world.state = { items: world.state.items.map((i) => ({ ...i, message: { ...i.message!, fromWorkspaceId: 'ws-B' } })) };
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'workspace-mismatch' });
    expect(deliveryOf(item('i-m1'))).toBe('refused');
  });

  it('message-claim-once: two ticks that race the same item paste it once', async () => {
    const { dispatcher, typed, enqueue, world } = setup();
    enqueue('i-m1');
    const second = new InboxDispatcher({
      ...((dispatcher as unknown as { deps: IInboxDispatcherDeps }).deps),
    });
    await Promise.all([dispatcher.tick(), second.tick()]);
    expect(typed).toHaveLength(1);
    expect(world.state.items[0].state).toBe('delivered');
  });

  it('a claimed item is not typed by a tick that picked it before the claim', async () => {
    const { dispatcher, typed, enqueue, world, item } = setup();
    enqueue('i-m1');
    world.state = claimMessageInState(world.state, 'i-m1', T0).state;
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1').state).toBe('queued');
  });

  it('message-fifo-per-target: the second message waits for the first and is typed after it', async () => {
    const { dispatcher, typed, enqueue, world } = setup({ pane: TYPED_CLAUDE });
    enqueue('i-first');
    world.clock += 1;
    enqueue('i-second');
    await dispatcher.tick();
    expect(typed).toEqual([]);
    world.pane = EMPTY_CLAUDE;
    world.clock += 15_000;
    await dispatcher.tick();
    await dispatcher.tick();
    expect(typed.map((t) => t.split(' ')[2])).toEqual(['i-first', 'i-second']);
  });

  it('message-target-changed-refused: a replaced tmux session refuses the item target-changed, never typed', async () => {
    const { dispatcher, typed, enqueue, item, world } = setup();
    enqueue('i-m1');
    world.sessionName = 'pt-ws-A-pane-a-tab-1-new';
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'target-changed' });
    expect(deliveryOf(item('i-m1'))).toBe('refused');
  });

  it('a policy refusal is final: the item is refused policy and never typed', async () => {
    const { dispatcher, typed, enqueue, item } = setup({ policy: { ok: false, error: 'model-mismatch' } });
    enqueue('i-m1');
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'policy:model-mismatch' });
  });

  it('message-session-dead-expires: an exited agent in an open tab keeps the item queued with backoff, then it expires', async () => {
    const { dispatcher, typed, enqueue, item, world } = setup({ alive: false });
    enqueue('i-m1', { ttlMs: 10 * 60_000 });
    await dispatcher.tick();
    expect(item('i-m1')).toMatchObject({ state: 'queued', lastRefusal: 'session-not-running' });
    world.clock += 10 * 60_000;
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'expired' });
    expect(deliveryOf(item('i-m1'))).toBe('expired');
  });

  it('tab-closed-drops-messages: the live close and the boot pass refuse the items target-tab-closed', async () => {
    const live = setup();
    live.enqueue('i-m1');
    await live.dispatcher.dropForTab('ws-A', 'tab-1');
    expect(live.item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'target-tab-closed' });

    const boot = setup();
    boot.enqueue('i-m2');
    await boot.dispatcher.dropGoneTargets(() => true);
    expect(boot.item('i-m2')).toMatchObject({ state: 'dropped', droppedReason: 'target-tab-closed' });

    const missing = setup({ tabPresent: false, gone: true });
    missing.enqueue('i-m3');
    await missing.dispatcher.tick();
    expect(missing.item('i-m3')).toMatchObject({ state: 'dropped', droppedReason: 'target-tab-closed' });
  });

  it('message-crash-after-claim-held: the boot pass holds a claimed item transport-uncertain', async () => {
    const { dispatcher, enqueue, item, world, typed } = setup();
    enqueue('i-m1');
    world.state = claimMessageInState(world.state, 'i-m1', T0).state;
    await dispatcher.holdClaimed();
    expect(item('i-m1')).toMatchObject({ state: 'held', heldReason: 'transport-uncertain:server-stopped' });
    await dispatcher.tick();
    expect(typed).toEqual([]);
  });

  it('a paste that throws holds the item transport-uncertain', async () => {
    const { dispatcher, enqueue, item } = setup();
    (dispatcher as unknown as { deps: IInboxDispatcherDeps }).deps.deliver = async () => { throw new Error('tmux gone'); };
    enqueue('i-m1');
    await dispatcher.tick();
    expect(item('i-m1').state).toBe('held');
    expect(item('i-m1').heldReason).toMatch(/^transport-uncertain:/);
  });

  it('switch-off-refuses-queued: with tab-send.queue off, the next tick refuses each queued message queue-off and types nothing', async () => {
    const { dispatcher, typed, enqueue, item, world } = setup({ queueOn: false });
    enqueue('i-m1');
    enqueue('i-m2', { targetTabId: 'tab-9', targetSessionName: 'pt-x' });
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'queue-off' });
    expect(item('i-m2')).toMatchObject({ state: 'dropped', droppedReason: 'queue-off' });
    world.queueOn = true;
    enqueue('i-m3');
    await dispatcher.tick();
    expect(typed).toHaveLength(1);
  });

  it('a message skips the coordinator window', async () => {
    const { world, enqueue, typed } = setup();
    const window = {
      governs: vi.fn(async () => true), openAt: () => T0 + 60_000, inboxTurn: () => false, claim: vi.fn(), setInboxHeads: () => {},
    };
    const dispatcher = new InboxDispatcher({
      ...((setup().dispatcher as unknown as { deps: IInboxDispatcherDeps }).deps),
      mutate: async (fn) => { const { state, value } = fn(world.state); world.state = state; return value; },
      deliver: async (_s, text) => { typed.push(text); },
      window: () => window as never,
    });
    enqueue('i-m1');
    await dispatcher.tick();
    expect(typed).toHaveLength(1);
    expect(window.governs).not.toHaveBeenCalled();
  });

  it('a permission dialog that opens between the screen read and the claim releases the claim and types nothing (review N3)', async () => {
    const { dispatcher, typed, enqueue, item, world } = setup();
    const deps = (dispatcher as unknown as { deps: IInboxDispatcherDeps }).deps;
    deps.capture = async () => { world.permission = true; return world.pane; };
    enqueue('i-m1');
    await dispatcher.tick();
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'queued', lastRefusal: 'native-prompt-active' });
    expect(item('i-m1').message?.claimedAt).toBeNull();
  });

  it('switch-off-refuses-queued: an unclaimed held message is refused queue-off too, so no body waits for a rollback', async () => {
    const { dispatcher, enqueue, item, world } = setup({ queueOn: false });
    enqueue('i-m1');
    world.state = { items: world.state.items.map((i) => ({ ...i, state: 'held' as const, heldReason: 'target-not-agent' })) };
    await dispatcher.tick();
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'queue-off' });
  });
});

// G2 (review r1, item 5): a queued message is judged again before its claim, with the list and the mode in force then.
describe('inbox dispatcher: the allow-list at the paste (G2)', () => {
  const withGate = (judge: NonNullable<IInboxDispatcherDeps['allowGate']>, tellSender: IInboxDispatcherDeps['tellSender'] = async () => {}) => {
    const ctx = setup({ cliState: 'busy' });
    const told = vi.fn(tellSender);
    const dispatcher = new InboxDispatcher({ ...(ctx.dispatcher as unknown as { deps: IInboxDispatcherDeps }).deps, allowGate: judge, tellSender: told });
    return { ...ctx, dispatcher, told };
  };
  const REFUSAL = 'tab-1 takes only its allow-list: sender ws-A/tab-2 (identity launch), first line "please"; allowed: ws-A/tab-9=STOP:';
  const refuse = async () => ({ outcome: 'refuse', refusal: { error: REFUSAL } }) as never;

  it('a list set after the message queued refuses it before anything is typed; the sender reads why', async () => {
    const seen: unknown[] = [];
    const { dispatcher, typed, enqueue, item } = withGate(async (queued) => {
      seen.push({ body: queued.message.body, from: queued.message.fromTabId, identity: queued.message.fromIdentity });
      return { outcome: 'refuse', refusal: { error: 'tab-1 takes only its allow-list: sender ws-A/tab-2 (identity launch), first line "please"; allowed: ws-A/tab-9=STOP:' } } as never;
    });
    enqueue('i-m1', { fromIdentity: 'launch' });
    await dispatcher.tick();
    expect(seen).toEqual([{ body: 'please rebase i-m1', from: 'tab-2', identity: 'launch' }]);
    expect(typed).toEqual([]);
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: expect.stringContaining('allow-list-refused: tab-1 takes only its allow-list') });
    expect(deliveryOf(item('i-m1'))).toBe('refused');
  });

  // Review r2, item 1: the sender last read `queued`; it hears the refusal once.
  it('tells the sender tab once, with the message id, what was measured and what is allowed', async () => {
    const { world, dispatcher, enqueue, item, told } = withGate(refuse);
    enqueue('i-m1', { fromIdentity: 'launch' });
    await dispatcher.tick();
    expect(told).toHaveBeenCalledTimes(1);
    expect(told).toHaveBeenCalledWith({
      workspaceId: 'ws-A', tabId: 'tab-2', messageId: 'i-m1',
      text: `[purplemux message i-m1 refused] your queued tab send to ws-A/tab-1 was not typed: ${REFUSAL}. `
        + "Do not resend it unchanged: send a listed line, or raise it with the tab's owner (inbox show i-m1)",
    });
    expect(told.mock.calls[0][0].text).not.toContain('please rebase');
    expect(item('i-m1')).toMatchObject({ state: 'dropped' });
    // The item is withdrawn: later ticks tell nobody again.
    for (let i = 1; i <= 5; i++) {
      world.clock = T0 + i * 60_000;
      await dispatcher.tick();
    }
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('a sender that named no tab is told nothing; a tell that fails leaves the refusal recorded', async () => {
    const none = withGate(refuse);
    none.enqueue('i-m1', { fromTabId: null });
    await none.dispatcher.tick();
    expect(none.told).not.toHaveBeenCalled();
    expect(none.item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: `allow-list-refused: ${REFUSAL}` });
    const failing = withGate(refuse, async () => { throw new Error('ledger down'); });
    failing.enqueue('i-m2');
    await failing.dispatcher.tick();
    expect(failing.told).toHaveBeenCalledTimes(1);
    expect(failing.item('i-m2')).toMatchObject({ state: 'dropped', droppedReason: `allow-list-refused: ${REFUSAL}` });
  });

  it('the older queue refusals tell nobody: a target changed is withdrawn as before', async () => {
    const { world, dispatcher, enqueue, item, told } = withGate(refuse);
    world.sessionName = 'pt-other-session';
    enqueue('i-m1');
    await dispatcher.tick();
    expect(item('i-m1')).toMatchObject({ state: 'dropped', droppedReason: 'target-changed' });
    expect(told).not.toHaveBeenCalled();
  });

  it('a pass or a warn types the message; a gate that throws refuses nothing', async () => {
    for (const judge of [
      async () => ({ outcome: 'pass' }) as never,
      async () => ({ outcome: 'warn', refusal: { error: 'x' } }) as never,
      async () => { throw new Error('fleet config unreadable'); },
    ] as NonNullable<IInboxDispatcherDeps['allowGate']>[]) {
      const { dispatcher, typed, enqueue, item } = withGate(judge);
      enqueue('i-m1');
      await dispatcher.tick();
      expect(typed).toHaveLength(1);
      expect(item('i-m1')).toMatchObject({ state: 'delivered' });
    }
  });

  it('is judged only at an empty composer: a held screen is refused for its own reason first', async () => {
    const judge = vi.fn(async () => ({ outcome: 'refuse', refusal: { error: 'x' } }) as never);
    const { world, dispatcher, enqueue, item } = withGate(judge);
    world.pane = TYPED_CLAUDE;
    enqueue('i-m1');
    await dispatcher.tick();
    expect(judge).not.toHaveBeenCalled();
    expect(item('i-m1')).toMatchObject({ state: 'queued', lastRefusal: 'composer-not-empty' });
  });
});

// mc-receipts (design §2 G1/G2, line 1): the answer notice is purplemux's own: a G2 gate that refuses every sender still
// lets it through, and the gate is never asked.
describe('inbox dispatcher: the answer notice under the G2 gate in block (mc-receipts)', () => {
  it('types the new answer notice, ack-before-act wording, without asking the allow gate', async () => {
    const ctx = setup({ cliState: 'idle' });
    const judge = vi.fn(async () => ({ outcome: 'refuse', refusal: { error: 'refuses every sender' } }) as never);
    const dispatcher = new InboxDispatcher({ ...(ctx.dispatcher as unknown as { deps: IInboxDispatcherDeps }).deps, allowGate: judge });
    ctx.world.state = enqueueInState(ctx.world.state, {
      kind: 'mission', targetWorkspaceId: 'ws-A', targetTabId: 'tab-1', dedupeKey: 'mission:delivery:d-1',
      fields: { answerId: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b', workspaceId: 'ws-A', readyAt: T0 },
    }, ctx.world.clock, () => 'i-mission').state;
    // The runtime's preflight (the answer is still answered and not acknowledged) passes; the gate is the subject here.
    const unregister = registerInboxPreflight('mission', async () => ({ ok: true }));
    await dispatcher.tick().finally(unregister);
    expect(judge).not.toHaveBeenCalled();
    expect(ctx.typed.join('')).toContain('[purplemux mission 3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b] an answer is ready at');
    expect(ctx.typed.join('')).toContain('— purplemux mission answers -w ws-A; ack it now with --receipt "<what you will do>", then act; resolve it when done');
  });
});
