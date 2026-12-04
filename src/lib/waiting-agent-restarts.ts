import type { ICodexBrowserLaunchIntent } from '@/lib/codex-browser-launch';
import { isShellProcess } from '@/lib/tab-title';

/** A command that waits for the shell of one tab: its agent was told to quit at `sentAt`, and the command starts it again. */
export interface IPendingAgentRestart {
  tabId: string;
  sessionName: string;
  command: string;
  /** The session the command resumes, null for a new one: a Retry builds the command again. */
  resumeSessionId: string | null;
  sentAt: number;
  /** Set for codex: the server types the command of this prepared launch, the page does not. */
  codex?: ICodexBrowserLaunchIntent;
}

/** A command that waited longer is not typed (#195 r1 (2)): the person has gone on, and the shell may be there for another reason. */
export const PENDING_RESTART_LIMIT_MS = 60_000;

/**
 * The waiting commands, one per tab (#188 r3 (4)), for every panel of the page (#195 r1 (3)). A phone mounts a new panel
 * for each tab, and a desktop for each workspace: a list inside a panel was lost there, and its claude never came back.
 */
const waiting = new Map<string, { pending: IPendingAgentRestart; overtaken: boolean }>();

/** Call it only after the quit was really sent. A newer command replaces the tab's older one. */
export const waitForShell = (pending: IPendingAgentRestart): void => {
  waiting.set(pending.tabId, { pending, overtaken: false });
};

/** Puts a taken command back, its age unchanged, unless a newer one waits for the tab. */
export const putBackPendingRestart = (pending: IPendingAgentRestart): void => {
  if (!waiting.has(pending.tabId)) waitForShell(pending);
};

/** Drops this waiting command, if it still waits; a newer one of the same tab stays. */
export const dropPendingRestart = (pending: IPendingAgentRestart): void => {
  if (waiting.get(pending.tabId)?.pending === pending) waiting.delete(pending.tabId);
};

/** The tab closed, or its restart was accepted, or a newer command was typed: no command waits for its shell any more. */
export const forgetPendingRestart = (tabId: string): void => {
  waiting.delete(tabId);
};

/** The terminal of the session closed because its tab restarts: the new pane gets its own launch (#195 r2 (1)). */
export const forgetPendingRestartOfSession = (sessionName: string): void => {
  for (const [tabId, { pending }] of waiting) if (pending.sessionName === sessionName) waiting.delete(tabId);
};

/**
 * An agent session started in the tab. It is a new agent, or a late event of the one that was told to quit, so the
 * command is kept but counts as expired: it is never typed, and the person gets the message and Retry (#195 r2 (3)).
 * After the limit it is dropped with no message: the session that started was a new agent (#195 r3 (2)).
 */
export const expirePendingRestart = (tabId: string): void => {
  const entry = waiting.get(tabId);
  if (entry) entry.overtaken = true;
};

/**
 * Takes the command that waits for the tab and session the pane shows, once the pane's title names a shell. Any other
 * command stays. An `expired` one is off the list too, and must not be typed. Null also for an overtaken one past the limit.
 */
export const takePendingRestart = (
  pane: { tabId: string | null; sessionName: string | null; title: string },
  now: number = Date.now(),
): { pending: IPendingAgentRestart; expired: boolean } | null => {
  const entry = pane.tabId === null ? undefined : waiting.get(pane.tabId);
  if (!entry) return null;
  const { pending, overtaken } = entry;
  if (pending.sessionName !== pane.sessionName || !isShellProcess(pane.title)) return null;
  waiting.delete(pending.tabId);
  const old = now - pending.sentAt > PENDING_RESTART_LIMIT_MS;
  return overtaken && old ? null : { pending, expired: overtaken || old };
};
