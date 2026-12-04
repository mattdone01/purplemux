import { withOrchestrationMappingsRead } from '@/lib/orchestration-mapping-lock';
import { readLayoutFile, resolveLayoutFile, collectAllTabs } from '@/lib/layout-store';
import { sessionPresence, createSession, getPaneCurrentCommand, getSessionPanePid } from '@/lib/tmux';
import { getWorkspaces } from '@/lib/workspace-store';
import { getProviderByPanelType, getProviderByProcessName } from '@/lib/providers';
import type { IAgentPreflight, IAgentProvider } from '@/lib/providers/types';
import { getChildPids, getProcessArgs } from '@/lib/process-utils';
import { createLogger } from '@/lib/logger';
import { agentSide } from '@/lib/agent-side';
import { confirmCodexLaunch, launchAgentInTab } from '@/lib/agent-launch';
import { withAgentDispatchThen } from '@/lib/agent-dispatch-policy';
import { isSessionRestarting } from '@/lib/tab-lifecycle';
import { withSessionCreateGate } from '@/lib/session-create-gate';
import { agentLaunchConfigFromOptions, agentLaunchOptionsForTab } from '@/lib/agent-launch-policy';
import type { IAgentLaunchOptions, ITab } from '@/types/terminal';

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

interface IAutoResumeEntry {
  target: IAutoResumeTarget;
  /** The layout's tab: the retry takes its dispatch lock. */
  tab: ITab;
}

const findAutoResumeEntries = async (): Promise<IAutoResumeEntry[]> => {
  const { workspaces } = await getWorkspaces();
  const entries: IAutoResumeEntry[] = [];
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
      entries.push({
        target: {
          workspaceId: ws.id,
          tabId: tab.id,
          tmuxSession: tab.sessionName,
          sessionId,
          provider,
          launchOptions: agentLaunchOptionsForTab(tab),
        },
        tab,
      });
    }
  }

  return entries;
};

const findAutoResumeTargets = async (): Promise<IAutoResumeTarget[]> => (await findAutoResumeEntries()).map((entry) => entry.target);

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

/** What a resume sent. Under the tab's target lock, a submitted Codex launch is confirmed after the lock (`confirm`). */
interface IResumeSent {
  sent: boolean;
  confirm?: string;
}

const sendResumeKeys = async (target: IAutoResumeTarget, targetLockHeld = false): Promise<IResumeSent> => {
  try {
    const command = await getPaneCurrentCommand(target.tmuxSession);
    if (!command) {
      log.warn(`Cannot check process: ${target.tmuxSession}`);
      return { sent: false };
    }

    if (!SAFE_SHELLS.has(command)) {
      const args = command === 'node' ? await fetchForegroundArgs(target.tmuxSession) : undefined;
      const runningProvider = getProviderByProcessName(command, args);
      if (runningProvider && runningProvider.id === target.provider.id) {
        log.debug(`${target.provider.displayName} already running, skip: ${target.tmuxSession}`);
        return { sent: true };
      }
      log.debug(`Non-shell process running (${command}), skip: ${target.tmuxSession}`);
      return { sent: false };
    }

    log.debug(`Sending resume: ${target.tmuxSession} → ${target.sessionId}`);
    const { model, effort, ...roleOptions } = target.launchOptions;
    const launched = await launchAgentInTab({
      workspaceId: target.workspaceId,
      tabId: target.tabId,
      sessionName: target.tmuxSession,
      agentLaunchConfig: agentLaunchConfigFromOptions(model, effort),
      ...roleOptions,
    }, { provider: target.provider, resumeSessionId: target.sessionId, ...(targetLockHeld ? { targetLockHeld } : {}) });
    if (launched.kind === 'codex') {
      const { outcome } = launched;
      if (!outcome.ok) {
        log.warn(`${CODEX_RESUME_FAILURE[outcome.step]}: ${target.tmuxSession} — ${outcome.reason}`);
        return { sent: false };
      }
      if (outcome.phase === 'submitted') return { sent: true, confirm: outcome.generation };
    }

    return { sent: true };
  } catch (err) {
    log.error(`Failed: ${target.tmuxSession} — ${err instanceof Error ? err.message : err}`);
    return { sent: false };
  }
};

const g = globalThis as unknown as {
  __ptLocalAutoResume?: Promise<void>;
  __ptAutoResumeClaims?: Set<string>;
  __ptUnknownChain?: IUnknownChain;
};

/**
 * The tabs a resume pass (the boot's, a reset's or a retry's) handles now, process-wide. Another pass leaves a claimed
 * tab alone, so no two passes create its session or type its resume line (#152 r2).
 */
const claims = (): Set<string> => (g.__ptAutoResumeClaims ??= new Set());

/**
 * The target's presence and, when tmux says it is absent, its create: under the session's create gate, so the revive
 * route or the boot reconcile never creates it a second time (later_resume_revive_race). A session an open restart
 * holds is `restarting`, with no read and no create: the restart revives it and launches its agent (#163 r1 L1).
 */
const presenceThenCreate = (target: IAutoResumeTarget) => withSessionCreateGate(target.tmuxSession, async () => {
  if (isSessionRestarting(target.tmuxSession)) return 'restarting' as const;
  const presence = await sessionPresence(target.tmuxSession);
  if (presence === 'absent') {
    log.debug(`No tmux session, creating new: ${target.tmuxSession}`);
    await createSession(target.tmuxSession, 80, 24, undefined, { workspaceId: target.workspaceId, tabId: target.tabId });
  }
  return presence;
});

/** Resumes `targets`; returns those whose session presence was unknown (no create, no keys) for a later pass. */
export const executeAutoResume = async (targets: IAutoResumeTarget[]): Promise<IAutoResumeTarget[]> =>
  withOrchestrationMappingsRead(targets.map((target) => target.workspaceId), () => executeAutoResumeLocked(targets));

const executeAutoResumeLocked = async (targets: IAutoResumeTarget[]): Promise<IAutoResumeTarget[]> => {
  const held = claims();
  // A tab a retry pass holds now is that pass's: this pass neither creates its session nor types into it.
  const mine = targets.filter((target) => !held.has(target.tabId));
  for (const target of mine) held.add(target.tabId);
  try {
    // Phase 1: Sequential session creation — first createSession cold-starts tmux server, so avoid race
    let hasNewSession = false;
    const ready: IAutoResumeTarget[] = [];
    const unknown: IAutoResumeTarget[] = [];
    for (const target of mine) {
      const presence = await presenceThenCreate(target);
      if (presence === 'restarting') {
        log.info(`auto-resume skipped: ${target.tmuxSession} is restarting; the restart launches its agent`);
        unknownChain().pending.delete(target.tabId);
        continue;
      }
      // An unknown presence (the agent side did not answer) is no proof the session is gone: no second session, and no
      // resume keys into a pane this pass cannot see (S5d r1 gate).
      if (presence === 'unknown') {
        log.warn(`auto-resume skipped: the presence of ${target.tmuxSession} is unknown (the agent side did not answer)`);
        unknown.push(target);
        continue;
      }
      if (presence === 'absent') hasNewSession = true;
      ready.push(target);
    }
    // A target this pass settles leaves the retry chain: only one still unknown waits there.
    for (const target of ready) unknownChain().pending.delete(target.tabId);

    // Phase 2: Wait for shell initialization if new sessions were created (once)
    if (hasNewSession) {
      await sleep(SHELL_READY_DELAY_MS);
    }

    // Phase 3: Send resume commands in parallel. A restart that opened in the shell wait launches the agent itself.
    const toSend = ready.filter((target) => !isSessionRestarting(target.tmuxSession));
    await Promise.allSettled(toSend.map((target) => sendResumeKeys(target)));
    return unknown;
  } finally {
    for (const target of mine) held.delete(target.tabId);
  }
};

/** A live runner that answered unknown (a timeout, a full connection) is asked again this much later. */
export const UNKNOWN_RETRY_MS = 10_000;
/** The passes over the targets whose presence was unknown, after the first; a merge of new targets renews them. */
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

/** The one retry chain of a process (#152 r2): a later boot or reset merges its unknown targets into it. */
export interface IUnknownChain {
  /** By tab id: the targets still to ask. */
  pending: Map<string, IAutoResumeTarget>;
  passesLeft: number;
  running: Promise<void> | null;
  /** The targets still unknown after the last pass. */
  gaveUp: IAutoResumeTarget[];
}

export const newUnknownChain = (): IUnknownChain => ({ pending: new Map(), passesLeft: 0, running: null, gaveUp: [] });

const unknownChain = (): IUnknownChain => (g.__ptUnknownChain ??= newUnknownChain());

/**
 * The next chance: with no runner, its next hello (one listener, no poll); with a live one, `UNKNOWN_RETRY_MS`. The
 * chain starts only after a boot or reset pass returned, so the hello that precedes the boot's init never reaches it.
 */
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

const runUnknownChain = async (chain: IUnknownChain, deps: IUnknownRetryDeps): Promise<void> => {
  try {
    while (chain.passesLeft > 0 && chain.pending.size > 0) {
      chain.passesLeft -= 1;
      await nextChance(deps);
      const asked = [...chain.pending.values()];
      const still = new Set((await deps.resume(asked)).map((target) => target.tabId));
      // A target merged again during the pass is a new entry: it stays for the next pass.
      for (const target of asked) {
        if (!still.has(target.tabId) && chain.pending.get(target.tabId) === target) chain.pending.delete(target.tabId);
      }
    }
  } finally {
    if (chain.passesLeft === 0 && chain.pending.size > 0) {
      const left = [...chain.pending.values()];
      chain.gaveUp.push(...left);
      chain.pending.clear();
      log.warn(`auto-resume gave up after ${UNKNOWN_RETRY_PASSES} passes: ${left.map((target) => target.tmuxSession).join(', ')} still unknown`);
    }
  }
};

/**
 * Merges `unknown` into the chain and starts it unless it runs (#152 r1 (3), r2): a skipped target is asked again on
 * the runner's next hello, or, with a runner already live, a little later. Settles when the chain ends.
 */
export const mergeUnknownTargets = (chain: IUnknownChain, unknown: IAutoResumeTarget[], deps: IUnknownRetryDeps): Promise<void> => {
  if (unknown.length > 0) {
    for (const target of unknown) chain.pending.set(target.tabId, target);
    chain.passesLeft = UNKNOWN_RETRY_PASSES;
  }
  if (!chain.running && chain.pending.size > 0) {
    chain.running = runUnknownChain(chain, deps)
      .catch((err) => { log.error(`auto-resume retry failed: ${err instanceof Error ? err.message : err}`); })
      .finally(() => {
        chain.running = null;
        // A merge between the last pass and this line found the chain running: start it again for that merge.
        if (chain.pending.size > 0) void mergeUnknownTargets(chain, [], deps);
      });
  }
  return chain.running ?? Promise.resolve();
};

type TRetryOutcome = 'done' | 'unknown' | 'restarting';

/**
 * One target of a retry pass, inside the tab's dispatch lock, which a tab restart holds from its kill to its launch.
 * A Codex launch is confirmed after the lock, as the restart confirms its own (the hook takes the lock). The claim is
 * released when the locked work returns, before that confirm: a reset in the confirm's wait does not skip the tab (r3).
 */
const resumeOneLocked = ({ target, tab }: IAutoResumeEntry, releaseClaim: () => void): Promise<TRetryOutcome> =>
  withAgentDispatchThen(target.workspaceId, tab, async (): Promise<{ outcome: TRetryOutcome; confirm?: string }> => {
    // An open restart kills and revives this session, then launches its agent: no create and no resume line here.
    if (isSessionRestarting(target.tmuxSession)) return { outcome: 'restarting' };
    const presence = await presenceThenCreate(target);
    if (presence === 'restarting') return { outcome: 'restarting' };
    if (presence === 'unknown') return { outcome: 'unknown' };
    if (presence === 'absent') await sleep(SHELL_READY_DELAY_MS);
    const sent = await sendResumeKeys(target, true);
    return { outcome: 'done', ...(sent.confirm ? { confirm: sent.confirm } : {}) };
  }, async ({ outcome, confirm }) => {
    releaseClaim();
    if (confirm) {
      const confirmed = await confirmCodexLaunch(target.workspaceId, target.tabId, confirm);
      if (!confirmed.ok) log.warn(`${CODEX_RESUME_FAILURE[confirmed.step]}: ${target.tmuxSession} — ${confirmed.reason}`);
    }
    return outcome;
  });

/**
 * One retry pass. The layouts are read again: a tab closed since the boot pass is never resumed, nor its session made.
 * Each target is claimed, then resumed inside its dispatch lock; one another pass holds now is asked again next pass.
 */
export const resumeUnknownAgain = async (left: IAutoResumeTarget[]): Promise<IAutoResumeTarget[]> => {
  const ids = new Set(left.map((target) => target.tabId));
  const held = claims();
  const still: IAutoResumeTarget[] = [];
  for (const entry of (await findAutoResumeEntries()).filter((e) => ids.has(e.target.tabId))) {
    const { target } = entry;
    if (held.has(target.tabId)) {
      still.push(target);
      continue;
    }
    held.add(target.tabId);
    // Once only: after the release another pass may hold this tab, and its claim is not this pass's to drop.
    let claimed = true;
    const releaseClaim = () => {
      if (!claimed) return;
      claimed = false;
      held.delete(target.tabId);
    };
    try {
      const outcome = await resumeOneLocked(entry, releaseClaim);
      if (outcome === 'unknown') still.push(target);
      if (outcome === 'restarting') log.info(`auto-resume retry left ${target.tmuxSession} to its open restart`);
    } catch (err) {
      log.error(`auto-resume retry of ${target.tmuxSession} failed: ${err instanceof Error ? err.message : err}`);
      still.push(target);
    } finally {
      releaseClaim();
    }
  }
  return still;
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

/** Merges the unknown targets into the process's one retry chain, never awaited: the boot and the reset go on. */
const retryLater = (unknown: IAutoResumeTarget[]): void => {
  if (unknown.length === 0) return;
  void mergeUnknownTargets(unknownChain(), unknown, defaultRetryDeps());
};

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
