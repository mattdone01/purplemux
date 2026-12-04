import { createHash } from 'crypto';
import { aedtClock } from '@/components/features/mission-control/board-model';
import { alertFor, type TAlertDraft } from '@/lib/alert-policy';
import type { TInboxPreflight } from '@/lib/inbox-dispatcher';
import { INBOX_MAX_AGE_MS, INBOX_RETENTION_MS, type IEnqueueRequest } from '@/lib/inbox-store';
import { renderInboxLine, type IMissionFields, type TMissionUnreceivedReason } from '@/lib/inbox-templates';
import { createLogger } from '@/lib/logger';
import type { IMissionWatchAnswer, MissionControlStore } from '@/lib/mission-control-store';
import {
  DELETE_LINE_WAITING, closeLostWork, closeOfDeletedItems, deleteRecordText, tellOwnerChatOfDelete, type IOwnerChatLineDeps,
} from '@/lib/mission-deleted-workspaces';
import { aedtDayRange } from '@/lib/mission-receipt-day';
import { endedLineOutcome, type IMissionReceiverView } from '@/lib/mission-receipts';
import type { TMissionReceiverEvent } from '@/lib/mission-receiver-events';
import type { IWatchdogSwitches } from '@/lib/mission-watchdog-config';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IWorkspaceDeletion } from '@/lib/workspace-deletions';
import type { IInboxItem } from '@/types/inbox';

// The receipt watchdog (mc-receipts design §3, §4, §8; R2b). Every due time comes from stored stamps, never from a
// timer, so a restart loses nothing: a step due during downtime fires once at the first pass after boot. Each step is
// a row of `mission_receipt_steps`, inserted `pending` before its action and given its outcome after; a key that
// exists is never acted again, and a `pending` key found at boot becomes `uncertain`. The faces read red from the
// stamps, not from the steps, so a step that failed never hides an answer.
//
// What it types (server-made fields only, ADR-0012): line 2, the reminder, to the receiver; line 3 to the Scrum
// Master; line 4, the daily nudge; line 5, the receipt due; and for a deleted workspace, one line to the owner-chat
// holder. It never closes the backlog of deleted workspaces itself: only a workspace with G3's delete record, whose
// close failed at the delete, is closed here.

const log = createLogger('mission-receipt-watchdog');

const MINUTE_MS = 60_000;
export const WATCHDOG_TICK_MS = 15_000;
export const RETYPE_AFTER_MS = 2 * MINUTE_MS;
export const ALARM_AFTER_MS = 5 * MINUTE_MS;
export const ALARM_AFTER_RETYPE_MS = 3 * MINUTE_MS;
export const REPEAT_EVERY_MS = 30 * MINUTE_MS;
export const RECEIPT_DUE_MS = 5 * MINUTE_MS;
export const UNRESOLVED_EVERY_MS = 24 * 60 * MINUTE_MS;
/** A second report of one compaction or restart (a compaction sends PostCompact and a SessionStart) inside this is the same. */
export const EVENT_COALESCE_MS = 2 * MINUTE_MS;

/** The inbox keys of the watchdog's lines; the Mission Control preflight sends these to {@link MissionReceiptWatchdog.preflight}. */
export const RECEIPT_NOTICE_KEYS = {
  reminder: 'mission:reminder:',
  unreceived: 'mission:unreceived:',
  nudge: 'mission:nudge:',
  receiptDue: 'mission:receipt-due:',
  orphaned: 'mission:orphaned:',
  deleted: 'mission:ws-deleted:',
  baseline: 'mission:baseline:',
} as const;

/** A G3 record the delete wrote after the owner confirmed in the dialog: the only one the watchdog closes from. */
export const isConfirmedDelete = (record: IWorkspaceDeletion): boolean =>
  record.recordedBy === 'delete' && record.closeMissionWork === true;

/** The first start's own row: its absence, not an empty step table, marks the first start (R2b r1 #6). */
export const BASELINE_KEY = 'f:baseline';

export const isReceiptNotice = (item: Pick<IInboxItem, 'dedupeKey'>): boolean =>
  Object.values(RECEIPT_NOTICE_KEYS).some((prefix) => item.dedupeKey.startsWith(prefix));

export type TWatchdogStore = Pick<MissionControlStore,
  | 'watchAnswers' | 'receiptStepKeys' | 'beginReceiptStep' | 'finishReceiptStep' | 'retakeReceiptStep'
  | 'receiptStepOutcome' | 'markPendingReceiptSteps' | 'closeDeletedWorkspace' | 'workspacesWithOpenWork' | 'waitingWorkspaceSteps'
  | 'deletedWorkspaceItems' | 'replaceReceiptStepOutcome' | 'lineSteps'>;

/** The 30-minute window of `now`: a receiver gets one repeat line, and the owner one repeat push, per window (R2b r1 #4, r2 #2). */
export const repeatWindow = (now: number): number => Math.floor(now / REPEAT_EVERY_MS);

/** An owner answer not picked up past its alarm time: what the owner's push counts. */
const unreceivedPastAlarm = (answer: IMissionWatchAnswer, now: number): boolean =>
  answer.owner && answer.receipt.receivedAt === null && answer.receipt.state !== 'orphaned' && answer.receipt.closedAs === null
  && now >= answer.receipt.answeredAt + ALARM_AFTER_MS;

export interface IReceiptWatchdogDeps {
  now: () => number;
  store: () => TWatchdogStore;
  switches: () => Promise<IWatchdogSwitches>;
  /** Who receives each answer now, and which workspaces a strict read lists (`listed` null: unreadable). */
  receivers: () => Promise<IMissionReceiverView>;
  role: (role: 'owner-chat' | 'scrum-master') => Promise<TRoleResolution>;
  enqueue: (request: IEnqueueRequest<'mission'>) => Promise<{ item: IInboxItem; created: boolean }>;
  /** The inbox items now, read each pass to settle the steps whose line the inbox held (R2d); a failed read throws. */
  inboxItems: () => Promise<IInboxItem[]>;
  push: (draft: TAlertDraft) => Promise<unknown>;
  /** Display only: the push names the workspace. */
  workspaceName: (workspaceId: string) => Promise<string | null>;
  /** G3's delete records, read strictly: an unreadable file throws, and absence is then not a delete. */
  deletions: () => Promise<IWorkspaceDeletion[]>;
  setInterval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (timer: ReturnType<typeof setInterval>) => void;
}

/** What one planned step does. `reminder`: line 2; `alarm`: the push and line 3; `repeat`: line 2 and the push. */
export type TPlannedKind = 'reminder' | 'alarm' | 'repeat' | 'receipt-due' | 'unresolved';

export interface IPlannedStep {
  key: string;
  step: string;
  kind: TPlannedKind;
  answer: IMissionWatchAnswer;
}

const stepAt = (answer: IMissionWatchAnswer, step: string): number | null =>
  answer.receipt.steps.find((row) => row.step === step)?.at ?? null;

const eventRef = (event: TMissionReceiverEvent): string =>
  (event.kind === 'rebind' ? `rebind:${event.generation}` : `${event.kind}:${event.at}`);

const eventReaches = (event: TMissionReceiverEvent, answer: IMissionWatchAnswer): boolean =>
  (event.kind === 'rebind'
    ? event.runId === answer.runId
    : event.workspaceId === answer.workspaceId && event.tabId === answer.receipt.receiver.tabId);

/**
 * The steps due now (design §3 table), pure: owner answers get every step; a server writer's answer gets `retype`,
 * `event` and `repeat` only. An orphaned answer gets none (its workspace is §8's). A repeat or a daily count missed
 * during downtime fires once, as its latest number.
 */
export const planSteps = (
  answers: readonly IMissionWatchAnswer[],
  keys: ReadonlySet<string>,
  events: readonly TMissionReceiverEvent[],
  now: number,
): IPlannedStep[] => {
  const planned: IPlannedStep[] = [];
  const add = (answer: IMissionWatchAnswer, step: string, kind: TPlannedKind): void => {
    const key = `a:${answer.answerId}:${step}`;
    if (!keys.has(key)) planned.push({ key, step, kind, answer });
  };
  for (const answer of answers) {
    const receipt = answer.receipt;
    if (receipt.state === 'orphaned' || receipt.closedAs !== null) continue;
    if (receipt.receivedAt === null) {
      const retypeAt = stepAt(answer, 'retype');
      if (now >= receipt.answeredAt + RETYPE_AFTER_MS) add(answer, 'retype', 'reminder');
      for (const event of events) if (eventReaches(event, answer)) add(answer, `event:${eventRef(event)}`, 'reminder');
      const alarmAt = stepAt(answer, 'alarm');
      if (answer.owner && retypeAt !== null && now >= Math.max(receipt.answeredAt + ALARM_AFTER_MS, retypeAt + ALARM_AFTER_RETYPE_MS)) {
        add(answer, 'alarm', 'alarm');
      }
      const base = answer.owner ? alarmAt : retypeAt;
      const n = base === null ? 0 : Math.floor((now - base) / REPEAT_EVERY_MS);
      if (n >= 1) add(answer, `repeat:${n}`, answer.owner ? 'repeat' : 'reminder');
      continue;
    }
    if (!answer.owner) continue;
    if (receipt.receivedVia === 'read' && receipt.acknowledgedAt === null && now >= receipt.receivedAt + RECEIPT_DUE_MS) {
      add(answer, 'receipt-due', 'receipt-due');
    }
    const days = Math.floor((now - receipt.receivedAt) / UNRESOLVED_EVERY_MS);
    if (days >= 1 && receipt.state !== 'pinned') add(answer, `unresolved:${days}`, 'unresolved');
  }
  return planned;
};

/** Line 3's reason (design §2): a server enum. A typed line not acted on is `not-read`; one not yet typed, `receiver-busy`. */
export const unreceivedReason = (answer: IMissionWatchAnswer): TMissionUnreceivedReason => {
  if (answer.receipt.receiver.tabId === null) return 'no-live-receiver';
  return answer.receipt.deliveredAt !== null ? 'not-read' : 'receiver-busy';
};

const minutesSince = (at: number, now: number): number => Math.max(0, Math.floor((now - at) / MINUTE_MS));

/** The push text (design §2): one answer names its title and time; more name the count and the oldest. */
export const unreceivedPushBody = (answers: readonly IMissionWatchAnswer[], now: number): string => {
  const oldest = answers[0];
  return answers.length === 1
    ? `Your answer on "${oldest.title}" (${aedtClock(oldest.receipt.answeredAt)}) has not been picked up after ${minutesSince(oldest.receipt.answeredAt, now)} min.`
    : `${answers.length} of your answers have not been picked up; oldest "${oldest.title}"`;
};

/** The phone fallback's text (R2b additions): the title only, never the answer text or an amount. */
export const phoneFallbackText = (title: string): string => `your answer on ${title} has not been picked up`;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * How far back a pass reads the steps that wait on a line (R2d). The inbox holds a mission line at the latest 24 h after
 * it queued it, and keeps a held item 7 days after the hold, so a person may retry it until then.
 */
export const LINE_STEP_WINDOW_MS = INBOX_MAX_AGE_MS + INBOX_RETENTION_MS + 24 * 60 * MINUTE_MS;

/** The reason a settled step carries: the line's inbox id first, so a later pass finds a held line again. */
const endedStepReason = (item: IInboxItem): string =>
  `inbox ${item.id}: ${(item.state === 'held' ? item.heldReason : item.droppedReason) ?? 'no reason recorded'}`;
const heldLineId = (reason: string | null): string | null => /^inbox (\S+): /.exec(reason ?? '')?.[1] ?? null;

/** The outcome of an owner-chat line whose count read 0 at paste time: nothing typed (R2c). */
export const COUNT_ZERO_OUTCOME = 'dropped:count-zero';

/** The owner answers of a gone workspace that are still open: answered, not closed, and `orphaned` (design §8). */
export const orphanedOpenAnswers = (answers: readonly IMissionWatchAnswer[], workspaceId: string): IMissionWatchAnswer[] =>
  answers.filter((answer) => answer.owner && answer.workspaceId === workspaceId && answer.receipt.state === 'orphaned');

/** The orphaned line's fields from the open answers, or null at 0: one source for the pass and the paste (R2c). */
export const orphanedLineFields = (answers: readonly IMissionWatchAnswer[], workspaceId: string): IMissionFields | null => {
  const open = orphanedOpenAnswers(answers, workspaceId);
  if (open.length === 0) return null;
  return {
    event: 'orphaned', answerId: open[0].answerId, workspaceId, count: open.length,
    noReceipt: open.filter((answer) => answer.receipt.receivedAt === null).length,
  };
};

/** The record id a rendered mission line names (`[purplemux mission <id>] …`), or null. */
const lineRecordId = (line: string): string | null => /^\[purplemux mission (\S+)\]/.exec(line)?.[1] ?? null;

type TPreflightVerdict = Awaited<ReturnType<TInboxPreflight>>;

export class MissionReceiptWatchdog {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private booted = false;
  private stopping = false;
  private events: TMissionReceiverEvent[] = [];
  private lastEventAt = new Map<string, number>();

  constructor(private readonly deps: IReceiptWatchdogDeps) {}

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = this.deps.setInterval(() => void this.tick(), WATCHDOG_TICK_MS);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) this.deps.clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => {});
  }

  /** A receiver event (§4): queued for the next pass, which runs at once. One compaction reported twice counts once. */
  report(event: TMissionReceiverEvent): void {
    if (event.kind !== 'rebind') {
      const key = `${event.kind}:${event.workspaceId}:${event.tabId}`;
      const last = this.lastEventAt.get(key);
      if (last !== undefined && event.at - last < EVENT_COALESCE_MS) return;
      this.lastEventAt.set(key, event.at);
    }
    this.events.push(event);
    void this.tick();
  }

  /** One pass at a time; a pass asked for while one runs joins it. Never throws. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    if (this.running) return this.running;
    this.running = this.pass().catch((err) => {
      log.error({ err }, 'receipt watchdog pass failed');
    }).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<void> {
    const store = this.deps.store();
    // R2d: the settle types nothing, so it runs while the watchdog is off too; an off period never strands a step on a
    // line that ended (R2d review r1, nit).
    await this.settleLineSteps(store, this.deps.now());
    const switches = await this.deps.switches();
    if (!switches.enabled) {
      // Off: nothing is typed or pushed, and an event is not kept for later. The faces still read red from the stamps.
      this.events = [];
      return;
    }
    let firstStart = false;
    if (!this.booted) {
      const uncertain = store.markPendingReceiptSteps();
      if (uncertain) log.warn({ uncertain }, 'receipt steps left pending by the last process are now uncertain; none is acted again');
      // The first start is the absence of its own row, never an empty table: a delete line written while the watchdog
      // was off must not skip the baseline (R2b r1 #6).
      firstStart = store.receiptStepOutcome(BASELINE_KEY) === null;
      this.booted = true;
    }
    const now = this.deps.now();
    const view = await this.deps.receivers();
    const answers = store.watchAnswers(now, view);
    const events = this.events;
    this.events = [];
    const planned = planSteps(answers, store.receiptStepKeys(), events, now);
    if (firstStart) await this.baseline(store, planned, answers, now);
    else await this.act(store, planned, answers, switches, now);
    await this.deletedWorkspaces(store, view, answers, now);
    await this.retellDeletes(store, now);
  }

  private begin(store: TWatchdogStore, step: IPlannedStep, targetTabId: string | null, now: number, outcome?: string): boolean {
    return store.beginReceiptStep({
      key: step.key, answerId: step.answer.answerId, workspaceId: step.answer.workspaceId, step: step.step, targetTabId, at: now,
    }, outcome);
  }

  /**
   * First start (design §3): every step already due is written `baseline` with no action, and one line tells the
   * Scrum Master the counts. Their later steps (repeats, daily counts) run on their clocks.
   */
  private async baseline(store: TWatchdogStore, planned: readonly IPlannedStep[], answers: readonly IMissionWatchAnswer[], now: number): Promise<void> {
    for (const step of planned) this.begin(store, step, step.answer.receipt.receiver.tabId, now, 'baseline');
    // The alarm is due 5 min after the answer: one already past is baseline too, so the first pass after the first
    // start does not push for it (R2b r1 #5). Its 30-minute repeats run from this row.
    for (const answer of answers) {
      if (!unreceivedPastAlarm(answer, now) || planned.some((step) => step.key === `a:${answer.answerId}:alarm`)) continue;
      this.begin(store, { key: `a:${answer.answerId}:alarm`, step: 'alarm', kind: 'alarm', answer }, answer.receipt.receiver.tabId, now, 'baseline');
    }
    const owners = answers.filter((answer) => answer.owner);
    const notReceived = owners.filter((answer) => answer.receipt.state === 'late' || answer.receipt.state === 'no-receiver').length;
    const overdue = owners.filter((answer) => answer.receipt.state === 'overdue' || answer.receipt.state === 'pin-ended').length;
    const recordId = `baseline-${createHash('sha256').update(`baseline:${now}`).digest('hex').slice(0, 32)}`;
    const sm = await this.deps.role('scrum-master');
    const target = sm.status === 'held' && sm.holder.live !== false ? sm.holder : null;
    const key = BASELINE_KEY;
    store.beginReceiptStep({ key, answerId: null, workspaceId: target?.workspaceId ?? '-', step: 'baseline', targetTabId: target?.tabId ?? null, at: now });
    log.info({ steps: planned.length, notReceived, overdue }, 'receipt watchdog first start: due steps written as baseline');
    if (notReceived + overdue === 0) return store.finishReceiptStep(key, 'skipped:nothing-due');
    if (!target) return store.finishReceiptStep(key, 'skipped:scrum-master-unheld', sm.status === 'unheld' ? sm.reason : 'holder-not-live');
    store.finishReceiptStep(key, await this.queue({
      kind: 'mission', targetWorkspaceId: target.workspaceId, targetTabId: target.tabId, dedupeKey: `${RECEIPT_NOTICE_KEYS.baseline}${recordId}`,
      fields: { event: 'baseline', recordId, notReceived, overdue },
    }));
  }

  /**
   * R2d: a step reads the end of its line. A line the inbox held (after 30 refusals, after 24 h, or a paste that cannot
   * be typed again) moves its step from `queued:<id>` to `held:<cause>`; a line it dropped (the tab closed, the line went
   * stale) to `dropped:<cause>`; a line its paste-time check refused to `rejected:<cause>`. R2c's `dropped:count-zero` is
   * written at the paste, so its step is no longer queued here. The step stays held: a step key is acted once,
   * and the inbox never retries a held mission line by itself. A repeating step (a repeat window, a daily nudge, an
   * unresolved day) gets a new key and a new line on its next due pass. Only a person acts on a held line: a retry puts
   * it back in the queue, and its step reads `queued:<id>` again. An unreadable inbox changes nothing on this pass.
   */
  private async settleLineSteps(store: TWatchdogStore, now: number): Promise<void> {
    let items: Map<string, IInboxItem>;
    try {
      items = new Map((await this.deps.inboxItems()).filter((item) => item.kind === 'mission').map((item) => [item.id, item]));
    } catch (err) {
      log.warn(`receipt steps not settled: the inbox cannot be read: ${errorText(err)}`);
      return;
    }
    for (const step of store.lineSteps(now - LINE_STEP_WINDOW_MS)) {
      if (step.outcome.startsWith('queued:')) {
        const item = items.get(step.outcome.slice('queued:'.length));
        const ended = item ? endedLineOutcome(item) : null;
        if (item && ended) store.replaceReceiptStepOutcome(step.key, [step.outcome], ended, endedStepReason(item));
        continue;
      }
      // A held line a person retried: queued again or typed, the step reads queued:<id>; ended again with another
      // cause between two passes (a retry refused in under 15 s), the step reads that cause (R2d review r1, ruling 3).
      const itemId = heldLineId(step.reason);
      const item = itemId === null ? undefined : items.get(itemId);
      if (!item) continue;
      if (item.state === 'queued' || item.state === 'delivered') {
        store.replaceReceiptStepOutcome(step.key, [step.outcome], `queued:${item.id}`, null);
        continue;
      }
      const ended = endedLineOutcome(item);
      const reason = endedStepReason(item);
      if (ended && (ended !== step.outcome || reason !== step.reason)) store.replaceReceiptStepOutcome(step.key, [step.outcome], ended, reason);
    }
  }

  /** Queue one line: `queued:<inbox id>` (a line still waiting under the same key covers this one), or `failed:<reason>`. */
  private async queue(request: IEnqueueRequest<'mission'>): Promise<string> {
    try {
      return `queued:${(await this.deps.enqueue(request)).item.id}`;
    } catch (err) {
      log.warn({ dedupeKey: request.dedupeKey }, `receipt line not queued: ${errorText(err)}`);
      return `failed:${errorText(err)}`;
    }
  }

  private async act(
    store: TWatchdogStore,
    planned: readonly IPlannedStep[],
    answers: readonly IMissionWatchAnswer[],
    switches: IWatchdogSwitches,
    now: number,
  ): Promise<void> {
    const reminded = await this.reminders(store, planned.filter((step) => step.kind === 'reminder' || step.kind === 'repeat'), answers, now);
    // A repeat counts toward the owner's push only when this pass took its row.
    await this.alarms(store, planned.filter((step) => step.kind === 'alarm'), planned.filter((step) => step.kind === 'repeat' && reminded.has(step.key)), answers, switches, now);
    await this.receiptsDue(store, planned.filter((step) => step.kind === 'receipt-due'), now);
    await this.nudges(store, planned.filter((step) => step.kind === 'unresolved'), answers, now);
  }

  /**
   * Line 2: every reminder due for one receiver in one pass shares one line (`mission:reminder:<tabId>`). With no live
   * receiver the step is `skipped:no-live-receiver`. A 30-minute repeat types a line only when it takes the receiver's
   * window row `t:<tabId>:repeat:<window>`, so a receiver gets one repeat line per 30 min however many answers repeat
   * (R2b r1 #4); a repeat in a window already typed is `counted:<that row>`. Answers the keys this pass took.
   */
  private async reminders(store: TWatchdogStore, steps: readonly IPlannedStep[], answers: readonly IMissionWatchAnswer[], now: number): Promise<Set<string>> {
    const took = new Set<string>();
    const byTab = new Map<string, IPlannedStep[]>();
    for (const step of steps) {
      const tabId = step.answer.receipt.receiver.tabId;
      if (tabId === null) {
        if (this.begin(store, step, null, now)) {
          store.finishReceiptStep(step.key, 'skipped:no-live-receiver');
          took.add(step.key);
        }
        continue;
      }
      const key = `${step.answer.workspaceId}/${tabId}`;
      byTab.set(key, [...(byTab.get(key) ?? []), step]);
    }
    for (const group of byTab.values()) {
      const { workspaceId } = group[0].answer;
      const tabId = group[0].answer.receipt.receiver.tabId as string;
      const taken = group.filter((step) => this.begin(store, step, tabId, now));
      for (const step of taken) took.add(step.key);
      if (taken.length === 0) continue;
      const repeats = taken.filter((step) => step.step.startsWith('repeat:'));
      const firsts = taken.filter((step) => !step.step.startsWith('repeat:'));
      const windowKey = `t:${tabId}:repeat:${repeatWindow(now)}`;
      const repeatLine = repeats.length > 0
        && store.beginReceiptStep({ key: windowKey, answerId: null, workspaceId, step: 'repeat', targetTabId: tabId, at: now });
      if (repeats.length > 0 && !repeatLine) for (const step of repeats) store.finishReceiptStep(step.key, `counted:${windowKey}`);
      if (firsts.length === 0 && !repeatLine) continue;
      const waiting = answers.filter((answer) => answer.workspaceId === workspaceId && answer.receipt.receiver.tabId === tabId
        && answer.receipt.receivedAt === null && answer.receipt.state !== 'orphaned');
      const oldest = waiting[0] ?? taken[0].answer;
      const outcome = await this.queue({
        kind: 'mission', targetWorkspaceId: workspaceId, targetTabId: tabId, dedupeKey: `${RECEIPT_NOTICE_KEYS.reminder}${tabId}`,
        fields: { event: 'reminder', answerId: oldest.answerId, workspaceId, count: Math.max(1, waiting.length), oldestAt: oldest.receipt.answeredAt },
      });
      for (const step of [...firsts, ...(repeatLine ? repeats : [])]) store.finishReceiptStep(step.key, outcome);
      if (repeatLine) store.finishReceiptStep(windowKey, outcome);
    }
    return took;
  }

  /**
   * The 5-minute alarm and its 30-minute repeats (design §3 "No storm"), with the phone fallback when on (R2b
   * additions). A first alarm always pushes, once per answer (R2b r2 #2). The 30-minute repeats share one owner push
   * per window (`o:push:<window>`, R2b r1 #4); a pass that pushes for an alarm and has a repeat due takes that window
   * too. A pass sends at most one push of each kind, naming the count of the owner's answers not picked up past their
   * alarm and the oldest. Line 3 goes for every first alarm, to the Scrum Master, one per workspace.
   */
  private async alarms(
    store: TWatchdogStore,
    alarms: readonly IPlannedStep[],
    repeats: readonly IPlannedStep[],
    answers: readonly IMissionWatchAnswer[],
    switches: IWatchdogSwitches,
    now: number,
  ): Promise<void> {
    const taken = alarms.filter((step) => this.begin(store, step, null, now));
    const pushKey = `o:push:${repeatWindow(now)}`;
    const windowTaken = repeats.length > 0
      && store.beginReceiptStep({ key: pushKey, answerId: null, workspaceId: '-', step: 'push', targetTabId: null, at: now });
    if (taken.length > 0 || windowTaken) {
      const waiting = answers.filter((answer) => unreceivedPastAlarm(answer, now));
      const pushed = (waiting.length ? waiting : [...taken, ...repeats].map((step) => step.answer))
        .filter((answer, index, all) => all.findIndex((other) => other.answerId === answer.answerId) === index)
        .sort((a, b) => a.receipt.answeredAt - b.receipt.answeredAt);
      let pushOutcome = `delivered:${now}`;
      try {
        await this.pushUnreceived(pushed, switches, now);
      } catch (err) {
        pushOutcome = `failed:${errorText(err)}`;
        log.warn(`mission-unreceived push failed: ${errorText(err)}`);
      }
      for (const step of taken) store.finishReceiptStep(step.key, pushOutcome);
      if (windowTaken) store.finishReceiptStep(pushKey, pushOutcome);
    }
    await this.tellScrumMaster(taken, now);
  }

  private async pushUnreceived(answers: readonly IMissionWatchAnswer[], switches: IWatchdogSwitches, now: number): Promise<void> {
    const oldest = answers[0];
    const workspaceName = await this.deps.workspaceName(oldest.workspaceId).catch(() => null) ?? '';
    const base = {
      tabId: oldest.receipt.receiver.tabId ?? '', workspaceId: oldest.workspaceId, workspaceName, tabName: '', providerId: 'claude' as const,
      isOrchestrator: oldest.receipt.receiver.reason === 'orchestrator', at: now, itemId: oldest.itemId,
    };
    await this.deps.push(alertFor({ ...base, kind: 'mission-unreceived', detail: unreceivedPushBody(answers, now) }));
    // The installed phone build drops a kind it does not know (design M9): the same alarm also goes out as a kind it shows.
    if (switches.phoneFallback) await this.deps.push(alertFor({ ...base, kind: 'attention-opened', itemTitle: phoneFallbackText(oldest.title) }));
  }

  /** Line 3 (design §2): the Scrum Master by its role, never a workspace name; one line per workspace per pass. */
  private async tellScrumMaster(alarms: readonly IPlannedStep[], now: number): Promise<void> {
    if (alarms.length === 0) return;
    const sm = await this.deps.role('scrum-master');
    if (sm.status !== 'held' || sm.holder.live === false) {
      log.warn({ answers: alarms.map((step) => step.answer.answerId) }, `line 3 not typed: nobody holds scrum-master (${sm.status === 'unheld' ? sm.reason : 'holder-not-live'})`);
      return;
    }
    const oldestByWorkspace = new Map<string, IMissionWatchAnswer>();
    for (const { answer } of alarms) {
      const known = oldestByWorkspace.get(answer.workspaceId);
      if (!known || answer.receipt.answeredAt < known.receipt.answeredAt) oldestByWorkspace.set(answer.workspaceId, answer);
    }
    for (const answer of oldestByWorkspace.values()) {
      await this.queue({
        kind: 'mission', targetWorkspaceId: sm.holder.workspaceId, targetTabId: sm.holder.tabId,
        dedupeKey: `${RECEIPT_NOTICE_KEYS.unreceived}${answer.answerId}`,
        fields: {
          event: 'unreceived', answerId: answer.answerId, workspaceId: answer.workspaceId, answeredAt: answer.receipt.answeredAt,
          minutes: minutesSince(answer.receipt.answeredAt, now), reason: unreceivedReason(answer),
        },
      });
    }
  }

  /** Line 5: to the tab that read the answer and sent no receipt; one line per tab per pass. No push. */
  private async receiptsDue(store: TWatchdogStore, steps: readonly IPlannedStep[], now: number): Promise<void> {
    const byTab = new Map<string, IPlannedStep[]>();
    for (const step of steps) {
      const tabId = step.answer.receipt.receivedBy?.tabId ?? null;
      if (tabId === null) {
        if (this.begin(store, step, null, now)) store.finishReceiptStep(step.key, 'skipped:reader-not-recorded');
        continue;
      }
      byTab.set(`${step.answer.workspaceId}/${tabId}`, [...(byTab.get(`${step.answer.workspaceId}/${tabId}`) ?? []), step]);
    }
    for (const group of byTab.values()) {
      const tabId = group[0].answer.receipt.receivedBy?.tabId as string;
      const taken = group.filter((step) => this.begin(store, step, tabId, now));
      if (taken.length === 0) continue;
      const first = taken[0].answer;
      const outcome = await this.queue({
        kind: 'mission', targetWorkspaceId: first.workspaceId, targetTabId: tabId, dedupeKey: `${RECEIPT_NOTICE_KEYS.receiptDue}${tabId}`,
        fields: { event: 'receipt-due', answerId: first.answerId, readAt: first.receipt.receivedAt as number },
      });
      for (const step of taken) store.finishReceiptStep(step.key, outcome);
    }
  }

  /** `unresolved:<n>` counts toward the receiver's nudge; line 4 goes once per tab per AEDT day (`t:<tabId>:nudge:<day>`). */
  private async nudges(store: TWatchdogStore, steps: readonly IPlannedStep[], answers: readonly IMissionWatchAnswer[], now: number): Promise<void> {
    const day = aedtDayRange(null, now)?.day ?? new Date(now).toISOString().slice(0, 10);
    const byTab = new Map<string, IPlannedStep[]>();
    for (const step of steps) {
      const tabId = step.answer.receipt.receiver.tabId;
      if (tabId === null) {
        if (this.begin(store, step, null, now)) store.finishReceiptStep(step.key, 'skipped:no-live-receiver');
        continue;
      }
      byTab.set(`${step.answer.workspaceId}/${tabId}`, [...(byTab.get(`${step.answer.workspaceId}/${tabId}`) ?? []), step]);
    }
    for (const group of byTab.values()) {
      const { workspaceId } = group[0].answer;
      const tabId = group[0].answer.receipt.receiver.tabId as string;
      const taken = group.filter((step) => this.begin(store, step, tabId, now));
      if (taken.length === 0) continue;
      const nudgeKey = `t:${tabId}:nudge:${day}`;
      if (store.beginReceiptStep({ key: nudgeKey, answerId: null, workspaceId, step: 'nudge', targetTabId: tabId, at: now })) {
        const overdue = answers.filter((answer) => answer.owner && answer.workspaceId === workspaceId && answer.receipt.receiver.tabId === tabId
          && (answer.receipt.state === 'overdue' || answer.receipt.state === 'pin-ended'))
          .sort((a, b) => (a.receipt.receivedAt as number) - (b.receipt.receivedAt as number));
        const oldest = overdue[0] ?? taken[0].answer;
        store.finishReceiptStep(nudgeKey, await this.queue({
          kind: 'mission', targetWorkspaceId: workspaceId, targetTabId: tabId, dedupeKey: `${RECEIPT_NOTICE_KEYS.nudge}${tabId}`,
          fields: { event: 'nudge', answerId: oldest.answerId, workspaceId, count: Math.max(1, overdue.length), oldestReceivedAt: oldest.receipt.receivedAt as number },
        }));
      }
      for (const step of taken) store.finishReceiptStep(step.key, `counted:${nudgeKey}`);
    }
  }

  /**
   * Design §8: a workspace with open work that a strict read does not list. With G3's delete record that carries the
   * dialog's confirmation (`closeMissionWork: true`), its close failed at the delete: it is finished here. Without
   * one (no record, an implicit delete, a record from before R2b or from close-deleted), step `w:<ws>:orphaned` types
   * one line to the owner-chat holder,
   * once, and waits (`skipped:owner-chat-unheld`) while nobody holds the role. The backlog is never closed here.
   */
  private async deletedWorkspaces(store: TWatchdogStore, view: IMissionReceiverView, answers: readonly IMissionWatchAnswer[], now: number): Promise<void> {
    if (view.listed === null) return;
    const listed = view.listed;
    const gone = store.workspacesWithOpenWork().filter((workspaceId) => !listed.has(workspaceId));
    if (gone.length === 0) return;
    let records: IWorkspaceDeletion[];
    try {
      records = await this.deps.deletions();
    } catch (err) {
      log.warn(`delete records unreadable (${errorText(err)}): no deleted workspace is closed or told this pass`);
      return;
    }
    for (const workspaceId of gone) {
      // Only a record the delete wrote with the owner's dialog confirmation proves a close the delete owed (R2b r2 #1).
      // Any other record (an implicit delete, a record from before R2b, one that `mission close-deleted` wrote) leaves
      // the items open: they are told once, like any orphan, and the owner-chat holder closes them.
      const record = records.find((entry) => entry.id === workspaceId && isConfirmedDelete(entry));
      try {
        if (record) await this.finishClose(store, record, now);
        else await this.tellOrphaned(store, workspaceId, answers, now);
      } catch (err) {
        log.warn({ workspaceId }, `deleted workspace not handled this pass: ${errorText(err)}`);
      }
    }
  }

  /**
   * A delete line that waited for an owner-chat holder (`w:<ws>:deleted` `skipped:owner-chat-unheld`) is typed once
   * the role is held, as the orphaned step is (R2b r1 #1). Its counts come from what the delete closed.
   */
  private async retellDeletes(store: TWatchdogStore, now: number): Promise<void> {
    const waiting = store.waitingWorkspaceSteps('deleted', DELETE_LINE_WAITING);
    if (waiting.length === 0) return;
    const lineDeps = this.ownerChatLineDeps(store);
    for (const workspaceId of waiting) {
      try {
        const close = closeOfDeletedItems(workspaceId, store.deletedWorkspaceItems(workspaceId, now));
        if (closeLostWork(close)) await tellOwnerChatOfDelete(lineDeps, close, now);
      } catch (err) {
        log.warn({ workspaceId }, `the waiting delete line was not typed this pass: ${errorText(err)}`);
      }
    }
  }

  private ownerChatLineDeps(store: TWatchdogStore): IOwnerChatLineDeps {
    return { store: () => store, role: (role) => this.deps.role(role), enqueue: this.deps.enqueue };
  }

  private async finishClose(store: TWatchdogStore, record: IWorkspaceDeletion, now: number): Promise<void> {
    const close = store.closeDeletedWorkspace({
      workspaceId: record.id, name: record.name, closedAs: 'workspace-deleted',
      record: deleteRecordText(record.name, record.deletedAt, 'the owner'), closer: null, at: now,
    });
    log.info({ workspaceId: record.id, items: close.closedItemIds.length, runs: close.runs }, 'a deleted workspace\'s close finished from its delete record');
    if (closeLostWork(close)) await tellOwnerChatOfDelete(this.ownerChatLineDeps(store), close, now);
  }

  private async tellOrphaned(store: TWatchdogStore, workspaceId: string, answers: readonly IMissionWatchAnswer[], now: number): Promise<void> {
    const fields = orphanedLineFields(answers, workspaceId);
    if (!fields) return;
    const key = `w:${workspaceId}:orphaned`;
    const waiting = DELETE_LINE_WAITING;
    const outcome = store.receiptStepOutcome(key);
    const holder = await this.deps.role('owner-chat');
    const target = holder.status === 'held' && holder.holder.live !== false ? holder.holder : null;
    if (outcome === null) {
      if (!store.beginReceiptStep({ key, answerId: null, workspaceId, step: 'orphaned', targetTabId: target?.tabId ?? null, at: now })) return;
    } else if (outcome !== waiting || !target || !store.retakeReceiptStep(key, waiting, now)) {
      return;
    }
    if (!target) return store.finishReceiptStep(key, waiting, holder.status === 'unheld' ? holder.reason : 'holder-not-live');
    store.finishReceiptStep(key, await this.queue({
      kind: 'mission', targetWorkspaceId: target.workspaceId, targetTabId: target.tabId, dedupeKey: `${RECEIPT_NOTICE_KEYS.orphaned}${workspaceId}`,
      fields,
    }));
  }

  /**
   * The paste-time check of a watchdog line (design §3 "Busy included"), for the target TAB (R2b r1 #7): a reminder
   * still has an answer not received whose receiver is that tab; a receipt-due line still has an answer that tab read
   * and did not acknowledge; a nudge still has an answer not done over 24 h whose receiver is that tab. The two
   * owner-chat lines read their count again ({@link recount}). The lines to the Scrum Master report a fact and pass.
   */
  async preflight(item: IInboxItem): Promise<TPreflightVerdict> {
    const now = this.deps.now();
    if (item.dedupeKey.startsWith(RECEIPT_NOTICE_KEYS.orphaned)) return this.recount(item, 'orphaned', now);
    if (item.dedupeKey.startsWith(RECEIPT_NOTICE_KEYS.deleted)) return this.recount(item, 'deleted', now);
    const isReminder = item.dedupeKey.startsWith(RECEIPT_NOTICE_KEYS.reminder);
    const isReceiptDue = item.dedupeKey.startsWith(RECEIPT_NOTICE_KEYS.receiptDue);
    const isNudge = item.dedupeKey.startsWith(RECEIPT_NOTICE_KEYS.nudge);
    if (!isReminder && !isReceiptDue && !isNudge) return { ok: true };
    // The receiver of each answer now, as the pass that typed the line read it.
    const view = await this.deps.receivers();
    const forTab = this.deps.store().watchAnswers(now, view).filter((answer) => answer.workspaceId === item.targetWorkspaceId);
    const receivedHere = (answer: IMissionWatchAnswer): boolean => answer.receipt.receiver.tabId === item.targetTabId;
    if (isReminder) {
      return forTab.some((answer) => receivedHere(answer) && answer.receipt.receivedAt === null && answer.receipt.state !== 'orphaned')
        ? { ok: true } : { ok: false, reason: 'mission-answers-received' };
    }
    if (isReceiptDue) {
      return forTab.some((answer) => answer.owner && answer.receipt.receivedBy?.tabId === item.targetTabId
        && answer.receipt.receivedVia === 'read' && answer.receipt.acknowledgedAt === null)
        ? { ok: true } : { ok: false, reason: 'mission-receipt-sent' };
    }
    return forTab.some((answer) => answer.owner && receivedHere(answer) && answer.receipt.receivedAt !== null
      && now - answer.receipt.receivedAt >= UNRESOLVED_EVERY_MS)
      ? { ok: true } : { ok: false, reason: 'mission-answers-done' };
  }

  /**
   * An owner-chat line reads its count again when it is typed (R2c): a line queued for a busy or unheld holder may wait
   * past a close. The orphaned line counts the workspace's open orphaned owner answers; the delete line, what the delete
   * closed. At 0 nothing is typed, and the step reads `dropped:count-zero`; otherwise the line names the counts of now.
   * Nothing new is queued, so the step stays acted once. A listing that cannot be read cannot tell: the paste waits.
   */
  private async recount(item: IInboxItem, step: 'orphaned' | 'deleted', now: number): Promise<TPreflightVerdict> {
    const workspaceId = item.dedupeKey.slice(RECEIPT_NOTICE_KEYS[step].length);
    const store = this.deps.store();
    let fields: IMissionFields | null;
    if (step === 'orphaned') {
      const view = await this.deps.receivers();
      if (view.listed === null) return { ok: false, reason: 'mission-listing-unknown', retry: true };
      if (view.listed.has(workspaceId)) fields = null;
      else fields = orphanedLineFields(store.watchAnswers(now, view), workspaceId);
    } else {
      const close = closeOfDeletedItems(workspaceId, store.deletedWorkspaceItems(workspaceId, now));
      const recordId = close.oldestAnswerId ?? lineRecordId(item.line);
      fields = closeLostWork(close) && recordId ? {
        event: 'workspace-deleted', recordId, workspaceId, openQuestions: close.openQuestions, answersNoReceipt: close.answersNoReceipt,
      } : null;
    }
    if (!fields) {
      store.replaceReceiptStepOutcome(`w:${workspaceId}:${step}`, [`queued:${item.id}`, 'uncertain'], COUNT_ZERO_OUTCOME, 'recount-at-paste');
      return { ok: false, reason: 'mission-count-zero' };
    }
    const { line } = renderInboxLine('mission', fields);
    return line === item.line ? { ok: true } : { ok: true, line };
  }
}
