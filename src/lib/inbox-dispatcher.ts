import { isAgentPanelType } from '@/lib/agent-panel-types';
import { AGENT_UNREAD, checkComposerReady, readComposerScreen } from '@/lib/composer-readiness';
import { isCollapsedPaneCapture } from '@/lib/terminal-size';
import { HELD_SCREEN_REASONS, promptTextOf } from '@/lib/composer-hold-alarm';
import { heldWhatOf, type IHeldSeat, type THeldReading } from '@/lib/held-input-watch';
import { type CoordinatorWindow, WINDOW_DEFERRAL, WINDOW_EXEMPT_INBOX_KINDS, getCoordinatorWindow } from '@/lib/coordinator-window';
import {
  claimNoticeInState,
  deferInState,
  deliverInState,
  dropForTabInState,
  dropGoneTargetsInState,
  dueItems,
  holdClaimedNoticesInState,
  holdInState,
  isClaimedNotice,
  mutateInbox,
  refuseInState,
  sweepInState,
  windowHeads,
  withdrawInState,
} from '@/lib/inbox-store';
import { renderMessageRefusedLine, renderNoteBacklogLine } from '@/lib/inbox-templates';
import { claimMessageInState, holdClaimedMessagesInState, isUntypedMessage, refuseUntypedMessagesInState, unclaimMessageInState } from '@/lib/inbox-messages';
import { createLogger } from '@/lib/logger';
import { classifyWake } from '@/lib/wake-class';
import type { TAgentDispatchPolicyCheck } from '@/lib/agent-dispatch-policy';
import type { TAllowVerdict } from '@/lib/tab-allowlist';
import type { IInboxItem, IInboxMessage, IInboxState, TInboxKind } from '@/types/inbox';
import type { IClientTabStatusEntry } from '@/types/status';
import type { ITab } from '@/types/terminal';

const log = createLogger('inbox');

export const INBOX_TICK_MS = 2_000;
/** Batch 7-day terminal-item retention pruning so quiet 2s ticks do not rewrite inbox.json one aged item at a time. */
export const INBOX_PRUNE_INTERVAL_MS = 15 * 60_000;
/** The longest the first tick waits for `firstTickAfter` (the boot drain of the hook spool, ADR-0020). */
export const INBOX_FIRST_TICK_MAX_WAIT_MS = 10_000;

/**
 * A kind's owner re-validates its own record at paste time (story 12, consult ruling A′): called inside
 * the dispatch lock, after the readiness gate and the still-queued check, immediately before the paste.
 * `ok: false` drops the item (`preflight:<reason>`); an `ok` answer may have claimed the owner's record
 * for this paste, so the delivery that follows is the only one it allows. In memory only: a callback
 * cannot be persisted, and the owner registers it again when its runtime starts.
 */
export type TInboxPreflight = (item: IInboxItem) => Promise<
  /** `line`: the line its owner rendered again at paste time (a count read now, R2c), typed in place of the item's own. */
  | { ok: true; settle?: () => void | Promise<void>; line?: string }
  | { ok: false; reason: string; /** Cannot tell yet: refused and retried on the backoff, never rejected (ADR-0049 §6). */ retry?: boolean }
>;

/** Kinds whose items may not be typed without their owner's preflight. */
const PREFLIGHT_KINDS: ReadonlySet<TInboxKind> = new Set<TInboxKind>(['mission', 'note']);

const gp = globalThis as unknown as { __ptInboxPreflights?: Map<TInboxKind, TInboxPreflight> };
const preflights = (): Map<TInboxKind, TInboxPreflight> => (gp.__ptInboxPreflights ??= new Map());

/** Register a kind's preflight; returns the unregister function. */
export const registerInboxPreflight = (kind: TInboxKind, fn: TInboxPreflight): (() => void) => {
  preflights().set(kind, fn);
  return () => {
    if (preflights().get(kind) === fn) preflights().delete(kind);
  };
};

export interface IInboxDispatcherDeps {
  now: () => number;
  mutate: <T>(fn: (state: IInboxState) => { state: IInboxState; value: T }) => Promise<T>;
  findTab: (workspaceId: string, tabId: string) => Promise<ITab | null>;
  /**
   * The tab is positively gone: the workspace list and its layout were read and
   * do not name it. An unreadable store is NOT a close (it would drop for good).
   * Null when it cannot be told.
   */
  tabGone: (workspaceId: string, tabId: string) => Promise<boolean | null>;
  hasSession: (sessionName: string) => Promise<boolean>;
  status: (tabId: string) => IClientTabStatusEntry | undefined;
  /** ADR-0018 ruling A′: busy only because its ended turn waits on background work. */
  waitingAtPrompt: (tabId: string) => boolean;
  /** Halted by a usage limit: never typed into — typing cancels the provider's auto-continue (story 26). */
  halted: (tabId: string) => boolean;
  capture: (sessionName: string) => Promise<string | null>;
  /** Permanently restores a detached tmux window crushed below usable height so the next tick reads the real screen. */
  healCollapsedPane?: (sessionName: string) => Promise<boolean>;
  withDispatchLock: <T>(workspaceId: string, tab: ITab, work: (checkPolicy: TAgentDispatchPolicyCheck) => Promise<T>) => Promise<T>;
  deliver: (sessionName: string, line: string) => Promise<void>;
  /** The pasted line still sits in the composer (the Enter was swallowed). */
  isPending: (sessionName: string, line: string) => Promise<boolean>;
  /** Write a delivered notice to the tab's durable event log (ADR-0035); a failure never undoes the delivery. */
  recordDelivered?: (item: IInboxItem) => void;
  /** F6 change 3: the coordinator window shared with the digest router; absent or null, nothing is deferred. */
  window?: () => CoordinatorWindow | null;
  /** Press Enter once in the pane: a message whose text is still in the composer gets one more (ADR-0050). */
  pressEnter?: (sessionName: string) => Promise<void>;
  /** The fleet switch `tab-send.queue` (ADR-0050); off, every queued message is refused `queue-off`. Absent: on. */
  messageQueueEnabled?: () => Promise<boolean>;
  /**
   * G2 fault a, prompt stalls: each delivery attempt's reading of the target's screen, to the held-input watch, which
   * times the hold and tells the seat's lead and then the Scrum Master (held-input-watch.ts). Absent: not reported.
   */
  observeComposer?: (seat: IHeldSeat, reading: THeldReading) => void;
  /**
   * G2 (review r1, item 5): the target's allow-list, judged again on a queued message just before its claim, with the
   * list and the mode in force then. Absent: nothing is judged here.
   */
  allowGate?: (item: IInboxItem & { message: IInboxMessage }) => Promise<TAllowVerdict>;
  /**
   * G2 (review r2, item 1): one purplemux line to the sender tab of a message the allow-list refused at the paste, since
   * its last answer was `queued`. Best effort: a failure is logged, and the item's state still says `refused`.
   */
  tellSender?: (notice: { workspaceId: string; tabId: string; messageId: string; text: string }) => Promise<unknown>;
}

type TAttempt = (
  /** `line`: the line typed when it is not the item's own; `covers`: other items that line delivered (G2 fault b). */
  | { outcome: 'delivered'; line?: string; covers?: readonly string[] }
  /** `prompt`: the last line the screen showed, when the refusal is a held screen (G2 fault a). */
  | { outcome: 'refused'; reason: string; prompt?: string | null }
  | { outcome: 'held'; reason: string }
  | { outcome: 'dropped'; reason: string }
  /** `tellSender`: the line its sender gets (G2: a message the allow-list refused at the paste). */
  | { outcome: 'rejected'; reason: string; tellSender?: { workspaceId: string; tabId: string; text: string } }
  | { outcome: 'withdrawn' }
  | { outcome: 'deferred'; until: number; reason: string }
) & { settle?: () => void | Promise<void> };

/** A coordinator's window takes the next turn of the digest this long after the digest went first. */
const DIGEST_FIRST_RETRY_MS = 10_000;
/** Time for a detached TUI to process SIGWINCH and redraw after a collapsed pane is healed back to 24 rows. */
const COLLAPSED_PANE_HEAL_RETRY_MS = 2_000;

const STATE_REFUSAL = 'composer-not-ready:';
/** A native permission prompt (or AskUserQuestion) held the tab: its own refusal, read from the tab's status. */
const NATIVE_PROMPT = 'native-prompt-active';

/**
 * Delivers queued notices (ADR-0012): per target tab, one at a time, oldest
 * first, only into an agent whose composer is ready and empty. A refusal backs
 * off; a tab whose state refused and that has since become ready is retried on
 * the next tick instead of after its full backoff. A paste that throws is held
 * as `transport-uncertain` and never retried blind.
 */
export class InboxDispatcher {
  private running: Promise<void> | null = null;
  private lastPruneAt: number | null = null;

  constructor(private deps: IInboxDispatcherDeps) {}

  private isReadyState(tabId: string): boolean {
    const status = this.deps.status(tabId);
    if (!status || status.shellOverUnreadAgent) return false;
    return status.cliState === 'idle' || status.cliState === 'ready-for-review'
      || (status.cliState === 'busy' && this.deps.waitingAtPrompt(tabId));
  }

  /**
   * Early wake: the tab is ready now, and either the last refusal was its state or (for a held
   * item) a turn ended after the last attempt — a sent turn also clears the composer. A queued message also wakes on
   * a busy tab, and on a turn end after its last attempt: Claude Code submits typed text that waited at its turn end.
   */
  private wake = (item: IInboxItem): boolean => {
    const status = this.deps.status(item.targetTabId);
    // G2 (review r2, item 3): a permission prompt that cleared is read again on the next tick, ready or not, as a
    // needs-input refusal is. One attempt ends the hold (a delivery, or the state it reads now), so two short prompts
    // a backoff apart are two holds, never one long one. The refusal it records stops this wake from firing again.
    if (item.lastRefusal === NATIVE_PROMPT && status && !status.permissionRequest) return true;
    const turnEndAt = status?.turnEnd?.at;
    const turnEndedSince = typeof turnEndAt === 'number' && turnEndAt > (item.lastAttemptAt ?? 0);
    if (item.kind === 'message' || (isBusyAdmittedMission(item) && status?.agentProviderId === 'claude')) {
      if (!isMessageReadyState(this.deps.status(item.targetTabId))) return false;
      return (item.lastRefusal ?? '').startsWith(STATE_REFUSAL) || turnEndedSince;
    }
    if (!this.isReadyState(item.targetTabId)) return false;
    if ((item.lastRefusal ?? '').startsWith(STATE_REFUSAL)) return true;
    return item.state === 'held' && turnEndedSince;
  };

  async tick(): Promise<void> {
    if (this.running) return;
    const run = (async () => {
      const now = this.deps.now();
      const pruneDue = this.lastPruneAt === null || Math.abs(now - this.lastPruneAt) >= INBOX_PRUNE_INTERVAL_MS;
      const { due, messagesQueued, pruned } = await this.deps.mutate((state) => {
        let swept = sweepInState(state, now, { prune: pruneDue });
        const didPrune = pruneDue || swept !== state;
        // Piggyback retention pruning whenever another transition is already writing inbox.json.
        if (!pruneDue && swept !== state) swept = sweepInState(swept, now, { prune: true });
        // The router reads which tab's inbox item has waited longer than its digest (F6 ruling, change 3).
        this.deps.window?.()?.setInboxHeads(windowHeads(swept, now));
        return {
          state: swept,
          value: { due: dueItems(swept, now, this.wake), messagesQueued: swept.items.some(isUntypedMessage), pruned: didPrune },
        };
      });
      if (pruned) this.lastPruneAt = now;
      let todo = due;
      if (messagesQueued && this.deps.messageQueueEnabled && !(await this.deps.messageQueueEnabled().catch(() => true))) {
        const refused = await this.deps.mutate((state) => {
          const result = refuseUntypedMessagesInState(state, 'queue-off', this.deps.now());
          return { state: result.state, value: result.refused };
        });
        if (refused.length) log.info({ refused: refused.map((i) => i.id) }, 'inbox: tab-send.queue is off; queued messages refused');
        todo = due.filter((item) => item.kind !== 'message');
      }
      for (const item of todo) await this.attemptAndRecord(item);
    })();
    this.running = run;
    try {
      await run;
    } finally {
      this.running = null;
    }
  }

  /** Resolves once a tick in flight has recorded its outcome (shutdown waits on it). */
  async idle(): Promise<void> {
    await this.running?.catch(() => {});
  }

  /**
   * Boot pass: tabs that closed while the server was down fired their
   * tab-closed events before anyone listened. Drop the queued and held items of
   * every target the live layouts positively no longer name.
   */
  async dropGoneTargets(isGone: (workspaceId: string, tabId: string) => boolean): Promise<IInboxItem[]> {
    const now = this.deps.now();
    return this.deps.mutate((state) => {
      const result = dropGoneTargetsInState(state, isGone, now);
      return { state: result.state, value: result.dropped };
    });
  }

  private async attemptAndRecord(item: IInboxItem): Promise<void> {
    let attempt: TAttempt;
    try {
      attempt = await this.attempt(item);
    } catch (err) {
      attempt = { outcome: 'refused', reason: `dispatch-error:${err instanceof Error ? err.message : String(err)}` };
    }
    const now = this.deps.now();
    try {
      await this.deps.mutate((state) => {
        switch (attempt.outcome) {
          case 'delivered': return { state: [item.id, ...(attempt.covers ?? [])].reduce((next, id) => deliverInState(next, id, now), state), value: null };
          case 'held': return { state: holdInState(state, item.id, attempt.reason, now), value: null };
          case 'dropped': return { state: dropForTabInState(state, item.targetWorkspaceId, item.targetTabId, attempt.reason, now).state, value: null };
          case 'refused': return { state: refuseInState(state, item.id, attempt.reason, now), value: null };
          // This item only: its owner refused it at paste time (before its claim: nothing was typed).
          case 'rejected': return { state: withdrawInState(state, item.id, attempt.reason, now), value: null };
          case 'withdrawn': return { state, value: null };
          case 'deferred': return { state: deferInState(state, item.id, attempt.until, attempt.reason, now), value: null };
        }
      });
    } finally {
      // A successful owner preflight may hold its lifecycle lock until the inbox outcome is durable.
      // This makes terminal owner transitions serialize with both the paste and its receipt.
      await attempt.settle?.();
    }
    if (attempt.outcome === 'delivered') {
      log.info({ id: item.id, kind: item.kind, tabId: item.targetTabId, ...(attempt.covers?.length ? { covers: attempt.covers } : {}) }, 'inbox delivered');
      try {
        this.deps.recordDelivered?.(attempt.line ? { ...item, line: attempt.line } : item);
      } catch (err) {
        log.warn(`inbox delivery of ${item.id} not recorded: ${err instanceof Error ? err.message : err}`);
      }
    }
    else if (attempt.outcome !== 'refused' && attempt.outcome !== 'withdrawn' && attempt.outcome !== 'deferred') log.info({ id: item.id, tabId: item.targetTabId, ...attempt }, `inbox ${attempt.outcome}`);
    if (attempt.outcome === 'rejected' && attempt.tellSender) await this.tellSender(item, attempt.tellSender);
    this.observeHold(item, attempt);
  }

  /**
   * G2 fault a: a held refusal ({@link HELD_SCREEN_REASONS}) is a held reading of the tab's screen; a delivery, a window
   * deferral (the screen read ready) or an agent that moved on (any other `composer-not-ready:*`) is a reading that ends
   * it; any other outcome read no screen and reports nothing. The held-input watch keeps the time.
   */
  private observeHold(item: IInboxItem, attempt: TAttempt): void {
    const observe = this.deps.observeComposer;
    if (!observe) return;
    let reading: THeldReading | null = null;
    if (attempt.outcome === 'refused' && HELD_SCREEN_REASONS.has(attempt.reason)) {
      const prompt = attempt.prompt ?? null;
      reading = { held: true, what: heldWhatOf(attempt.reason, prompt), prompt };
    } else if (attempt.outcome === 'delivered' || attempt.outcome === 'deferred'
      || (attempt.outcome === 'refused' && attempt.reason.startsWith(STATE_REFUSAL))) {
      reading = { held: false };
    }
    if (!reading) return;
    try {
      observe({ workspaceId: item.targetWorkspaceId, tabId: item.targetTabId, tabName: null }, reading);
    } catch (err) {
      log.warn(`held-input reading for ${item.targetTabId} not recorded: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** G2 (review r2, item 1): the one line to the sender of a refused message, once: the item is withdrawn with it. */
  private async tellSender(item: IInboxItem, notice: { workspaceId: string; tabId: string; text: string }): Promise<void> {
    try {
      await this.deps.tellSender?.({ ...notice, messageId: item.id });
    } catch (err) {
      log.warn(`message ${item.id}: sender ${notice.workspaceId}/${notice.tabId} not told of the refusal: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * G2 fault a: the prompt text of a held refusal. A permission prompt or a `needs-input` state refuses before the pane
   * is read, so the pane is read here for those; any other refusal reads nothing.
   */
  private async heldPrompt(reason: string, tab: ITab, captured: string | null): Promise<{ prompt?: string | null }> {
    if (!HELD_SCREEN_REASONS.has(reason)) return {};
    const screen = captured ?? await this.deps.capture(tab.sessionName).catch(() => null);
    return { prompt: promptTextOf(tab.panelType, screen) };
  }

  private async missing(item: IInboxItem): Promise<TAttempt> {
    const gone = await this.deps.tabGone(item.targetWorkspaceId, item.targetTabId).catch(() => null);
    return gone === true
      ? { outcome: 'dropped', reason: 'target-tab-closed' }
      : { outcome: 'refused', reason: 'target-unresolved' };
  }

  /**
   * The boot pass for claims: a message (ADR-0050) or a notice (later_notice_claim) claimed when the server stopped may
   * already be on the screen, so it is held `transport-uncertain`, never typed again blind.
   */
  async holdClaimed(): Promise<IInboxItem[]> {
    const now = this.deps.now();
    return this.deps.mutate((state) => {
      const messages = holdClaimedMessagesInState(state, now);
      const notices = holdClaimedNoticesInState(messages.state, now);
      return { state: notices.state, value: [...messages.held, ...notices.held] };
    });
  }

  /**
   * A queued `tab send` (ADR-0050). The gate admits a busy tab, unlike a notice's: Claude Code holds typed text and
   * reads it mid-turn or at its turn end. It never types into a dialog, a startup prompt, a compaction, a halted tab or
   * a composer that holds text. Inside the dispatch lock: the claim, the workspace check again, then the header line
   * and the body; one more Enter when the text is still in the composer.
   */
  private async attemptMessage(item: IInboxItem): Promise<TAttempt> {
    const message = item.message;
    if (!message) return { outcome: 'rejected', reason: 'message-malformed' };
    const found = await this.deps.findTab(item.targetWorkspaceId, item.targetTabId);
    if (!found) return this.missing(item);
    if (!isAgentPanelType(found.panelType)) return { outcome: 'held', reason: 'target-not-agent' };
    if (found.sessionName !== message.targetSessionName) return { outcome: 'rejected', reason: 'target-changed' };
    if (!(await this.deps.hasSession(found.sessionName))) return { outcome: 'refused', reason: 'session-not-running' };
    try {
      return await this.deps.withDispatchLock<TAttempt>(item.targetWorkspaceId, found, async (checkPolicy) => {
        const current = await this.deps.findTab(item.targetWorkspaceId, item.targetTabId);
        if (!current) return this.missing(item);
        if (current.sessionName !== message.targetSessionName) return { outcome: 'rejected', reason: 'target-changed' };
        const policy = await checkPolicy();
        if (!policy.ok) return { outcome: 'rejected', reason: `policy:${policy.error ?? 'refused'}` };
        if (this.deps.halted(item.targetTabId)) return { outcome: 'refused', reason: 'usage-limit-halt' };
        const status = this.deps.status(item.targetTabId);
        const refusal = messageStateRefusal(status);
        if (refusal) return { outcome: 'refused', reason: refusal, ...(await this.heldPrompt(refusal, current, null)) };
        const captured = await this.deps.capture(current.sessionName).catch(() => null);
        const screen = readComposerScreen(current.panelType, captured);
        if (!screen.ok) {
          if (isCollapsedPaneCapture(captured) && await this.deps.healCollapsedPane?.(current.sessionName).catch(() => false)) {
            return { outcome: 'deferred', until: this.deps.now() + COLLAPSED_PANE_HEAL_RETRY_MS, reason: 'collapsed-pane-healed' };
          }
          return { outcome: 'refused', reason: screen.reason, ...(await this.heldPrompt(screen.reason, current, captured)) };
        }
        const listed = await this.allowRefusal(item, message);
        if (listed) {
          // The sender's last answer was `queued`: it hears the refusal once. A sender that named no tab has none to tell.
          const tell = message.fromTabId ? {
            workspaceId: message.fromWorkspaceId,
            tabId: message.fromTabId,
            text: renderMessageRefusedLine({ messageId: item.id, targetWorkspaceId: item.targetWorkspaceId, targetTabId: item.targetTabId, refusal: listed.refusal }),
          } : undefined;
          return { outcome: 'rejected', reason: listed.reason, ...(tell ? { tellSender: tell } : {}) };
        }
        const claimed = await this.deps.mutate((state) => {
          const result = claimMessageInState(state, item.id, this.deps.now());
          return { state: result.state, value: result.claimed };
        });
        if (!claimed) return { outcome: 'withdrawn' };
        // The claim waited on the inbox lock: a dialog may have opened since the screen read. Nothing is typed yet, so
        // the claim is released and the item waits as for any state refusal (review N3).
        const late = this.deps.halted(item.targetTabId) ? 'usage-limit-halt' : messageStateRefusal(this.deps.status(item.targetTabId));
        if (late) {
          await this.deps.mutate((state) => ({ state: unclaimMessageInState(state, item.id), value: null }));
          return { outcome: 'refused', reason: late };
        }
        if (message.fromWorkspaceId !== item.targetWorkspaceId) return { outcome: 'rejected', reason: 'workspace-mismatch' };
        const text = `${item.line}\n${message.body}`;
        try {
          await this.deps.deliver(current.sessionName, text);
        } catch (err) {
          return { outcome: 'held', reason: `transport-uncertain:${err instanceof Error ? err.message : String(err)}` };
        }
        const pending = () => this.deps.isPending(current.sessionName, text).catch(() => false);
        if (!(await pending())) return { outcome: 'delivered' };
        await this.deps.pressEnter?.(current.sessionName).catch(() => {});
        return (await pending()) ? { outcome: 'held', reason: 'stranded-in-composer' } : { outcome: 'delivered' };
      });
    } catch (err) {
      return { outcome: 'refused', reason: `dispatch-error:${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /**
   * G2: a queued message is judged again before its claim, as the list and the mode stand now; a refusal withdraws it
   * `allow-list-refused: <measured>; allowed: <list>`, which the sender reads with `inbox show`. A gate that throws
   * refuses nothing (decision G2-D3).
   */
  private async allowRefusal(item: IInboxItem, message: IInboxMessage): Promise<{ reason: string; refusal: string } | null> {
    if (!this.deps.allowGate) return null;
    try {
      const verdict = await this.deps.allowGate({ ...item, message });
      return verdict.outcome === 'refuse' ? { reason: `allow-list-refused: ${verdict.refusal.error}`, refusal: verdict.refusal.error } : null;
    } catch (err) {
      log.warn(`message ${item.id}: allow-list not applied: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  private async attempt(item: IInboxItem): Promise<TAttempt> {
    if (item.kind === 'message') return this.attemptMessage(item);
    const found = await this.deps.findTab(item.targetWorkspaceId, item.targetTabId);
    if (!found) return this.missing(item);
    if (!isAgentPanelType(found.panelType)) return { outcome: 'held', reason: 'target-not-agent' };
    if (!(await this.deps.hasSession(found.sessionName))) return { outcome: 'refused', reason: 'session-not-running' };

    let settle: (() => void | Promise<void>) | undefined;
    let rendered: string | undefined;
    let result: TAttempt;
    try {
      result = await this.deps.withDispatchLock<TAttempt>(item.targetWorkspaceId, found, async (checkPolicy) => {
        const current = await this.deps.findTab(item.targetWorkspaceId, item.targetTabId);
        if (!current) return this.missing(item);
        if (current.sessionName !== found.sessionName) return { outcome: 'refused', reason: 'target-changed' };
        const policy = await checkPolicy();
        if (!policy.ok) return { outcome: 'refused', reason: `policy:${policy.error ?? 'refused'}` };
        if (this.deps.halted(item.targetTabId)) return { outcome: 'refused', reason: 'usage-limit-halt' };
        let captured: string | null = null;
        const capture = async () => (captured = await this.deps.capture(current.sessionName));
        // mc-receipts §3: an answer line and its reminder take the message gate on a Claude tab, busy included.
        const readiness = isBusyAdmittedMission(item) && current.panelType === 'claude-code'
          ? await busyAdmittedReadiness(this.deps.status(item.targetTabId), current.panelType, capture)
          : await checkComposerReady({
            panelType: current.panelType,
            status: this.deps.status(item.targetTabId),
            waitingAtPrompt: this.deps.waitingAtPrompt(item.targetTabId),
            capture,
          });
        if (!readiness.ok) {
          if (isCollapsedPaneCapture(captured) && await this.deps.healCollapsedPane?.(current.sessionName).catch(() => false)) {
            return { outcome: 'deferred', until: this.deps.now() + COLLAPSED_PANE_HEAL_RETRY_MS, reason: 'collapsed-pane-healed' };
          }
          return { outcome: 'refused', reason: readiness.reason, ...(await this.heldPrompt(readiness.reason, current, captured)) };
        }
        // F6 change 3: a coordinator's window, after readiness and before the still-queued check and the preflight, so
        // a deferral claims nothing (a mission row, a note lock) and spends no refusal budget (design ruling, change 2).
        const window = await this.governingWindow(item);
        if (window) {
          const now = this.deps.now();
          const openAt = window.openAt(item.targetWorkspaceId, item.targetTabId);
          if (now < openAt) return { outcome: 'deferred', until: openAt, reason: `${WINDOW_DEFERRAL}${Math.ceil((openAt - now) / 1000)}s` };
          if (!window.inboxTurn(item.targetWorkspaceId, item.targetTabId, item.createdAt)) {
            return { outcome: 'deferred', until: now + DIGEST_FIRST_RETRY_MS, reason: `${WINDOW_DEFERRAL}digest-first` };
          }
        }
        // Its owner may have withdrawn it since this tick picked it (a closed episode). A claimed one is a typing whose
        // outcome was never recorded (a stop after the claim): it is never typed again (later_notice_claim).
        const stillWaiting = await this.deps.mutate((state) => {
          const current = state.items.find((i) => i.id === item.id);
          return { state, value: current?.state === item.state && !isClaimedNotice(current) };
        });
        if (!stillWaiting) return { outcome: 'withdrawn' };
        // G2 fault b: the other recipient notes queued for a coordinator are counted in one line, checked first so the
        // head's preflight is the one that holds its lock through the record.
        const covers = window ? await this.backlogCovers(item) : [];
        if (PREFLIGHT_KINDS.has(item.kind)) {
          const preflight = preflights().get(item.kind);
          // No owner listening yet (a boot before its runtime started): wait, within the bound.
          if (!preflight) return { outcome: 'refused', reason: 'preflight-unregistered' };
          let verdict: Awaited<ReturnType<TInboxPreflight>>;
          try {
            verdict = await preflight(item);
          } catch (err) {
            return { outcome: 'refused', reason: `preflight-error:${err instanceof Error ? err.message : String(err)}` };
          }
          if (!verdict.ok) return { outcome: verdict.retry ? 'refused' : 'rejected', reason: `preflight:${verdict.reason}` };
          settle = verdict.settle;
          rendered = verdict.line;
        }
        const line = covers.length ? renderNoteBacklogLine(countNotes([item, ...covers])) : rendered ?? item.line;
        // later_notice_claim: claimed for its typing, after the preflight, so no refusal follows the claim. A withdraw from
        // now on leaves it to the typing's outcome (delivered, or held), and the line is never recorded dropped unseen.
        const claimed = await this.deps.mutate((state) => {
          const result = claimNoticeInState(state, item.id, item.state, this.deps.now());
          return { state: result.state, value: result.claimed };
        });
        if (!claimed) return { outcome: 'withdrawn' };
        try {
          await this.deps.deliver(current.sessionName, line);
        } catch (err) {
          return { outcome: 'held', reason: `transport-uncertain:${err instanceof Error ? err.message : String(err)}` };
        }
        // Typed: the coordinator's next window counts from now, inside the lock the digest also takes.
        window?.claim(item.targetWorkspaceId, item.targetTabId);
        // No caller reads `submitted` here, so a stranded paste is held, never retried blind.
        const pending = await this.deps.isPending(current.sessionName, line).catch(() => false);
        if (pending) return { outcome: 'held', reason: 'stranded-in-composer' };
        if (covers.length) return { outcome: 'delivered', line, covers: covers.map((c) => c.id) };
        return line === item.line ? { outcome: 'delivered' } : { outcome: 'delivered', line };
      });
    } catch (err) {
      result = { outcome: 'refused', reason: `dispatch-error:${err instanceof Error ? err.message : String(err)}` };
    }
    return settle ? { ...result, settle } : result;
  }

  /**
   * G2 fault b: the other recipient note lines queued for the same coordinator tab, each passed by its own preflight.
   * Each preflight is settled at once: a note acked between this check and the record is a delivered line it no
   * longer needs, and the notes service reads an acked note's line as nothing. A refused one is left for its own turn.
   */
  private async backlogCovers(item: IInboxItem): Promise<IInboxItem[]> {
    if (!isRecipientNoteNotice(item)) return [];
    const preflight = preflights().get('note');
    if (!preflight) return [];
    const queued = await this.deps.mutate((state) => ({
      state,
      value: state.items.filter((other) => other.id !== item.id && other.state === 'queued' && isRecipientNoteNotice(other)
        && other.targetWorkspaceId === item.targetWorkspaceId && other.targetTabId === item.targetTabId),
    }));
    const covers: IInboxItem[] = [];
    for (const other of queued) {
      try {
        const verdict = await preflight(other);
        if (!verdict.ok) continue;
        await verdict.settle?.();
        covers.push(other);
      } catch {
        // A preflight that throws leaves the note for its own attempt.
      }
    }
    return covers;
  }

  /** The window that governs this item's target: a coordinator, and a kind that does not skip it. */
  private async governingWindow(item: IInboxItem): Promise<CoordinatorWindow | null> {
    if (WINDOW_EXEMPT_INBOX_KINDS.has(item.kind)) return null;
    const window = this.deps.window?.() ?? null;
    if (!window) return null;
    return (await window.governs(item.targetWorkspaceId, item.targetTabId)) ? window : null;
  }

  /** `tab-closed`: the tab's queued and held notices are dropped; their owners re-route them. */
  async dropForTab(workspaceId: string, tabId: string): Promise<IInboxItem[]> {
    const now = this.deps.now();
    return this.deps.mutate((state) => {
      const result = dropForTabInState(state, workspaceId, tabId, 'target-tab-closed', now);
      return { state: result.dropped.length ? result.state : state, value: result.dropped };
    });
  }
}

/** A note line to its recipient (`delivered` or `reminder`), not a notice to a note's own sender. */
const RECIPIENT_NOTE_KEY = /^note:(n-[A-Za-z0-9_-]{4,32}):(?:delivered|reminder):/;
const isRecipientNoteNotice = (item: IInboxItem): boolean => item.kind === 'note' && RECIPIENT_NOTE_KEY.test(item.dedupeKey);

/** How many notes the items name: a note's line and its reminder count once. */
const countNotes = (items: readonly IInboxItem[]): number =>
  new Set(items.map((i) => RECIPIENT_NOTE_KEY.exec(i.dedupeKey)?.[1] ?? i.id)).size;

/**
 * mc-receipts §3 "Busy included": the answer line (line 1) and its reminder (line 2) are typed into a Claude tab that is
 * idle, ready, waiting or busy, at an empty composer: the ADR-0050 message gate. Never into a permission prompt, a
 * startup prompt, a compaction, a usage-limit halt (checked before) or a composer with text. Codex and Grok wait for a
 * ready composer, as every other notice does: ADR-0050 measured Claude only.
 */
export const BUSY_ADMITTED_MISSION_KEYS = ['mission:delivery:', 'mission:reminder:'] as const;

export const isBusyAdmittedMission = (item: Pick<IInboxItem, 'kind' | 'dedupeKey'>): boolean =>
  item.kind === 'mission' && BUSY_ADMITTED_MISSION_KEYS.some((prefix) => item.dedupeKey.startsWith(prefix));

const busyAdmittedReadiness = async (
  status: IClientTabStatusEntry | undefined,
  panelType: ITab['panelType'],
  capture: () => Promise<string | null>,
): Promise<{ ok: true } | { ok: false; reason: string }> => {
  const refusal = messageStateRefusal(status);
  if (refusal) return { ok: false, reason: refusal };
  return readComposerScreen(panelType, await capture().catch(() => null));
};

/** The states a message is typed in: a notice's, and a plain `busy` (ADR-0050). */
const isMessageReadyState = (status: IClientTabStatusEntry | undefined): boolean =>
  !!status && !status.shellOverUnreadAgent && (status.cliState === 'idle' || status.cliState === 'ready-for-review' || status.cliState === 'busy');

/** Why a message may not be typed now, from the tab's status alone; null when only the screen remains to read. */
const messageStateRefusal = (status: IClientTabStatusEntry | undefined): string | null => {
  if (!status) return 'status-unavailable';
  if (status.permissionRequest) return NATIVE_PROMPT;
  if (status.shellOverUnreadAgent) return `${STATE_REFUSAL}${AGENT_UNREAD}`;
  if (status.startupPrompt) return `${STATE_REFUSAL}startup-prompt`;
  if (typeof status.compactingSince === 'number') return `${STATE_REFUSAL}compacting`;
  if (!isMessageReadyState(status)) return `${STATE_REFUSAL}${status.cliState}`;
  return null;
};

// ─── the server's instance ───────────────────────────────────────────────

interface IInboxRuntime {
  dispatcher: InboxDispatcher | null;
  timer: ReturnType<typeof setInterval> | null;
  unsubscribe: (() => void) | null;
}

/** Positive absence from a strict read: unreadable stores and layouts answer null. */
const liveTabsGone = async () => {
  const { readLiveTabs } = await import('@/lib/tab-lifecycle');
  const snapshot = await readLiveTabs();
  const live = new Set(snapshot.tabs.map((t) => `${t.workspaceId}/${t.tabId}`));
  return (workspaceId: string, tabId: string): boolean | null =>
    snapshot.uncertainWorkspaceIds.has(workspaceId) ? null : !live.has(`${workspaceId}/${tabId}`);
};

const g = globalThis as unknown as { __ptInboxRuntime?: IInboxRuntime };

/** The server's dispatcher dependencies (exported for the wiring test). */
export const defaultInboxDeps = async (): Promise<IInboxDispatcherDeps> => {
  const { defaultAllowGateDeps, gateSend, senderOfCaller } = await import('@/lib/tab-allowlist');
  const [{ readLayoutFile, resolveLayoutFile, collectAllTabs }, { capturePaneContent, hasSession, healCollapsedDetachedPane, isContentPendingInComposer, pressEnter }, { getStatusManager }, { withAgentDispatchLock }, { deliverPrompt }, { getLedgerStore }, { appendDelivered }, { messageQueueOn }] = await Promise.all([
    import('@/lib/layout-store'),
    import('@/lib/tmux'),
    import('@/lib/status-manager'),
    import('@/lib/agent-dispatch-policy'),
    import('@/lib/agent-prompt-delivery'),
    import('@/lib/ledger-store'),
    import('@/lib/tab-event-router'),
    import('@/lib/delivery-switches'),
  ]);
  return {
    now: () => Date.now(),
    mutate: mutateInbox,
    // A read that never writes: `getLayout` replaces an unreadable layout with a
    // default one, which fires a close for every tab. An unreadable layout here
    // is just "not found", and `tabGone` then refuses rather than drops.
    findTab: async (workspaceId, tabId) => {
      const layout = await readLayoutFile(resolveLayoutFile(workspaceId));
      return layout ? collectAllTabs(layout.root).find((tab) => tab.id === tabId) ?? null : null;
    },
    tabGone: async (workspaceId, tabId) => {
      try {
        return (await liveTabsGone())(workspaceId, tabId);
      } catch {
        return null; // the workspace list itself is unreadable
      }
    },
    hasSession,
    status: (tabId) => getStatusManager().getAllForClient()[tabId],
    waitingAtPrompt: (tabId) => getStatusManager().isWaitingAtPrompt(tabId),
    halted: (tabId) => getStatusManager().isHaltedByUsageLimit(tabId),
    // The pane as it stands, as `tab send` reads it: a resize makes a TUI with a long history redraw, and a capture
    // taken mid-redraw shows no composer, so the tab would read as holding text on every look.
    capture: (sessionName) => capturePaneContent(sessionName, { escapes: true }),
    healCollapsedPane: healCollapsedDetachedPane,
    withDispatchLock: (workspaceId, tab, work) => withAgentDispatchLock(workspaceId, tab, work),
    deliver: deliverPrompt,
    isPending: isContentPendingInComposer,
    // Inbox notices keep their own delivery and receipts (consult ruling 3); the log records each with its class. A
    // queued `tab send` is recorded as the send it replaces, with its header.
    recordDelivered: (item) => appendDelivered(getLedgerStore().tabEvents, item.kind === 'message' && item.message
      ? { workspaceId: item.targetWorkspaceId, tabId: item.targetTabId, kind: 'tab-send', text: `${item.line}\n${item.message.body}`, class: 'urgent' }
      : { workspaceId: item.targetWorkspaceId, tabId: item.targetTabId, kind: item.kind, text: item.line, class: classifyWake(item.kind) },
    Date.now()),
    window: getCoordinatorWindow,
    pressEnter,
    messageQueueEnabled: messageQueueOn,
    observeComposer: (seat, reading) => getStatusManager().observeHeldComposer(seat, reading),
    tellSender: ({ workspaceId, tabId, text }) => getStatusManager().routeTabEvent({ workspaceId, tabId, kind: 'message-refused', text, class: 'urgent' }),
    allowGate: async (item) => {
      const deps = defaultAllowGateDeps();
      const { fromWorkspaceId, fromTabId, fromIdentity, body } = item.message;
      return gateSend(deps, {
        cls: 'tab-send', tabId: item.targetTabId, text: body,
        sender: () => senderOfCaller(deps, { admin: false, workspaceId: fromWorkspaceId, tabId: fromTabId, identity: fromIdentity ?? 'none' }),
      });
    },
  };
};

export interface IStartInboxOptions {
  /**
   * Ticks are skipped until this settles, or until `firstTickMaxWaitMs` passes
   * (then the inbox starts anyway and logs it). The server passes the first boot
   * drain of the hook spool: until it has run, a tab whose `prompt-submit` was
   * spooled during the restart still looks ready (ADR-0020).
   */
  firstTickAfter?: Promise<unknown>;
  firstTickMaxWaitMs?: number;
}

/** Resolves when `gate` settles or `maxWaitMs` passes, whichever is first; says which. */
const waitForGate = (gate: Promise<unknown>, maxWaitMs: number): Promise<'settled' | 'timed-out'> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timed-out'), maxWaitMs);
    timer.unref?.();
    const settle = () => {
      clearTimeout(timer);
      resolve('settled');
    };
    gate.then(settle, settle);
  });

export const startInbox = async (options: IStartInboxOptions = {}): Promise<void> => {
  if (g.__ptInboxRuntime) return;
  // Claimed before the first await, so two concurrent starts cannot both pass.
  const runtime: IInboxRuntime = { dispatcher: null, timer: null, unsubscribe: null };
  g.__ptInboxRuntime = runtime;
  const dispatcher = new InboxDispatcher(await defaultInboxDeps());
  const { onTabClosed } = await import('@/lib/tab-lifecycle');
  // Stopped while starting: install nothing, or a timer would tick on a slot nobody holds.
  if (g.__ptInboxRuntime !== runtime) return;
  runtime.dispatcher = dispatcher;
  // Listen first, then the boot pass: a close in between is caught either way (drops are idempotent).
  runtime.unsubscribe = onTabClosed(({ workspaceId, tabId }) => {
    dispatcher.dropForTab(workspaceId, tabId).then((dropped) => {
      if (dropped.length) log.info({ tabId, dropped: dropped.map((i) => i.id) }, 'inbox dropped: target tab closed');
    }).catch((err) => log.warn(`inbox drop failed for ${tabId}: ${err instanceof Error ? err.message : err}`));
  });
  try {
    const gone = await liveTabsGone();
    const dropped = await dispatcher.dropGoneTargets((ws, tab) => gone(ws, tab) === true);
    if (dropped.length) log.info({ dropped: dropped.map((i) => i.id) }, 'inbox boot pass: target tabs closed while down');
  } catch (err) {
    log.warn(`inbox boot pass skipped: ${err instanceof Error ? err.message : err}`);
  }
  try {
    const held = await dispatcher.holdClaimed();
    if (held.length) {
      log.info({ held: held.map((i) => i.id) }, 'inbox boot pass: items claimed before the stop are held');
      // Prompt stalls (B2): a held composer of such a tab is told with these lines named; nothing is typed again.
      (await import('@/lib/status-manager')).getStatusManager().noteUncertainDeliveries(held);
    }
  } catch (err) {
    log.warn(`inbox boot pass for claimed items skipped: ${err instanceof Error ? err.message : err}`);
  }
  if (g.__ptInboxRuntime !== runtime) return;
  let gateOpen = !options.firstTickAfter;
  if (options.firstTickAfter) {
    const maxWaitMs = options.firstTickMaxWaitMs ?? INBOX_FIRST_TICK_MAX_WAIT_MS;
    // Awaited once, in the background: the boot drain starts only after the server listens.
    void waitForGate(options.firstTickAfter, maxWaitMs).then((outcome) => {
      if (outcome === 'timed-out') {
        log.warn(`inbox: the first boot drain of the hook spool took over ${maxWaitMs} ms; the inbox starts anyway`);
      }
      gateOpen = true;
    });
  }
  let lastTickError: string | null = null;
  const timer = setInterval(() => {
    if (!gateOpen) return;
    dispatcher.tick().then(() => { lastTickError = null; }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      // A corrupt inbox fails every tick; say so once per distinct cause.
      if (message !== lastTickError) log.warn(`inbox tick failed: ${message}`);
      lastTickError = message;
    });
  }, INBOX_TICK_MS);
  timer.unref?.();
  runtime.timer = timer;
};

/** Stop ticking, and wait for a delivery in flight to be recorded before shutdown. */
export const stopInbox = async (): Promise<void> => {
  const runtime = g.__ptInboxRuntime;
  if (!runtime) return;
  g.__ptInboxRuntime = undefined;
  if (runtime.timer) clearInterval(runtime.timer);
  runtime.unsubscribe?.();
  await runtime.dispatcher?.idle();
};
