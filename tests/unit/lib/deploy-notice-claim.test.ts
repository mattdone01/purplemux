import { describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';
import type { IDeployAnnouncementsState } from '@/types/deploy';
import type { IInboxState } from '@/types/inbox';
import type { IClientTabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';

// later_notice_claim (#181 r1 F1): a deploy notice typed while its withdrawal lands. These run the REAL inbox
// transitions, the REAL InboxDispatcher and the REAL DeployAnnouncer over one in-memory inbox, in the harmful order.

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

import { DeployAnnouncer } from '@/lib/deploy-announce';
import { InboxDispatcher } from '@/lib/inbox-dispatcher';
import { enqueueInState, withdrawInState } from '@/lib/inbox-store';

const T0 = Date.UTC(2026, 11, 4, 6, 0, 0);
const EMPTY_CLAUDE = 'output\n────────\n❯ \n────────\n';
const ADMIN = { scope: { type: 'admin' }, workspaceId: null, tabId: null, tabName: null, verified: false, admin: true } as unknown as ICaller;

/** One inbox, the server's dispatcher over it, and the announcer that queues and withdraws its deploy notices. */
const world = (tabs: string[]) => {
  let inbox: IInboxState = { items: [] };
  let announcements: IDeployAnnouncementsState = { announcements: [] };
  let clock = T0;
  let seq = 0;
  let crashAfterPaste = false;
  let pasted = false;
  const busy = new Set<string>();
  const stranded = new Set<string>();
  const failing = new Set<string>();
  const typed: Array<[string, string]> = [];
  let duringPaste: ((session: string) => Promise<void>) | null = null;

  const mutate = async <T>(fn: (state: IInboxState) => { state: IInboxState; value: T }): Promise<T> => {
    // A stop right after a paste: the write that would record it never happens.
    if (crashAfterPaste && pasted) throw new Error('process died after the paste');
    const result = fn(inbox);
    inbox = result.state;
    return result.value;
  };
  const tab = (tabId: string): ITab => ({ id: tabId, name: tabId, order: 0, sessionName: `pt-${tabId}`, panelType: 'claude-code' });
  const dispatcher = () => new InboxDispatcher({
    now: () => clock,
    mutate,
    findTab: async (_workspaceId, tabId) => tab(tabId),
    tabGone: async () => false,
    hasSession: async () => true,
    status: (tabId) => ({ cliState: busy.has(tabId) ? 'busy' : 'idle', permissionRequest: null }) as unknown as IClientTabStatusEntry,
    waitingAtPrompt: () => false,
    halted: () => false,
    capture: async () => EMPTY_CLAUDE,
    withDispatchLock: (_workspaceId, _tab, work) => work(async () => ({ ok: true }) as never),
    deliver: async (session, line) => {
      if (failing.has(session)) throw new Error('tmux paste failed');
      typed.push([session, line]);
      pasted = true;
      const hook = duringPaste;
      duringPaste = null;
      await hook?.(session);
    },
    isPending: async (session) => stranded.has(session),
  });
  const announcer = new DeployAnnouncer({
    now: () => clock,
    newId: () => `d-test${(seq += 1)}`,
    facts: async () => ({
      workspaces: tabs.map((t) => ({ id: `ws-${t}`, orchestration: { enabled: true, orchestratorTabId: t } })),
      leases: [],
      liveTabs: tabs.map((t) => ({ workspaceId: `ws-${t}`, tabId: t })),
      uncertainWorkspaceIds: new Set(),
    }),
    holdsDeployLease: async () => false,
    enqueue: (req) => mutate((state) => {
      const result = enqueueInState(state, req, clock, () => `i-test${(seq += 1)}`);
      return { state: result.state, value: { item: result.item } };
    }),
    withdraw: (id, reason) => mutate((state) => {
      const next = withdrawInState(state, id, reason, clock);
      return { state: next, value: next !== state };
    }),
    inboxItems: async () => inbox.items,
    cliStateOf: () => 'idle',
    read: async () => announcements,
    mutate: async (fn) => {
      const { state, value } = await fn(announcements);
      announcements = state;
      return value;
    },
  });
  const noticeOf = (tabId: string) => {
    const itemId = announcements.announcements[0].recipients.find((r) => r.tabId === tabId)!.itemId;
    return inbox.items.find((i) => i.id === itemId)!;
  };
  const closingLines = () => inbox.items.filter((i) => i.dedupeKey.endsWith('-withdrawn'));
  return {
    dispatcher, announcer, busy, stranded, failing, typed, noticeOf, closingLines,
    items: () => inbox.items,
    duringPaste: (fn: (session: string) => Promise<void>) => { duringPaste = fn; },
    advance: (ms: number) => { clock += ms; },
    crashAfterNextPaste: () => { crashAfterPaste = true; pasted = false; },
    recover: () => { crashAfterPaste = false; },
  };
};

describe('deploy withdraw --no-restart against a notice in its typing (later_notice_claim)', () => {
  it('the harmful order: the withdraw lands while tab-a\'s notice is typed. It is told and lands delivered; tab-b\'s waiting notice is dropped and not told', async () => {
    const w = world(['tab-a', 'tab-b']);
    w.busy.add('tab-b');
    const a = await w.announcer.announce(ADMIN, { inMinutes: 5, reason: 'r' });
    let answer: unknown = null;
    w.duringPaste(async () => {
      answer = await w.announcer.withdraw(ADMIN, a.id, { verdict: 'quiet-timeout' });
    });
    await w.dispatcher().tick();

    // tab-a's notice was in flight: the withdraw left it to its typing, so it counts as told, not withdrawn.
    expect(answer).toEqual({ id: a.id, withdrawn: 1, told: 1 });
    expect(w.noticeOf('tab-a')).toMatchObject({ state: 'delivered', droppedReason: null });
    expect(w.noticeOf('tab-b')).toMatchObject({ state: 'dropped', droppedReason: 'deploy-over' });
    expect(w.closingLines().map((i) => [i.targetTabId, i.state])).toEqual([['tab-a', 'queued']]);

    // The closing line queues behind the notice on tab-a, and is typed next. tab-b gets nothing.
    w.busy.delete('tab-b');
    w.advance(60_000);
    await w.dispatcher().tick();
    expect(w.typed.map(([session, line]) => [session, line.includes('deploy withdrawn, no restart')])).toEqual([
      ['pt-tab-a', false],
      ['pt-tab-a', true],
    ]);
    expect(w.closingLines()[0].state).toBe('delivered');
  });

  it('a notice whose paste stranded or failed is held with its claim: the withdraw drops it and still tells its tab; a notice never typed is not told', async () => {
    const w = world(['tab-a', 'tab-b', 'tab-c']);
    w.stranded.add('pt-tab-a');
    w.failing.add('pt-tab-b');
    w.busy.add('tab-c');
    const a = await w.announcer.announce(ADMIN, { inMinutes: 5, reason: 'r' });
    await w.dispatcher().tick();
    expect(w.noticeOf('tab-a')).toMatchObject({ state: 'held', heldReason: 'stranded-in-composer', noticeClaimedAt: T0 });
    expect(w.noticeOf('tab-b')).toMatchObject({ state: 'held', heldReason: 'transport-uncertain:tmux paste failed', noticeClaimedAt: T0 });
    expect(w.noticeOf('tab-c')).toMatchObject({ state: 'queued', lastRefusal: 'composer-not-ready:busy' });
    expect(w.noticeOf('tab-c')).not.toHaveProperty('noticeClaimedAt');

    expect(await w.announcer.withdraw(ADMIN, a.id, { verdict: 'refused' })).toEqual({ id: a.id, withdrawn: 3, told: 2 });
    for (const t of ['tab-a', 'tab-b', 'tab-c']) expect(w.noticeOf(t).state, t).toBe('dropped');
    expect(w.closingLines().map((i) => i.targetTabId).sort()).toEqual(['tab-a', 'tab-b']);
  });

  it('a notice claimed when the server stopped mid-typing: the boot pass holds it, and the withdraw tells its tab', async () => {
    const w = world(['tab-a']);
    const a = await w.announcer.announce(ADMIN, { inMinutes: 5, reason: 'r' });
    w.crashAfterNextPaste();
    await expect(w.dispatcher().tick()).rejects.toThrow('process died after the paste');
    w.recover();
    expect(w.noticeOf('tab-a')).toMatchObject({ state: 'queued', noticeClaimedAt: T0 });

    // A fresh process: the boot pass, then its ticks. The notice is never typed again.
    const next = w.dispatcher();
    expect((await next.holdClaimed()).map((i) => i.id)).toEqual([w.noticeOf('tab-a').id]);
    expect(await w.announcer.withdraw(ADMIN, a.id, { verdict: 'interrupted' })).toEqual({ id: a.id, withdrawn: 1, told: 1 });
    w.advance(60_000);
    await next.tick();
    expect(w.typed.map(([session, line]) => [session, line.includes('deploy withdrawn, no restart')])).toEqual([
      ['pt-tab-a', false],
      ['pt-tab-a', true],
    ]);
  });
});
