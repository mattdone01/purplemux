import { paneAsSeen, readComposer } from '@/lib/composer-readiness';
import { createLogger } from '@/lib/logger';
import type { TPanelType } from '@/types/terminal';

// G2 fault a (measured 3 Dec): a feedback-draft prompt ("1 to review · 2 to send · 0 to dismiss") held a coordinator's
// composer for about 10 minutes. Seven messages stranded and two Mission Control candidates waited, and no alarm went to
// anyone. The inbox now tracks, per tab, how long its deliveries have read a held screen; past N minutes it raises ONE
// alarm line to the tab's orchestrator, or to the owner's push route when there is none. purplemux never answers or
// dismisses the prompt: a key press could send what the prompt drafted.

const log = createLogger('composer-hold');

/**
 * N (decision G2-D6): 5 minutes. The measured hold was 10; an alarm at 5 reaches a person while the inbox still holds
 * the lines (a notice backs off for far longer before it is held), and a person who types a short reply into the tab is
 * well under it. The alarm fires at the first delivery attempt past N, so it can come a backoff step later.
 */
export const COMPOSER_HOLD_ALARM_MS = 5 * 60_000;

/**
 * The refusals that mean the composer is held (review r1, item 7): an option list, a composer line that holds text or
 * none, a native permission prompt, and a tab in `needs-input` (an AskUserQuestion or a subagent's prompt). Each one
 * strands the tab's lines until a person answers it.
 */
export const HELD_SCREEN_REASONS: ReadonlySet<string> = new Set([
  'interactive-prompt-active',
  'composer-not-empty',
  'native-prompt-active',
  'composer-not-ready:needs-input',
]);

/**
 * A hold whose last held reading is older than this is stale and starts again (review r1, item 6): its stranded lines
 * were withdrawn or expired before a reading ended it. Twice N, not N: the inbox backs a line off by up to 5 min (= N)
 * between attempts, so a gap of N alone would end a real hold of one stranded line at every attempt.
 */
export const COMPOSER_HOLD_STALE_GAP_MS = 2 * COMPOSER_HOLD_ALARM_MS;

const PROMPT_MAX = 120;
const RULE = /^[ \t]*─{8,}[ \t]*$/;
/** Claude Code's footer under the input box: a mode line, not a prompt. */
const FOOTER = /^[ \t]*(?:⏵|\?[ \t]+for shortcuts)/;

/** What a composer that holds typed text reads as: a person's draft is never copied into an alarm. */
export const TYPED_COMPOSER_TEXT = '(text typed in the composer; not copied)';

/**
 * The last line a person sees on the pane, escapes, rules and footer removed; null when nothing was captured. A
 * composer that holds typed text reads {@link TYPED_COMPOSER_TEXT}: it may be a person's draft.
 */
export const promptTextOf = (panelType: TPanelType | undefined, captured: string | null): string | null => {
  if (!captured) return null;
  if (readComposer(panelType, captured) === 'text') return TYPED_COMPOSER_TEXT;
  const lines = paneAsSeen(panelType, captured).split('\n').map((line) => line.replace(/[\p{C}]/gu, '').trim());
  const last = [...lines].reverse().find((line) => line !== '' && !RULE.test(line) && !FOOTER.test(line));
  if (!last) return null;
  const points = [...last];
  return points.length > PROMPT_MAX ? `${points.slice(0, PROMPT_MAX - 1).join('')}…` : last;
};

export type TComposerHoldReading =
  | { heldScreen: true; reason: string; prompt: string | null }
  | { heldScreen: false };

export interface IComposerHoldFiring {
  heldForMs: number;
  reason: string;
  prompt: string | null;
}

interface IHold {
  since: number;
  /** The last held reading: a gap past {@link COMPOSER_HOLD_STALE_GAP_MS} since it starts a new hold. */
  last: number;
  alarmed: boolean;
}

/** Per tab: when its deliveries first read a held screen, and whether this hold has raised its one alarm. */
export class ComposerHoldTracker {
  private readonly holds = new Map<string, IHold>();

  constructor(private readonly deps: { now: () => number; thresholdMs?: number; staleGapMs?: number }) {}

  /** One delivery attempt's reading of the tab. Answers the alarm to raise, once per hold; else null. */
  observe(workspaceId: string, tabId: string, reading: TComposerHoldReading): IComposerHoldFiring | null {
    const key = `${workspaceId}/${tabId}`;
    if (!reading.heldScreen) {
      this.holds.delete(key);
      return null;
    }
    const now = this.deps.now();
    const known = this.holds.get(key);
    const stale = !!known && now - known.last > (this.deps.staleGapMs ?? COMPOSER_HOLD_STALE_GAP_MS);
    const hold = known && !stale ? known : { since: now, last: now, alarmed: false };
    hold.last = now;
    this.holds.set(key, hold);
    const heldForMs = now - hold.since;
    if (hold.alarmed || heldForMs < (this.deps.thresholdMs ?? COMPOSER_HOLD_ALARM_MS)) return null;
    hold.alarmed = true;
    return { heldForMs, reason: reading.reason, prompt: reading.prompt };
  }
}

export interface IComposerHoldAlarm extends IComposerHoldFiring {
  workspaceId: string;
  tabId: string;
  tabName: string | null;
  /** The tab's inbox lines still waiting (queued, or held and recoverable) when the alarm was raised. */
  stranded: number;
}

/** What held the screen, in words: a label per refusal, and a neutral word for any other. */
const HELD_BY: Readonly<Record<string, string>> = {
  'interactive-prompt-active': 'an option list',
  'composer-not-empty': 'a prompt or text in place of an empty composer',
  'native-prompt-active': 'a permission prompt',
  'composer-not-ready:needs-input': 'a question that waits for input',
};
const heldBy = (reason: string): string => (Object.hasOwn(HELD_BY, reason) ? HELD_BY[reason] : 'a screen that is not an empty composer');

export const composerHoldAlarmText = (alarm: IComposerHoldAlarm): string => {
  const name = alarm.tabName ? `${alarm.tabName} (${alarm.workspaceId}/${alarm.tabId})` : `${alarm.workspaceId}/${alarm.tabId}`;
  const prompt = alarm.prompt ? (alarm.prompt === TYPED_COMPOSER_TEXT ? alarm.prompt : JSON.stringify(alarm.prompt)) : '(prompt text not readable)';
  const minutes = Math.round(alarm.heldForMs / 60_000);
  return `[purplemux alarm] the composer of ${name} is held by ${heldBy(alarm.reason)} for ${minutes} min: ${prompt}; `
    + `${alarm.stranded} line${alarm.stranded === 1 ? '' : 's'} stranded behind it. A person must answer the prompt in that tab; purplemux does not dismiss it.`;
};

export interface IComposerHoldRouteDeps {
  /** The workspace's enabled orchestrator tab, else null. */
  orchestratorOf: (workspaceId: string) => Promise<string | null>;
  route: (event: { workspaceId: string; tabId: string; kind: 'alarm'; text: string; class: 'urgent'; rule: 'composer-held' }) => Promise<unknown>;
  push: (alarm: IComposerHoldAlarm, text: string) => Promise<unknown>;
}

/**
 * One alarm: an urgent line to the tab's orchestrator, or the owner's push route when the workspace has none, when the
 * held tab is its own orchestrator (its alarm would wait behind the same prompt), or when the line cannot be routed.
 */
export const raiseComposerHoldAlarm = async (alarm: IComposerHoldAlarm, deps: IComposerHoldRouteDeps): Promise<'orchestrator' | 'owner-push'> => {
  const text = composerHoldAlarmText(alarm);
  const orchestrator = await deps.orchestratorOf(alarm.workspaceId).catch(() => null);
  if (orchestrator && orchestrator !== alarm.tabId) {
    try {
      await deps.route({ workspaceId: alarm.workspaceId, tabId: orchestrator, kind: 'alarm', text, class: 'urgent', rule: 'composer-held' });
      log.warn({ ...alarm, to: orchestrator }, 'composer held: alarm sent to the orchestrator');
      return 'orchestrator';
    } catch (err) {
      log.warn(`composer-held alarm for ${alarm.tabId} not routed to ${orchestrator}: ${err instanceof Error ? err.message : err}`);
    }
  }
  await deps.push(alarm, text);
  log.warn({ ...alarm }, 'composer held: alarm sent to the owner push route');
  return 'owner-push';
};

/** The server's route: the workspace store, the tab event router and the notification dispatcher. */
export const defaultComposerHoldRouteDeps = (): IComposerHoldRouteDeps => ({
  orchestratorOf: async (workspaceId) => {
    const orchestration = (await (await import('@/lib/workspace-store')).getWorkspaceById(workspaceId))?.orchestration;
    return orchestration?.enabled ? orchestration.orchestratorTabId ?? null : null;
  },
  route: async (event) => (await import('@/lib/status-manager')).getStatusManager().routeTabEvent(event),
  push: async (alarm, text) => {
    const [{ alertFor }, { getNotificationDispatcher }, { getWorkspaceById }] = await Promise.all([
      import('@/lib/alert-policy'),
      import('@/lib/notification-dispatcher'),
      import('@/lib/workspace-store'),
    ]);
    const workspace = await getWorkspaceById(alarm.workspaceId).catch(() => null);
    return getNotificationDispatcher().dispatch(alertFor({
      kind: 'work-stalled',
      tabId: alarm.tabId,
      workspaceId: alarm.workspaceId,
      workspaceName: workspace?.name ?? alarm.workspaceId,
      tabName: alarm.tabName ?? alarm.tabId,
      providerId: 'claude',
      isOrchestrator: workspace?.orchestration?.orchestratorTabId === alarm.tabId,
      at: Date.now(),
      detail: text,
    }));
  },
});
