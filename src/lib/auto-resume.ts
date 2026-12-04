import { withOrchestrationMappingsRead } from '@/lib/orchestration-mapping-lock';
import { readLayoutFile, resolveLayoutFile, collectAllTabs } from '@/lib/layout-store';
import { sessionPresence, createSession, getPaneCurrentCommand, getSessionPanePid } from '@/lib/tmux';
import { getWorkspaces } from '@/lib/workspace-store';
import { getProviderByPanelType, getProviderByProcessName } from '@/lib/providers';
import type { IAgentPreflight, IAgentProvider } from '@/lib/providers/types';
import { getChildPids, getProcessArgs } from '@/lib/process-utils';
import { createLogger } from '@/lib/logger';
import { agentSide } from '@/lib/agent-side';
import { launchAgentInTab } from '@/lib/agent-launch';
import { agentLaunchConfigFromOptions, agentLaunchOptionsForTab } from '@/lib/agent-launch-policy';
import type { IAgentLaunchOptions } from '@/types/terminal';

const log = createLogger('auto-resume');

const SHELL_READY_DELAY_MS = 500;
const SAFE_SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'dash']);
const CODEX_RESUME_FAILURE = {
  prepare: 'Cannot prepare managed Codex resume',
  submit: 'Cannot submit managed Codex resume',
  activate: 'Managed Codex resume not confirmed',
} as const;

export interface IAutoResumeTarget {
  workspaceId: string;
  tabId: string;
  tmuxSession: string;
  sessionId: string;
  provider: IAgentProvider;
  /** From the tab, through the one reader every launch path uses: the pins and the role (ADR-0040). */
  launchOptions: IAgentLaunchOptions;
}

const findAutoResumeTargets = async (): Promise<IAutoResumeTarget[]> => {
  const { workspaces } = await getWorkspaces();
  const targets: IAutoResumeTarget[] = [];
  const preflightByProvider = new Map<string, IAgentPreflight>();

  const getProviderPreflight = async (provider: IAgentProvider): Promise<IAgentPreflight> => {
    const cached = preflightByProvider.get(provider.id);
    if (cached) return cached;
    const status = await provider.preflight();
    preflightByProvider.set(provider.id, status);
    return status;
  };

  for (const ws of workspaces) {
    const layout = await readLayoutFile(resolveLayoutFile(ws.id));
    if (!layout) continue;

    const tabs = collectAllTabs(layout.root);
    for (const tab of tabs) {
      const provider = getProviderByPanelType(tab.panelType);
      if (!provider) continue;
      // A remote tab is resumed by the remote phase (remote-resume.ts, ADR-0052), after this one, never here: this
      // phase's session check reads an ssh failure as absent and would create a session over a live one.
      if (tab.host) continue;
      const preflight = await getProviderPreflight(provider);
      if (!preflight.installed) {
        const reason = provider.id === 'claude' && preflight.binaryPath ? 'PATH not configured' : 'not installed';
        log.info(`Skip resume for ${provider.id} tab ${tab.id}: ${reason}`);
        continue;
      }
      const sessionId = provider.readSessionId(tab);
      if (!sessionId) continue;
      targets.push({
        workspaceId: ws.id,
        tabId: tab.id,
        tmuxSession: tab.sessionName,
        sessionId,
        provider,
        launchOptions: agentLaunchOptionsForTab(tab),
      });
    }
  }

  return targets;
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const fetchForegroundArgs = async (tmuxSession: string): Promise<string[] | undefined> => {
  const panePid = await getSessionPanePid(tmuxSession);
  if (!panePid) return undefined;
  const childPids = await getChildPids(panePid);
  for (const cpid of childPids) {
    const argsStr = await getProcessArgs(cpid);
    if (argsStr) return argsStr.split(/\s+/);
  }
  return undefined;
};

const sendResumeKeys = async (target: IAutoResumeTarget): Promise<boolean> => {
  try {
    const command = await getPaneCurrentCommand(target.tmuxSession);
    if (!command) {
      log.warn(`Cannot check process: ${target.tmuxSession}`);
      return false;
    }

    if (!SAFE_SHELLS.has(command)) {
      const args = command === 'node' ? await fetchForegroundArgs(target.tmuxSession) : undefined;
      const runningProvider = getProviderByProcessName(command, args);
      if (runningProvider && runningProvider.id === target.provider.id) {
        log.debug(`${target.provider.displayName} already running, skip: ${target.tmuxSession}`);
        return true;
      }
      log.debug(`Non-shell process running (${command}), skip: ${target.tmuxSession}`);
      return false;
    }

    log.debug(`Sending resume: ${target.tmuxSession} → ${target.sessionId}`);
    const { model, effort, ...roleOptions } = target.launchOptions;
    const launched = await launchAgentInTab({
      workspaceId: target.workspaceId,
      tabId: target.tabId,
      sessionName: target.tmuxSession,
      agentLaunchConfig: agentLaunchConfigFromOptions(model, effort),
      ...roleOptions,
    }, { provider: target.provider, resumeSessionId: target.sessionId });
    if (launched.kind === 'codex' && !launched.outcome.ok) {
      log.warn(`${CODEX_RESUME_FAILURE[launched.outcome.step]}: ${target.tmuxSession} — ${launched.outcome.reason}`);
      return false;
    }

    return true;
  } catch (err) {
    log.error(`Failed: ${target.tmuxSession} — ${err instanceof Error ? err.message : err}`);
    return false;
  }
};

/** Resumes `targets`; returns those whose session presence was unknown (no create, no keys) for a later pass. */
export const executeAutoResume = async (targets: IAutoResumeTarget[]): Promise<IAutoResumeTarget[]> =>
  withOrchestrationMappingsRead(targets.map((target) => target.workspaceId), () => executeAutoResumeLocked(targets));

const executeAutoResumeLocked = async (targets: IAutoResumeTarget[]): Promise<IAutoResumeTarget[]> => {
  // Phase 1: Sequential session creation — first createSession cold-starts tmux server, so avoid race
  let hasNewSession = false;
  const ready: IAutoResumeTarget[] = [];
  const unknown: IAutoResumeTarget[] = [];
  for (const target of targets) {
    const presence = await sessionPresence(target.tmuxSession);
    // An unknown presence (the agent side did not answer) is no proof the session is gone: no second session, and no
    // resume keys into a pane this pass cannot see (S5d r1 gate).
    if (presence === 'unknown') {
      log.warn(`auto-resume skipped: the presence of ${target.tmuxSession} is unknown (the agent side did not answer)`);
      unknown.push(target);
      continue;
    }
    if (presence === 'absent') {
      log.debug(`No tmux session, creating new: ${target.tmuxSession}`);
      await createSession(target.tmuxSession, 80, 24, undefined, { workspaceId: target.workspaceId, tabId: target.tabId });
      hasNewSession = true;
    }
    ready.push(target);
  }

  // Phase 2: Wait for shell initialization if new sessions were created (once)
  if (hasNewSession) {
    await sleep(SHELL_READY_DELAY_MS);
  }

  // Phase 3: Send resume commands in parallel
  await Promise.allSettled(ready.map((target) => sendResumeKeys(target)));
  return unknown;
};

/** A live runner that answered unknown (a timeout, a full connection) is asked again this much later. */
export const UNKNOWN_RETRY_MS = 10_000;
/** The passes over the targets whose presence was unknown, after the first. */
export const UNKNOWN_RETRY_PASSES = 3;

/** The part of the runner side a retry reads: its live connection, and its attach after each hello. */
interface IAttachableSide {
  live: unknown;
  onAttach: (listener: () => void) => () => void;
}

export interface IUnknownRetryDeps {
  /** The runner side, when the agent side is one; null otherwise. */
  runner: () => IAttachableSide | null;
  sleep: (ms: number) => Promise<void>;
  /** One pass over `targets`, read again from the layouts; returns those still unknown. */
  resume: (targets: IAutoResumeTarget[]) => Promise<IAutoResumeTarget[]>;
}

/** The next chance: with no runner, its next hello (one listener, no poll); with a live one, `UNKNOWN_RETRY_MS`. */
const nextChance = (deps: IUnknownRetryDeps): Promise<void> => {
  const runner = deps.runner();
  if (!runner || runner.live) return deps.sleep(UNKNOWN_RETRY_MS);
  return new Promise<void>((resolve) => {
    const off = runner.onAttach(() => {
      off();
      resolve();
    });
  });
};

/**
 * The boot resume skipped a target whose session presence was unknown (#152 r1 (3)): it is resumed on the runner's
 * next hello, or, with a runner already live, a little later; at most `UNKNOWN_RETRY_PASSES` passes. Returns the
 * targets still unknown after the last pass.
 */
export const retryUnknownTargets = async (unknown: IAutoResumeTarget[], deps: IUnknownRetryDeps): Promise<IAutoResumeTarget[]> => {
  let left = unknown;
  for (let pass = 0; pass < UNKNOWN_RETRY_PASSES && left.length > 0; pass += 1) {
    await nextChance(deps);
    left = await deps.resume(left);
  }
  if (left.length > 0) {
    log.warn(`auto-resume gave up after ${UNKNOWN_RETRY_PASSES} passes: ${left.map((target) => target.tmuxSession).join(', ')} still unknown`);
  }
  return left;
};

/** One retry pass. The layouts are read again: a tab closed since the boot pass is never resumed, nor its session made. */
export const resumeUnknownAgain = async (left: IAutoResumeTarget[]): Promise<IAutoResumeTarget[]> => {
  const ids = new Set(left.map((target) => target.tabId));
  return executeAutoResume((await findAutoResumeTargets()).filter((target) => ids.has(target.tabId)));
};

const isAttachable = (side: unknown): side is IAttachableSide =>
  !!side && typeof (side as { onAttach?: unknown }).onAttach === 'function' && 'live' in (side as object);

const defaultRetryDeps = (): IUnknownRetryDeps => ({
  runner: () => {
    const side = agentSide();
    return side?.kind === 'runner' && isAttachable(side) ? side : null;
  },
  sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); }),
  resume: resumeUnknownAgain,
});

/** Starts the retry of the unknown targets, never awaited: the boot and the reset go on. */
const retryLater = (unknown: IAutoResumeTarget[]): void => {
  if (unknown.length === 0) return;
  void retryUnknownTargets(unknown, defaultRetryDeps()).catch((err) => {
    log.error(`auto-resume retry failed: ${err instanceof Error ? err.message : err}`);
  });
};

const g = globalThis as unknown as { __ptLocalAutoResume?: Promise<void> };

/** Settles once the boot's local resume has ended (at once when it had nothing to do): the remote phase waits for it. */
export const localAutoResumeDone = (): Promise<void> => g.__ptLocalAutoResume ?? Promise.resolve();

export const autoResumeOnStartup = async (mappingGuardsHeld = false): Promise<void> => {
  const targets = await findAutoResumeTargets();
  if (targets.length === 0) return;

  if (mappingGuardsHeld) { retryLater(await executeAutoResumeLocked(targets)); return; }
  log.debug(`${targets.length} surface(s) auto-resume started`);
  g.__ptLocalAutoResume = executeAutoResume(targets).then((unknown) => {
    retryLater(unknown);
    log.debug('Auto-resume complete');
  }).catch((err) => {
    log.error(`Auto-resume error: ${err instanceof Error ? err.message : err}`);
  });
};
