import type { ICodexBrowserLaunchIntent } from '@/lib/codex-browser-launch';
import { isShellProcess } from '@/lib/tab-title';
import {
  forgetPendingRestart,
  putBackPendingRestart,
  takePendingRestart,
  waitForShell,
  type IPendingAgentRestart,
} from '@/lib/waiting-agent-restarts';

/** The tab and session a claude command is for: what the pane showed at the click, before the first wait. */
export interface IClaudeTarget {
  tabId: string | null;
  sessionName: string | null;
}

/** What the desktop and the mobile panel each do in their own way. */
export interface IClaudePrepareActions {
  /** What the pane shows at this moment, read from the panel's refs. */
  pane: () => IClaudeTarget;
  ensureInstalled: (provider: 'claude') => Promise<boolean>;
  /** The claude command, or null when it could not be built (the panel shows that itself). */
  buildClaudeCommand: (tabId: string, resumeSessionId: string | null) => Promise<string | null>;
}

export interface IClaudeLaunchActions extends IClaudePrepareActions {
  /** The pane's last title: it names a shell once the agent has quit. */
  title: () => string;
  /** False when the socket is not open: nothing was sent. */
  send: (data: string) => boolean;
  /** The tab's view says that claude starts. */
  showStarting: (tabId: string) => void;
  /** The agent quit, and its new command was not typed: the panel says so, with Retry. */
  showNotStarted: (pending: IPendingAgentRestart) => void;
  /** Records the launch on the server; false when it was not recorded. */
  recordLaunch: (tabId: string) => Promise<boolean>;
  /** Submits a codex launch that waited; false when the server refused it. */
  submitCodex: (intent: ICodexBrowserLaunchIntent) => Promise<boolean>;
}

export const showsTarget = (target: IClaudeTarget, now: IClaudeTarget): boolean =>
  target.tabId !== null && target.sessionName !== null && now.tabId === target.tabId && now.sessionName === target.sessionName;

/**
 * The claude command for `target`. Null when claude is not installed, the command could not be built, or the pane shows
 * another tab or session: nothing may be typed into that one. The pane is compared before the command is built too,
 * because the server records a launch for each command it builds (#195 r1 (4)).
 */
export const prepareNewClaude = async (
  target: IClaudeTarget,
  resumeSessionId: string | null,
  actions: IClaudePrepareActions,
): Promise<Omit<IPendingAgentRestart, 'sentAt'> | null> => {
  const { tabId, sessionName } = target;
  if (!tabId || !sessionName || !showsTarget(target, actions.pane())) return null;
  if (!await actions.ensureInstalled('claude') || !showsTarget(target, actions.pane())) return null;
  const command = await actions.buildClaudeCommand(tabId, resumeSessionId);
  if (command === null || !showsTarget(target, actions.pane())) return null;
  return { tabId, sessionName, command, resumeSessionId };
};

/** Types a claude command into `target`: a new session, or `resumeSessionId`. */
export const startClaude = async (target: IClaudeTarget, resumeSessionId: string | null, actions: IClaudeLaunchActions): Promise<void> => {
  const next = await prepareNewClaude(target, resumeSessionId, actions);
  if (!next || !actions.send(`${next.command}\r`)) return;
  forgetPendingRestart(next.tabId);
  actions.showStarting(next.tabId);
};

/** Tells the claude in `target` to quit. The command of its new session waits for the shell. */
export const restartClaude = async (target: IClaudeTarget, actions: IClaudeLaunchActions): Promise<void> => {
  const next = await prepareNewClaude(target, null, actions);
  if (!next || !actions.send('/exit\r')) return;
  waitForShell({ ...next, sentAt: Date.now() });
  actions.showStarting(next.tabId);
};

/**
 * Types the command that waits for the tab and session the pane shows, once there is a shell. With `record`, the launch
 * is recorded first. A command that cannot be typed now (the pane moved, a program runs, the socket is not open) waits
 * on; one that is too old, or whose launch was not recorded, is dropped with a message. A codex launch has its record on
 * the server, which types it into the launch's own tab.
 */
export const relaunchWaitingAgent = async (actions: IClaudeLaunchActions, { record }: { record: boolean }): Promise<void> => {
  const taken = takePendingRestart({ ...actions.pane(), title: actions.title() });
  if (!taken) return;
  const { pending, expired } = taken;
  if (pending.codex && !expired) {
    // A refused submit is a codex that quit and did not start again: the message, Retry and the session list (#203 r1 (2)).
    if (!await actions.submitCodex(pending.codex)) actions.showNotStarted(pending);
    return;
  }
  if (expired || (record && !await actions.recordLaunch(pending.tabId))) {
    actions.showNotStarted(pending);
    return;
  }
  const ready = showsTarget(pending, actions.pane()) && isShellProcess(actions.title());
  if (!ready || !actions.send(`${pending.command}\r`)) putBackPendingRestart(pending);
};

/** The Retry of `showNotStarted`: only into the same tab and session, and only while a shell is there. */
export const retryClaude = async (pending: IPendingAgentRestart, actions: IClaudeLaunchActions): Promise<void> => {
  if (!isShellProcess(actions.title())) return;
  await startClaude(pending, pending.resumeSessionId, {
    ...actions,
    send: (data) => isShellProcess(actions.title()) && actions.send(data),
  });
};
