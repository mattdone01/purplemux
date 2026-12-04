import { prepareCodexBrowserLaunch, type ICodexBrowserLaunchIntent } from '@/lib/codex-browser-launch';
import { showsTarget, type IClaudeTarget } from '@/lib/claude-launch';
import { isShellProcess } from '@/lib/tab-title';
import { dropPendingRestart, forgetPendingRestart, waitForShell, type IPendingAgentRestart } from '@/lib/waiting-agent-restarts';

/** Codex reads an Enter that comes with its text as a new line, so the Enter comes this long after it. */
export const CODEX_QUIT_SUBMIT_DELAY_MS = 80;

/** What the desktop and the mobile panel each do in their own way. */
export interface ICodexLaunchActions {
  /** What the pane shows at this moment, read from the panel's refs. */
  pane: () => IClaudeTarget;
  /** The pane's last title: it names a shell once the agent has quit. */
  title: () => string;
  /** An agent runs in the tab. */
  agentRuns: (tabId: string) => boolean;
  /** False when the socket is not open: nothing was sent. */
  send: (data: string) => boolean;
  /** An Enter for the tab and session by name, through the server; it throws when that was not confirmed. */
  pressEnter: (intent: ICodexBrowserLaunchIntent) => Promise<void>;
  /** The server types the prepared command into the intent's own tab, and only into a shell. */
  submit: (intent: ICodexBrowserLaunchIntent) => Promise<unknown>;
  /** The tab's view says that codex starts. */
  showStarting: (tabId: string) => void;
}

const submitNow = async (intent: ICodexBrowserLaunchIntent, actions: ICodexLaunchActions): Promise<void> => {
  forgetPendingRestart(intent.tabId);
  actions.showStarting(intent.tabId);
  await actions.submit(intent);
};

/**
 * Starts the prepared codex launch in its own tab. A running agent is told to quit first, and the launch waits for the
 * shell. The pane can show another tab before the Enter: the Enter then goes to the first tab by name, so its codex still
 * quits, and the other tab gets nothing. It throws when codex was not started and was not told to quit.
 */
export const launchCodex = async (intent: ICodexBrowserLaunchIntent, actions: ICodexLaunchActions): Promise<void> => {
  const { tabId, sessionName, command, resumeSessionId } = intent;
  const isShown = () => showsTarget(intent, actions.pane());
  if (!isShown() || !actions.agentRuns(tabId) || isShellProcess(actions.title())) {
    await submitNow(intent, actions);
    return;
  }
  if (!actions.send('/quit')) throw new Error('The terminal is not connected');
  // The count starts at the prepare, as the server's does (#203 r1 (2)): never later than the server's own end of it.
  const pending = { tabId, sessionName, command, resumeSessionId, sentAt: intent.preparedAt, codex: intent };
  waitForShell(pending);
  actions.showStarting(tabId);
  await new Promise((resolve) => setTimeout(resolve, CODEX_QUIT_SUBMIT_DELAY_MS));
  if (isShown() && actions.send('\r')) return;
  try {
    await actions.pressEnter(intent);
  } catch (err) {
    dropPendingRestart(pending);
    throw err;
  }
};

/**
 * The Retry after codex quit and was not started again. The pane may show another tab: the server types the new launch
 * only into the launch's own tab, and only into a shell there (#203 r1 (3)).
 */
export const retryCodex = async (intent: ICodexBrowserLaunchIntent, actions: ICodexLaunchActions): Promise<void> => {
  const { workspaceId, tabId, resumeSessionId } = intent;
  await submitNow(await prepareCodexBrowserLaunch({ workspaceId, tabId, resumeSessionId }), actions);
};

/** The message of an agent that quit and was not started again, with the tab's name when the panel has the tab. */
export const notStartedMessage = (
  pending: IPendingAgentRestart,
  tabs: readonly { id: string; name: string }[],
  t: (key: string, values?: Record<string, string>) => string,
): string => {
  if (!pending.codex) return t('claudeNotStartedAgain');
  const name = tabs.find((tab) => tab.id === pending.tabId)?.name;
  return name ? t('codexNotStartedAgainIn', { tab: name }) : t('codexNotStartedAgain');
};
