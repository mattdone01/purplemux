import { isAgentPanelType, type TAgentPanelType } from '@/lib/agent-panel-types';
import { isReadFailedBody, readFailureReason, type TReadFailureReason } from '@/lib/timeline-read-failure';

/**
 * What the agent-mode switch may do (S5b2-2d, #188 r1 (1), r2 (1) and (2)). The switch restarts the agent in the pane:
 * two ^C, then a new command. It asks check-agent once more first.
 * - `restart`: the prompt's agent runs. The answer's session is the one to resume, not the prompt's older one.
 * - `close`: the pane is known to run no agent, or another one. The prompt is out of date, and nothing is sent.
 * - `refused`: a check the server could not finish (503 read-failed), any other failed answer, or no answer.
 */
export type TAgentSwitchCheck =
  | { kind: 'restart'; resumeSessionId: string | null }
  | { kind: 'close' }
  | { kind: 'refused'; reason: TReadFailureReason };

type TFetchCheck = (url: string) => Promise<Response>;

export const checkBeforeAgentSwitch = async (
  sessionName: string,
  panelType: TAgentPanelType,
  fetchCheck: TFetchCheck = (url) => fetch(url),
): Promise<TAgentSwitchCheck> => {
  let response: Response;
  try {
    response = await fetchCheck(`/api/check-agent?session=${encodeURIComponent(sessionName)}`);
  } catch {
    return { kind: 'refused', reason: 'unknown' };
  }
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  // The served reason when the body carries the contract's field; any other failed answer is a read error too.
  if (isReadFailedBody(body)) return { kind: 'refused', reason: readFailureReason(body.code) };
  if (!response.ok) return { kind: 'refused', reason: 'unknown' };
  if (body?.running === false) return { kind: 'close' };
  if (body?.running !== true || !isAgentPanelType(body.providerPanelType)) return { kind: 'refused', reason: 'unknown' };
  if (body.providerPanelType !== panelType) return { kind: 'close' };
  const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : null;
  return { kind: 'restart', resumeSessionId: body.resumable === true ? sessionId : null };
};

export interface IAgentSwitchPrompt {
  tabId: string;
  panelType: TAgentPanelType;
}

/** What the pane shows at this moment, read from the panel's refs. */
export interface IAgentSwitchPane {
  tabId: string | null;
  sessionName: string | null;
  panelType: string | undefined;
}

/** A command that waits for the shell of one tab. */
export interface IPendingAgentRestart {
  tabId: string;
  sessionName: string;
  command: string;
}

/** The waiting commands of one panel, one per tab: a restart in another tab replaces none (#188 r3 (4)). */
export type TPendingAgentRestarts = Map<string, IPendingAgentRestart>;

/** Takes the command that waits for the tab and session that show a shell now (#188 r2 (4)); any other one stays. */
export const takePendingRestart = (
  waiting: TPendingAgentRestarts,
  tabId: string | null,
  sessionName: string | null,
): IPendingAgentRestart | null => {
  const pending = tabId === null ? undefined : waiting.get(tabId);
  if (!pending || pending.sessionName !== sessionName) return null;
  waiting.delete(pending.tabId);
  return pending;
};

/** Drops this waiting command, if it still waits; a newer one of the same tab stays. */
export const dropPendingRestart = (waiting: TPendingAgentRestarts, pending: IPendingAgentRestart): void => {
  if (waiting.get(pending.tabId) === pending) waiting.delete(pending.tabId);
};

/**
 * The claude command of a new session for the tab the pane shows now. Null when claude is not installed, the command
 * could not be built, or the pane shows another tab or session by then: nothing may be typed into that one.
 */
export const prepareNewClaude = async (
  actions: Pick<IAgentSwitchActions, 'pane' | 'ensureInstalled' | 'buildClaudeCommand'>,
): Promise<IPendingAgentRestart | null> => {
  const { tabId, sessionName } = actions.pane();
  if (!tabId || !sessionName) return null;
  if (!await actions.ensureInstalled('claude')) return null;
  const command = await actions.buildClaudeCommand(null);
  const now = actions.pane();
  return command !== null && now.tabId === tabId && now.sessionName === sessionName ? { tabId, sessionName, command } : null;
};

/** What the desktop and the mobile panel each do in their own way. The order and the guards are `runAgentModeSwitch`'s. */
export interface IAgentSwitchActions {
  connected: boolean;
  /** The tabs whose switch runs, one set per panel: a second click on the same tab does nothing (#188 r2 (3)). */
  inFlight: Set<string>;
  onInFlightChange: (tabIds: ReadonlySet<string>) => void;
  pane: () => IAgentSwitchPane;
  isPromptOpen: () => boolean;
  closePrompt: () => void;
  changePanel: (panelType: TAgentPanelType) => void;
  showRefusal: (reason: TReadFailureReason) => void;
  ensureInstalled: (provider: 'claude' | 'codex') => Promise<boolean>;
  launchCodex: (resumeSessionId: string | null) => Promise<void>;
  /** The claude command, or null when it could not be built (the panel shows that itself). */
  buildClaudeCommand: (resumeSessionId: string | null) => Promise<string | null>;
  setPendingRestart: (pending: IPendingAgentRestart) => void;
  /** Drops this waiting command, if it still waits. */
  dropPendingRestart: (pending: IPendingAgentRestart) => void;
  sendInterrupt: () => void;
  fetchCheck?: TFetchCheck;
}

/** Claude quits on two ^C; the second one comes this long after the first. */
export const SECOND_INTERRUPT_MS = 300;

const runSwitch = async (prompt: IAgentSwitchPrompt, actions: IAgentSwitchActions): Promise<void> => {
  const { tabId, panelType } = prompt;
  const start = actions.pane();
  // An old Retry can come after a switch that worked: the tab then shows the agent panel, not the terminal.
  if (start.tabId !== tabId || start.panelType !== 'terminal') return;

  if (!actions.connected) {
    actions.closePrompt();
    actions.changePanel(panelType);
    return;
  }

  const { sessionName } = start;
  if (!sessionName) return;
  const isTarget = () => {
    const now = actions.pane();
    return now.tabId === tabId && now.sessionName === sessionName;
  };

  const promptWasOpen = actions.isPromptOpen();
  const check = await checkBeforeAgentSwitch(sessionName, panelType, actions.fetchCheck);
  if (!isTarget()) return;
  // The person closed the prompt while the check ran.
  if (promptWasOpen && !actions.isPromptOpen()) return;
  if (check.kind === 'refused') {
    actions.showRefusal(check.reason);
    return;
  }
  actions.closePrompt();
  if (check.kind === 'close') return;

  actions.changePanel(panelType);
  if (panelType === 'codex-cli') {
    if (await actions.ensureInstalled('codex')) await actions.launchCodex(check.resumeSessionId);
    return;
  }
  // Only claude has the restart below. A running grok keeps running, and its panel shows it.
  if (panelType !== 'claude-code') return;

  if (!await actions.ensureInstalled('claude')) return;
  const command = await actions.buildClaudeCommand(check.resumeSessionId);
  // Each ^C goes to the checked tab only: the pane can show another one after any wait (#188 r2 (4)).
  if (command === null || !isTarget()) return;
  const pending: IPendingAgentRestart = { tabId, sessionName, command };
  actions.setPendingRestart(pending);
  actions.sendInterrupt();
  await new Promise((resolve) => setTimeout(resolve, SECOND_INTERRUPT_MS));
  if (isTarget()) actions.sendInterrupt();
  else actions.dropPendingRestart(pending);
};

/** The agent-mode switch of both panels, at most one at a time per tab. */
export const runAgentModeSwitch = async (prompt: IAgentSwitchPrompt, actions: IAgentSwitchActions): Promise<void> => {
  const { inFlight, onInFlightChange } = actions;
  if (inFlight.has(prompt.tabId)) return;
  inFlight.add(prompt.tabId);
  onInFlightChange(new Set(inFlight));
  try {
    await runSwitch(prompt, actions);
  } finally {
    inFlight.delete(prompt.tabId);
    onInFlightChange(new Set(inFlight));
  }
};
