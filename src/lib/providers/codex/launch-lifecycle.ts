import path from 'path';
import { nanoid } from 'nanoid';
import { findTab } from '@/lib/cli-utils';
import { mutateTabAtomically } from '@/lib/layout-store';
import {
  getProcessArgv,
  getProcessStartTimeMs,
  processState,
  readChildPids,
} from '@/lib/process-utils';
import { getSessionPanePid } from '@/lib/tmux';
import {
  CODEX_LAUNCHER_SCRIPT,
  codexProvider,
} from '@/lib/providers/codex';
import { findCodexSessionByIdOrFail } from '@/lib/providers/codex/session-detection';
import { agentStat } from '@/lib/path-validation';
import { createLogger } from '@/lib/logger';
import { failureCode } from '@/lib/transcript-source';
import type {
  IAgentLaunchConfig,
  ICodexActiveLaunch,
  ICodexLaunchObservationBoundary,
  ICodexLaunchProcessIdentity,
  ICodexPendingLaunch,
  ITab,
} from '@/types/terminal';

const log = createLogger('codex-launch');

const PROCESS_PROOF_ATTEMPTS = 5;
const PROCESS_PROOF_RETRY_MS = 40;
/**
 * Proof failures a single process-tree read can produce transiently. The Linux walk reads each
 * thread's /proc children list; a thread exiting mid-read moves its children to another thread,
 * so one call can miss a live child. The proof reads the tree once more before a live hook holds
 * the generation on one of these; a definitive failure (an identity replaced) is never retried.
 */
const TREE_READ_REASONS: ReadonlySet<string> = new Set([
  'process-lineage-mismatch',
  'agent-not-launcher-child',
  'competing-agent-process',
]);
/**
 * The proof's one "cannot tell": the pane, a process, its identity or its children could not be read. It is asked again
 * at once; an active generation held for it is the only kind a later receipt can prove again
 * (`revalidateHeldCodexRuntime`). It never says that the agent is gone.
 */
export const CODEX_PROCESS_UNREAD = 'process-identity-unavailable';
/**
 * The most processes below a pane that the proof walks (later_codex_unread_proof). A larger tree cannot be decided, so the
 * proof is unread: it holds nothing. The children come from /proc, read 32 at a time, in one walk of the pane (the
 * agent's lineage comes from its parents, #208 r1 (2)). Measured 4 Dec 2026 on mdserver1 at load 9, 1 000 processes: the
 * walk and their argv reads took 200-285 ms (300-410 ms with the second walk this replaced). The #208 review measured
 * 537-648 ms with two walks at load 21, so about 0.4 s there: a burst of three live hooks, one at a time in the tab's
 * lock, ends near the 1.5 s deadline (CODEX_HOOK_DEADLINE_MS). It was 128, which a codex that runs a build passed.
 */
export const CODEX_MAX_PROCESS_TREE_NODES = 1_024;
/** How many children lists or argv reads the proof has open at once. */
const PROCESS_READ_BATCH = 32;
/** The deadline of a live Codex hook, from the start of the request: the hook script's POST ends at 2 s. */
export const CODEX_HOOK_DEADLINE_MS = 1_500;
/** Why a proof is unread when the tree is too large to decide (the `cause` of the result). */
export const CODEX_PROCESS_TREE_OVER_LIMIT = 'process-tree-over-limit';
export const CODEX_LAUNCH_PREPARED_TIMEOUT_MS = 60_000;
export const CODEX_LAUNCH_SUBMITTED_TIMEOUT_MS = 15_000;

interface ICodexLaunchLifecycleGlobal {
  targetLocks: Map<string, Promise<void>>;
}

const g = globalThis as unknown as { __ptCodexLaunchLifecycle?: ICodexLaunchLifecycleGlobal };
if (!g.__ptCodexLaunchLifecycle) g.__ptCodexLaunchLifecycle = { targetLocks: new Map() };
const state = g.__ptCodexLaunchLifecycle;

export interface ICodexLaunchIntent {
  generation: string;
  workspaceId: string;
  tabId: string;
  sessionName: string;
  resumeSessionId: string | null;
  launchedConfig: IAgentLaunchConfig;
}

export interface IBeginCodexLaunchOptions {
  resumeSessionId?: string | null;
  transitionToCodexPanel?: boolean;
}

export type TCodexLaunchTransitionResult =
  | { ok: true; state: 'prepared' | 'submitted' | 'held'; intent: ICodexLaunchIntent }
  | { ok: false; state: 'not-found' | 'stale' | 'invalid'; reason: string };

export interface ICodexLaunchReceipt {
  workspaceId: string;
  tabId: string;
  generation: string;
  launcherPid: number;
  childPid: number;
}

/**
 * `unread`: the proof could not be read, nothing changed, and the launcher sends the receipt again
 * (later_codex_unread_proof).
 */
export type TCodexLaunchConfirmationResult =
  | { ok: true; state: 'confirmed' | 'duplicate' | 'revalidated'; active: ICodexActiveLaunch }
  | { ok: false; state: 'not-found' | 'stale' | 'held' | 'unread'; reason: string };

/** A failure whose reason is CODEX_PROCESS_UNREAD could not be read; any other reason says that the process is wrong. */
export type TCodexRuntimeVerification =
  | { ok: true; launcher: ICodexLaunchProcessIdentity; agent: ICodexLaunchProcessIdentity }
  | { ok: false; reason: string; cause?: string };

/**
 * The generation that hooks of this launch may apply to: an active one, or one held only because a proof could not be
 * read. A hold for any other reason says that the process was wrong, and it stays until a relaunch.
 */
export const isCurrentCodexRuntime = (active: ICodexActiveLaunch | undefined): active is ICodexActiveLaunch =>
  !!active && (active.phase === 'active' || (active.phase === 'held' && active.heldReason === CODEX_PROCESS_UNREAD));

export type TCodexBootstrapClaimResult =
  | { ok: true; generation: string }
  | { ok: false; reason: string; modelStatus?: import('./model-observation').ICodexModelStatus };

const targetKey = (workspaceId: string, tabId: string): string => `${workspaceId}\0${tabId}`;

export const withCodexTargetLock = async <T>(
  workspaceId: string,
  tabId: string,
  work: () => Promise<T>,
): Promise<T> => {
  const key = targetKey(workspaceId, tabId);
  const previous = state.targetLocks.get(key) ?? Promise.resolve();
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const current = previous.then(() => gate);
  state.targetLocks.set(key, current);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (state.targetLocks.get(key) === current) state.targetLocks.delete(key);
  }
};

const launchConfig = (tab: ITab): IAgentLaunchConfig => ({
  ...(tab.agentLaunchConfig?.model ? { model: tab.agentLaunchConfig.model } : {}),
  ...(tab.agentLaunchConfig?.effort ? { effort: tab.agentLaunchConfig.effort } : {}),
});

const sameLaunchConfig = (left: IAgentLaunchConfig, right: IAgentLaunchConfig): boolean =>
  (left.model ?? null) === (right.model ?? null)
  && (left.effort ?? null) === (right.effort ?? null);

const intentFromPending = (pending: ICodexPendingLaunch): ICodexLaunchIntent => ({
  generation: pending.generation,
  workspaceId: pending.workspaceId,
  tabId: pending.tabId,
  sessionName: pending.sessionName,
  resumeSessionId: pending.resumeSessionId,
  launchedConfig: { ...pending.launchedConfig },
});

const observationBoundaryForResume = async (
  resumeSessionId: string | null,
): Promise<ICodexLaunchObservationBoundary | null> => {
  if (!resumeSessionId) return null;
  try {
    const session = await findCodexSessionByIdOrFail(resumeSessionId);
    if (!session?.jsonlPath) return null;
    // Through the agent side (S5b2-2d). A rollout absent, unreadable or no file leaves no boundary: the model observation
    // of a resumed launch is then unknown (observation-unavailable), never a model read from before the launch.
    const stat = await agentStat(session.jsonlPath);
    if (stat?.kind !== 'file') return null;
    return {
      sessionId: resumeSessionId,
      jsonlPath: session.jsonlPath,
      byteOffset: stat.size,
    };
  } catch (error) {
    log.warn({ code: failureCode(error), resumeSessionId }, 'the rollout of a resumed codex could not be read: its model stays unknown');
    return null;
  }
};

export const beginCodexLaunchLocked = async (
  workspaceId: string,
  tabId: string,
  options: IBeginCodexLaunchOptions = {},
): Promise<TCodexLaunchTransitionResult> => {
  const resumeSessionId = options.resumeSessionId?.trim() || null;
  if (resumeSessionId && !codexProvider.isValidSessionId(resumeSessionId)) {
    return { ok: false, state: 'invalid', reason: 'invalid-resume-session' };
  }
  const boundary = await observationBoundaryForResume(resumeSessionId);
  const generation = `codex-${nanoid(24)}`;
  const result = await mutateTabAtomically(workspaceId, tabId, (tab) => {
    const mayTransition = options.transitionToCodexPanel === true
      && (tab.panelType === 'terminal' || tab.panelType === 'agent-sessions');
    if (tab.panelType !== 'codex-cli' && !mayTransition) {
      return { changed: false, value: null as ICodexLaunchIntent | null };
    }
    if (mayTransition) tab.panelType = 'codex-cli';
    const previous = tab.codexLaunchRuntime?.active;
    const pending: ICodexPendingLaunch = {
      generation,
      workspaceId,
      tabId,
      sessionName: tab.sessionName,
      resumeSessionId,
      launchedConfig: launchConfig(tab),
      observationBoundary: boundary,
      priorLauncher: previous?.launcher ?? null,
      priorAgent: previous?.agent ?? null,
      phase: 'prepared',
      preparedAt: new Date().toISOString(),
    };
    tab.codexLaunchRuntime = {
      ...(previous ? { active: previous } : {}),
      pending,
    };
    return { changed: true, value: intentFromPending(pending) };
  });
  if (!result.found) return { ok: false, state: 'not-found', reason: 'tab-not-found' };
  if (!result.value) return { ok: false, state: 'invalid', reason: 'not-codex-tab' };
  return { ok: true, state: 'prepared', intent: result.value };
};

export const beginCodexLaunch = (
  workspaceId: string,
  tabId: string,
  options: IBeginCodexLaunchOptions = {},
): Promise<TCodexLaunchTransitionResult> =>
  withCodexTargetLock(workspaceId, tabId, () => beginCodexLaunchLocked(workspaceId, tabId, options));

const transitionPending = async (
  workspaceId: string,
  tabId: string,
  generation: string,
  phase: 'submitted' | 'held',
  reason?: string,
): Promise<TCodexLaunchTransitionResult> => {
  const result = await mutateTabAtomically(workspaceId, tabId, (tab) => {
    const pending = tab.codexLaunchRuntime?.pending;
    if (!pending || pending.generation !== generation || pending.phase === 'held') {
      return { changed: false, value: null as ICodexLaunchIntent | null };
    }
    pending.phase = phase;
    if (phase === 'submitted') pending.submittedAt = new Date().toISOString();
    if (phase === 'held') pending.heldReason = reason || 'launch-failed';
    return { changed: true, value: intentFromPending(pending) };
  });
  if (!result.found) return { ok: false, state: 'not-found', reason: 'tab-not-found' };
  if (!result.value) return { ok: false, state: 'stale', reason: 'launch-generation-not-current' };
  return { ok: true, state: phase, intent: result.value };
};

export const markCodexLaunchSubmittedLocked = (
  workspaceId: string,
  tabId: string,
  generation: string,
): Promise<TCodexLaunchTransitionResult> =>
  transitionPending(workspaceId, tabId, generation, 'submitted');

export const markCodexLaunchSubmitted = (
  workspaceId: string,
  tabId: string,
  generation: string,
): Promise<TCodexLaunchTransitionResult> =>
  withCodexTargetLock(workspaceId, tabId, () =>
    markCodexLaunchSubmittedLocked(workspaceId, tabId, generation));

export const holdCodexLaunchLocked = (
  workspaceId: string,
  tabId: string,
  generation: string,
  reason: string,
): Promise<TCodexLaunchTransitionResult> =>
  transitionPending(workspaceId, tabId, generation, 'held', reason);

export const holdCodexLaunch = (
  workspaceId: string,
  tabId: string,
  generation: string,
  reason: string,
): Promise<TCodexLaunchTransitionResult> =>
  withCodexTargetLock(workspaceId, tabId, () =>
    holdCodexLaunchLocked(workspaceId, tabId, generation, reason));

export const reconcileCodexLaunchTimeout = (
  workspaceId: string,
  tabId: string,
  nowMs = Date.now(),
): Promise<TCodexLaunchTransitionResult | null> =>
  withCodexTargetLock(workspaceId, tabId, async () => {
    const found = await findTab(workspaceId, tabId);
    const pending = found?.tab.codexLaunchRuntime?.pending;
    if (!pending || pending.phase === 'held') return null;
    const since = Date.parse(pending.phase === 'submitted'
      ? pending.submittedAt ?? pending.preparedAt
      : pending.preparedAt);
    const timeout = pending.phase === 'submitted'
      ? CODEX_LAUNCH_SUBMITTED_TIMEOUT_MS
      : CODEX_LAUNCH_PREPARED_TIMEOUT_MS;
    if (!Number.isFinite(since) || nowMs - since < timeout) return null;
    return holdCodexLaunchLocked(
      workspaceId,
      tabId,
      pending.generation,
      pending.phase === 'submitted' ? 'launch-confirmation-timeout' : 'launch-submission-timeout',
    );
  });

export const resolveCodexLaunchIntent = async (
  workspaceId: string,
  tabId: string,
  generation: string,
  sessionName: string,
): Promise<ICodexLaunchIntent | null> => {
  const found = await findTab(workspaceId, tabId);
  const pending = found?.tab.codexLaunchRuntime?.pending;
  if (!pending || pending.generation !== generation || pending.sessionName !== sessionName) return null;
  if (pending.workspaceId !== workspaceId || pending.tabId !== tabId || pending.phase === 'held') return null;
  return intentFromPending(pending);
};

export const resolvePreparedCodexLaunchIntent = async (
  workspaceId: string,
  tabId: string,
  generation: string,
  sessionName: string,
): Promise<ICodexLaunchIntent | null> => {
  const found = await findTab(workspaceId, tabId);
  const pending = found?.tab.codexLaunchRuntime?.pending;
  if (!pending || pending.phase !== 'prepared') return null;
  return resolveCodexLaunchIntent(workspaceId, tabId, generation, sessionName);
};

/** A pid's identity now: null when it is known to be gone, `unknown` when its state or its start time could not be read. */
const processIdentity = async (pid: number): Promise<ICodexLaunchProcessIdentity | 'unknown' | null> => {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const state = await processState(pid);
  if (state !== 'running') return state === 'gone' ? null : 'unknown';
  const startedAtMs = await getProcessStartTimeMs(pid, { timeoutMs: 1_000 });
  return startedAtMs === null ? 'unknown' : { pid, startedAtMs };
};

const sameProcess = (left: ICodexLaunchProcessIdentity, right: ICodexLaunchProcessIdentity): boolean =>
  left.pid === right.pid && left.startedAtMs === right.startedAtMs;

const identityState = async (identity: ICodexLaunchProcessIdentity): Promise<'alive' | 'gone' | 'unknown'> => {
  const current = await processIdentity(identity.pid);
  if (current === 'unknown') return 'unknown';
  return current !== null && sameProcess(current, identity) ? 'alive' : 'gone';
};

/** `reads` over `items`, at most PROCESS_READ_BATCH at once, in order. */
const inBatches = async <T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> => {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += PROCESS_READ_BATCH) {
    results.push(...await Promise.all(items.slice(i, i + PROCESS_READ_BATCH).map(read)));
  }
  return results;
};

interface IProcessTree {
  /** Every process below the root, in the order the walk found them. */
  pids: number[];
  /** Each one's parent in this one walk. */
  parentOf: Map<number, number>;
}

/**
 * Every process below `rootPid`, one level at a time, with its parent: `too-large` past CODEX_MAX_PROCESS_TREE_NODES,
 * `unknown` when the children of one could not be listed.
 */
const collectDescendants = async (rootPid: number): Promise<IProcessTree | 'unknown' | 'too-large'> => {
  const pids: number[] = [];
  const parentOf = new Map<number, number>();
  const seen = new Set([rootPid]);
  let level = [rootPid];
  while (level.length > 0) {
    const next: number[] = [];
    for (const [index, children] of (await inBatches(level, readChildPids)).entries()) {
      if (children === null) return 'unknown';
      for (const child of children) {
        if (seen.has(child)) continue;
        seen.add(child);
        pids.push(child);
        parentOf.set(child, level[index]);
        if (pids.length > CODEX_MAX_PROCESS_TREE_NODES) return 'too-large';
        next.push(child);
      }
    }
    level = next;
  }
  return { pids, parentOf };
};

/**
 * The agent and every process below it, from the pane walk's own parents (#208 r1 (2)): no second walk, so a process
 * that moves between two walks cannot make them disagree.
 */
const lineageOf = (tree: IProcessTree, agentPid: number): Set<number> => {
  const lineage = new Set<number>([agentPid]);
  const outside = new Set<number>();
  for (const pid of tree.pids) {
    const path: number[] = [];
    let current: number | undefined = pid;
    while (current !== undefined && !lineage.has(current) && !outside.has(current)) {
      path.push(current);
      current = tree.parentOf.get(current);
    }
    const into = current !== undefined && lineage.has(current) ? lineage : outside;
    for (const step of path) into.add(step);
  }
  return lineage;
};

const UNREAD_PROOF = { ok: false, reason: CODEX_PROCESS_UNREAD } as const;
const OVER_LIMIT_PROOF = { ok: false, reason: CODEX_PROCESS_UNREAD, cause: CODEX_PROCESS_TREE_OVER_LIMIT } as const;

const flagValue = (argv: string[], flag: string): string | null => {
  const indexes = argv.flatMap((value, index) => value === flag ? [index] : []);
  if (indexes.length !== 1) return null;
  return argv[indexes[0] + 1] ?? null;
};

const isExpectedLauncher = (
  argv: string[],
  pending: Pick<ICodexPendingLaunch, 'generation' | 'workspaceId' | 'tabId' | 'sessionName'>,
): boolean => argv.length >= 2
  && ['node', 'nodejs'].includes(path.basename(argv[0]))
  && path.resolve(argv[1]) === path.resolve(CODEX_LAUNCHER_SCRIPT)
  && flagValue(argv, '--generation') === pending.generation
  && flagValue(argv, '--workspace-id') === pending.workspaceId
  && flagValue(argv, '--tab-id') === pending.tabId
  && flagValue(argv, '--session-name') === pending.sessionName;

const isCodexCli = (argv: string[]): boolean => {
  const executable = path.basename(argv[0] ?? '');
  return executable === 'codex' || path.basename(argv[1] ?? '') === 'codex.js';
};

const includesPair = (argv: string[], first: string, second: string): boolean =>
  argv.some((value, index) => value === first && argv[index + 1] === second);

const matchesIssuedPolicy = (argv: string[], pending: ICodexPendingLaunch): boolean => {
  const modelValues = argv.flatMap((value, index) => value === '--model' ? [argv[index + 1]] : []);
  if (pending.launchedConfig.model) {
    if (modelValues.length !== 1 || modelValues[0] !== pending.launchedConfig.model) return false;
  } else if (modelValues.length > 0) return false;

  const effortValues = argv.flatMap((value, index) =>
    value === '-c' && argv[index + 1]?.startsWith('model_reasoning_effort=')
      ? [argv[index + 1].slice('model_reasoning_effort='.length)]
      : []);
  if (pending.launchedConfig.effort) {
    if (effortValues.length !== 1 || effortValues[0] !== pending.launchedConfig.effort) return false;
  } else if (effortValues.length > 0) return false;

  if (pending.resumeSessionId) return includesPair(argv, 'resume', pending.resumeSessionId);
  return !argv.includes('resume');
};

const verifyProcessProofOnce = async (
  tab: ITab,
  pending: ICodexPendingLaunch,
  launcherPid: number,
  childPid: number,
): Promise<TCodexRuntimeVerification> => {
  if (launcherPid === childPid) return { ok: false, reason: 'invalid-process-identity' };
  const panePid = await getSessionPanePid(tab.sessionName);
  // tmux gives no pid for a pane that is gone and for one it could not read: cannot tell.
  if (panePid === null) return UNREAD_PROOF;
  const tree = await collectDescendants(panePid);
  if (tree === 'unknown') return UNREAD_PROOF;
  if (tree === 'too-large') return OVER_LIMIT_PROOF;
  const descendants = tree.pids;
  if (!descendants.includes(launcherPid) || !descendants.includes(childPid)) {
    return { ok: false, reason: 'process-lineage-mismatch' };
  }
  const directChildren = await readChildPids(launcherPid);
  if (directChildren === null) return UNREAD_PROOF;
  if (!directChildren.includes(childPid)) return { ok: false, reason: 'agent-not-launcher-child' };

  const [launcher, agent, launcherArgv, agentArgv] = await Promise.all([
    processIdentity(launcherPid),
    processIdentity(childPid),
    getProcessArgv(launcherPid),
    getProcessArgv(childPid),
  ]);
  // An empty argv: the process ended between the reads, so this read cannot tell.
  if (!launcher || launcher === 'unknown' || !agent || agent === 'unknown' || !launcherArgv?.length || !agentArgv?.length) {
    return UNREAD_PROOF;
  }
  if (!isExpectedLauncher(launcherArgv, pending)) return { ok: false, reason: 'launcher-identity-mismatch' };
  if (!isCodexCli(agentArgv) || !matchesIssuedPolicy(agentArgv, pending)) {
    return { ok: false, reason: 'agent-command-mismatch' };
  }
  for (const prior of [pending.priorLauncher, pending.priorAgent]) {
    const priorState = prior ? await identityState(prior) : 'gone';
    if (priorState === 'alive') return { ok: false, reason: 'prior-runtime-still-active' };
    if (priorState === 'unknown') return UNREAD_PROOF;
  }

  const agentLineage = lineageOf(tree, childPid);
  // Each other process of the pane, read once (#200 r1 (5)): the launcher and the agent are read above. A process that
  // names a launcher, or codex outside the agent's own tree, is wrong, also when another could not be read. One that
  // could not be read may be either, so the proof cannot tell. An empty argv is a process that ended: no competitor.
  const others = descendants.filter((pid) => pid !== launcherPid && pid !== childPid);
  const argvs = await inBatches(others, getProcessArgv);
  // node (or nodejs) running the launcher script: the same test as isExpectedLauncher's first two (#208 r1 (1)).
  const isLauncher = (argv: string[]) => argv.length >= 2 && ['node', 'nodejs'].includes(path.basename(argv[0]))
    && path.resolve(argv[1]) === path.resolve(CODEX_LAUNCHER_SCRIPT);
  let unread = false;
  let competingAgent = false;
  for (const [index, argv] of argvs.entries()) {
    if (argv === null) unread = true;
    else if (isLauncher(argv)) return { ok: false, reason: 'competing-launcher-process' };
    else if (!agentLineage.has(others[index]) && isCodexCli(argv)) competingAgent = true;
  }
  if (competingAgent) return { ok: false, reason: 'competing-agent-process' };
  if (unread) return UNREAD_PROOF;
  return { ok: true, launcher, agent };
};

/**
 * The proof, asked again: an unread one up to PROCESS_PROOF_ATTEMPTS times, 40 ms apart, never past `deadline` (a
 * `performance.now()` time). A wrong tree is read once more, which is not counted. A tree over the limit is not asked
 * again: its size does not change in 40 ms.
 */
const verifyProcessProof = async (
  tab: ITab,
  pending: ICodexPendingLaunch,
  launcherPid: number,
  childPid: number,
  deadline?: number,
): Promise<TCodexRuntimeVerification> => {
  let treeReread = false;
  let unreadAttempts = 0;
  for (;;) {
    const began = performance.now();
    const result = await verifyProcessProofOnce(tab, pending, launcherPid, childPid);
    const took = performance.now() - began;
    if (result.ok) return result;
    if (TREE_READ_REASONS.has(result.reason) && !treeReread) {
      treeReread = true;
      continue;
    }
    if (result.reason !== CODEX_PROCESS_UNREAD || result.cause) return result;
    unreadAttempts += 1;
    // One more attempt takes about as long as the last one (#208 r1 (3)): none that would end past the deadline.
    const late = deadline !== undefined && performance.now() + PROCESS_PROOF_RETRY_MS + took >= deadline;
    if (unreadAttempts >= PROCESS_PROOF_ATTEMPTS || late) return result;
    await new Promise<void>((resolve) => setTimeout(resolve, PROCESS_PROOF_RETRY_MS));
  }
};

const pendingFromActive = (active: ICodexActiveLaunch): ICodexPendingLaunch => ({
  generation: active.generation,
  workspaceId: active.workspaceId,
  tabId: active.tabId,
  sessionName: active.sessionName,
  resumeSessionId: active.resumeSessionId,
  launchedConfig: active.launchedConfig,
  observationBoundary: active.observationBoundary,
  priorLauncher: null,
  priorAgent: null,
  phase: 'submitted',
  preparedAt: active.confirmedAt,
  submittedAt: active.confirmedAt,
});

/** The proof of the tab's current generation (`isCurrentCodexRuntime`). It changes nothing: `settleCodexActiveProof` does. */
export const verifyCodexActiveRuntime = async (tab: ITab, deadline?: number): Promise<TCodexRuntimeVerification> => {
  const active = tab.codexLaunchRuntime?.active;
  if (!isCurrentCodexRuntime(active) || tab.codexLaunchRuntime?.pending) {
    return { ok: false, reason: 'launch-runtime-unavailable' };
  }
  return verifyRecordedCodexRuntime(tab, active, deadline);
};

const verifyRecordedCodexRuntime = async (
  tab: ITab,
  active: ICodexActiveLaunch,
  deadline?: number,
): Promise<TCodexRuntimeVerification> => {
  const proof = await verifyProcessProof(tab, pendingFromActive(active), active.launcher.pid, active.agent.pid, deadline);
  if (!proof.ok) return proof;
  if (!sameProcess(proof.launcher, active.launcher) || !sameProcess(proof.agent, active.agent)) {
    return { ok: false, reason: 'process-identity-replaced' };
  }
  return proof;
};

interface ICodexRevalidationSnapshot {
  active: ICodexActiveLaunch;
  sessionId: string | null;
  jsonlPath: string | null;
  desiredConfig: IAgentLaunchConfig;
}

const cloneActiveLaunch = (active: ICodexActiveLaunch): ICodexActiveLaunch => ({
  ...active,
  launchedConfig: { ...active.launchedConfig },
  observationBoundary: active.observationBoundary ? { ...active.observationBoundary } : null,
  launcher: { ...active.launcher },
  agent: { ...active.agent },
});

const sameObservationBoundary = (
  left: ICodexLaunchObservationBoundary | null,
  right: ICodexLaunchObservationBoundary | null,
): boolean => left === right || (!!left && !!right
  && left.sessionId === right.sessionId
  && left.jsonlPath === right.jsonlPath
  && left.byteOffset === right.byteOffset);

const sameActiveLaunch = (left: ICodexActiveLaunch, right: ICodexActiveLaunch): boolean =>
  left.generation === right.generation
  && left.workspaceId === right.workspaceId
  && left.tabId === right.tabId
  && left.sessionName === right.sessionName
  && left.resumeSessionId === right.resumeSessionId
  && sameLaunchConfig(left.launchedConfig, right.launchedConfig)
  && sameObservationBoundary(left.observationBoundary, right.observationBoundary)
  && sameProcess(left.launcher, right.launcher)
  && sameProcess(left.agent, right.agent)
  && left.phase === right.phase
  && left.bootstrap === right.bootstrap
  && left.confirmedAt === right.confirmedAt
  && left.heldReason === right.heldReason;

const revalidateHeldCodexRuntime = async (
  receipt: ICodexLaunchReceipt,
  tab: ITab,
  active: ICodexActiveLaunch,
): Promise<TCodexLaunchConfirmationResult> => {
  if (active.heldReason !== CODEX_PROCESS_UNREAD) {
    return { ok: false, state: 'held', reason: active.heldReason ?? 'launch-runtime-held' };
  }
  const snapshot: ICodexRevalidationSnapshot = {
    active: cloneActiveLaunch(active),
    sessionId: codexProvider.readSessionId(tab),
    jsonlPath: codexProvider.readJsonlPath(tab),
    desiredConfig: launchConfig(tab),
  };
  if (!sameLaunchConfig(snapshot.active.launchedConfig, snapshot.desiredConfig)) {
    return { ok: false, state: 'held', reason: 'launch-policy-changed' };
  }
  const proof = await verifyRecordedCodexRuntime(tab, snapshot.active);
  if (!proof.ok) {
    if (proof.reason === CODEX_PROCESS_UNREAD) return { ok: false, state: 'unread', reason: proof.reason };
    await holdCodexActiveGeneration(receipt.workspaceId, receipt.tabId, receipt.generation, proof.reason);
    return { ok: false, state: 'held', reason: proof.reason };
  }

  const committed = await mutateTabAtomically(receipt.workspaceId, receipt.tabId, (current) => {
    const currentActive = current.codexLaunchRuntime?.active;
    const unchanged = !!currentActive
      && !current.codexLaunchRuntime?.pending
      && sameActiveLaunch(currentActive, snapshot.active)
      && codexProvider.readSessionId(current) === snapshot.sessionId
      && codexProvider.readJsonlPath(current) === snapshot.jsonlPath
      && sameLaunchConfig(launchConfig(current), snapshot.desiredConfig);
    if (!unchanged) return { changed: false, value: null as ICodexActiveLaunch | null };
    currentActive.phase = 'active';
    delete currentActive.heldReason;
    return { changed: true, value: currentActive };
  });
  if (!committed.found) return { ok: false, state: 'not-found', reason: 'tab-not-found' };
  if (!committed.value) return { ok: false, state: 'stale', reason: 'launch-runtime-changed' };
  return { ok: true, state: 'revalidated', active: committed.value };
};

/**
 * What a proof of `snapshot` (the tab's current generation, read before the proof) changes. Good: a hold for an unread
 * proof is cleared, only when it is still the hold (`generation-not-active` when the generation changed or a wrong-process
 * hold came meanwhile). Unread: nothing. Wrong: the generation is held.
 */
export const settleCodexActiveProof = async (
  workspaceId: string,
  tabId: string,
  snapshot: ICodexActiveLaunch,
  proof: TCodexRuntimeVerification,
): Promise<{ ok: true } | { ok: false; reason: string; cause?: string }> => {
  if (!proof.ok) {
    await holdCodexActiveGeneration(workspaceId, tabId, snapshot.generation, proof.reason);
    return proof;
  }
  if (snapshot.phase === 'active') return { ok: true };
  const cleared = await mutateTabAtomically(workspaceId, tabId, (tab) => {
    const active = tab.codexLaunchRuntime?.active;
    if (tab.codexLaunchRuntime?.pending || active?.generation !== snapshot.generation || !isCurrentCodexRuntime(active)) {
      return { changed: false, value: false };
    }
    if (active.phase === 'active') return { changed: false, value: true };
    active.phase = 'active';
    delete active.heldReason;
    return { changed: true, value: true };
  });
  return cleared.found && cleared.value ? { ok: true } : { ok: false, reason: 'generation-not-active' };
};

/**
 * Hold `generation` for a proof that found the wrong process. A hold for an unread proof is replaced, so a later good
 * proof cannot clear it; any other hold stays as it is. An unread proof holds nothing (later_codex_unread_proof).
 */
export const holdCodexActiveGeneration = async (
  workspaceId: string,
  tabId: string,
  generation: string,
  reason: string,
): Promise<void> => {
  if (reason === CODEX_PROCESS_UNREAD) return;
  await mutateTabAtomically(workspaceId, tabId, (tab) => {
    const active = tab.codexLaunchRuntime?.active;
    if (!isCurrentCodexRuntime(active) || active.generation !== generation) {
      return { changed: false, value: undefined };
    }
    active.phase = 'held';
    active.heldReason = reason;
    return { changed: true, value: undefined };
  });
};

export const confirmCodexLaunchReceiptLocked = async (
  receipt: ICodexLaunchReceipt,
): Promise<TCodexLaunchConfirmationResult> => {
  const found = await findTab(receipt.workspaceId, receipt.tabId);
  if (!found) return { ok: false, state: 'not-found', reason: 'tab-not-found' };
  const { tab } = found;
  const active = tab.codexLaunchRuntime?.active;
  const pending = tab.codexLaunchRuntime?.pending;
  if (!pending && active?.generation === receipt.generation) {
    if (active.launcher.pid !== receipt.launcherPid || active.agent.pid !== receipt.childPid) {
      return { ok: false, state: 'stale', reason: 'receipt-process-identity-mismatch' };
    }
    if (active.phase === 'held') return revalidateHeldCodexRuntime(receipt, tab, active);
    const proof = await verifyCodexActiveRuntime(tab);
    if (proof.ok) return { ok: true, state: 'duplicate', active };
    if (proof.reason === CODEX_PROCESS_UNREAD) return { ok: false, state: 'unread', reason: proof.reason };
    await holdCodexActiveGeneration(receipt.workspaceId, receipt.tabId, receipt.generation, proof.reason);
    return { ok: false, state: 'held', reason: proof.reason };
  }
  if (!pending || pending.generation !== receipt.generation || pending.phase === 'held') {
    return { ok: false, state: 'stale', reason: 'launch-generation-not-current' };
  }
  if (pending.workspaceId !== receipt.workspaceId || pending.tabId !== receipt.tabId
    || pending.sessionName !== tab.sessionName) {
    await holdCodexLaunchLocked(receipt.workspaceId, receipt.tabId, receipt.generation, 'launch-identity-mismatch');
    return { ok: false, state: 'held', reason: 'launch-identity-mismatch' };
  }

  const proof = await verifyProcessProof(tab, pending, receipt.launcherPid, receipt.childPid);
  // Unread: the launch stays submitted, and the launcher sends the receipt again (later_codex_unread_proof).
  if (!proof.ok && proof.reason === CODEX_PROCESS_UNREAD) return { ok: false, state: 'unread', reason: proof.reason };
  if (!proof.ok) {
    await holdCodexLaunchLocked(receipt.workspaceId, receipt.tabId, receipt.generation, proof.reason);
    return { ok: false, state: 'held', reason: proof.reason };
  }
  const committed = await mutateTabAtomically(receipt.workspaceId, receipt.tabId, (current) => {
    const currentPending = current.codexLaunchRuntime?.pending;
    if (!currentPending || currentPending.generation !== receipt.generation || currentPending.phase === 'held') {
      return { changed: false, value: null as ICodexActiveLaunch | null };
    }
    const next: ICodexActiveLaunch = {
      generation: currentPending.generation,
      workspaceId: currentPending.workspaceId,
      tabId: currentPending.tabId,
      sessionName: currentPending.sessionName,
      resumeSessionId: currentPending.resumeSessionId,
      launchedConfig: { ...currentPending.launchedConfig },
      observationBoundary: currentPending.observationBoundary,
      launcher: proof.launcher,
      agent: proof.agent,
      phase: 'active',
      bootstrap: 'unused',
      confirmedAt: new Date().toISOString(),
    };
    current.codexLaunchRuntime = { active: next };
    codexProvider.writeSessionId(current, currentPending.resumeSessionId);
    codexProvider.writeJsonlPath(current, null);
    codexProvider.writeSummary(current, null);
    current.lastUserMessage = null;
    return { changed: true, value: next };
  });
  if (!committed.found) return { ok: false, state: 'not-found', reason: 'tab-not-found' };
  if (!committed.value) return { ok: false, state: 'stale', reason: 'launch-generation-not-current' };
  return { ok: true, state: 'confirmed', active: committed.value };
};

export const confirmCodexLaunchReceipt = (receipt: ICodexLaunchReceipt): Promise<TCodexLaunchConfirmationResult> =>
  withCodexTargetLock(receipt.workspaceId, receipt.tabId, () => confirmCodexLaunchReceiptLocked(receipt));

export const claimCodexBootstrapLocked = async (
  workspaceId: string,
  tabId: string,
): Promise<TCodexBootstrapClaimResult> => {
  const found = await findTab(workspaceId, tabId);
  if (!found) return { ok: false, reason: 'tab-not-found' };
  const tab = found.tab;
  const active = tab.codexLaunchRuntime?.active;
  if (!active || active.phase !== 'active' || tab.codexLaunchRuntime?.pending) {
    return { ok: false, reason: 'launch-runtime-unavailable' };
  }
  if (active.bootstrap !== 'unused') return { ok: false, reason: 'bootstrap-consumed' };
  if (!sameLaunchConfig(active.launchedConfig, launchConfig(tab))) {
    return { ok: false, reason: 'launch-policy-changed' };
  }
  const { getCodexModelStatus } = await import('./model-observation');
  const modelStatus = await getCodexModelStatus(tab);
  if (modelStatus.status !== 'unknown' || modelStatus.reason !== 'awaiting-first-turn') {
    return { ok: false, reason: 'not-pre-first-turn', modelStatus };
  }

  const claimed = await mutateTabAtomically(workspaceId, tabId, (current) => {
    const currentActive = current.codexLaunchRuntime?.active;
    const eligible = currentActive?.generation === active.generation
      && currentActive.phase === 'active'
      && currentActive.bootstrap === 'unused'
      && !current.codexLaunchRuntime?.pending
      && sameProcess(currentActive.launcher, active.launcher)
      && sameProcess(currentActive.agent, active.agent)
      && sameLaunchConfig(currentActive.launchedConfig, launchConfig(current));
    if (!eligible) return { changed: false, value: false };
    currentActive.bootstrap = 'consumed';
    return { changed: true, value: true };
  });
  return claimed.found && claimed.value
    ? { ok: true, generation: active.generation }
    : { ok: false, reason: 'claim-conflict', modelStatus };
};

export const claimCodexBootstrap = (
  workspaceId: string,
  tabId: string,
): Promise<TCodexBootstrapClaimResult> =>
  withCodexTargetLock(workspaceId, tabId, () => claimCodexBootstrapLocked(workspaceId, tabId));

export interface IValidatedCodexHookGeneration {
  workspaceId: string;
  tabId: string;
  generation: string;
}

/**
 * The gate of a live Codex hook: the generation is the tab's current one (`isCurrentCodexRuntime`) and the process tree
 * running now proves it. The proof settles as `settleCodexActiveProof` says: a wrong process holds the generation, an
 * unread proof changes nothing, and a good one clears a hold for an unread proof.
 *
 * `deadline` (a `performance.now()` time) bounds the wait for the lock and the proof. Past it the answer is unread and the
 * request is abandoned: if it still waits for the lock, it runs no proof; a proof that ends later still settles (a wrong
 * process still holds), but `work` does not run. Once `work` started, its answer is the gate's, however long it takes.
 */
export const withValidatedCodexHookGeneration = async <T>(
  sessionName: string,
  generation: string | null | undefined,
  work: (identity: IValidatedCodexHookGeneration) => Promise<T> | T,
  deadline?: number,
): Promise<{ ok: true; value: T } | { ok: false; reason: string; cause?: string }> => {
  if (!generation) return { ok: false, reason: 'generation-required' };
  const parsed = (await import('@/lib/layout-store')).parseSessionName(sessionName);
  if (!parsed) return { ok: false, reason: 'invalid-session-name' };
  let abandoned = false;
  let started = false;
  const gated = withCodexTargetLock(parsed.wsId, parsed.tabId, async () => {
    if (abandoned) return UNREAD_PROOF;
    const found = await findTab(parsed.wsId, parsed.tabId);
    // The read of the tab can be slow: a request that gave up meanwhile runs no proof (#208 r1 (3)).
    if (abandoned) return UNREAD_PROOF;
    const active = found?.tab.codexLaunchRuntime?.active;
    if (!found || !isCurrentCodexRuntime(active) || active.generation !== generation
      || found.tab.codexLaunchRuntime?.pending || active.sessionName !== sessionName) {
      return { ok: false as const, reason: 'generation-not-active' };
    }
    const proof = await verifyCodexActiveRuntime(found.tab, deadline);
    const settled = await settleCodexActiveProof(parsed.wsId, parsed.tabId, active, proof);
    if (!settled.ok) return settled;
    // The check and the start of `work` share one turn of the event loop, so the deadline cannot pass between them.
    if (abandoned) return UNREAD_PROOF;
    started = true;
    const value = await work({ workspaceId: parsed.wsId, tabId: parsed.tabId, generation });
    return { ok: true as const, value };
  });
  if (deadline === undefined) return gated;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof UNREAD_PROOF>((resolve) => {
    timer = setTimeout(() => {
      if (started) return;
      abandoned = true;
      resolve(UNREAD_PROOF);
    }, Math.max(0, deadline - performance.now()));
  });
  try {
    return await Promise.race([gated, late]);
  } finally {
    clearTimeout(timer);
  }
};

/** What a replayed hook's work may return: anything but a promise, so check and work share one event-loop turn. */
export type TSyncReplayValue = string | number | boolean | bigint | symbol | null | undefined
  | { readonly [key: string]: unknown; then?: never };

/** The Codex launch the status manager tracks in memory for a tab, when it tracks one. */
export type TTrackedCodexLaunch = (tabId: string) => { generation: string; phase: 'pending' | 'active' } | null;

/**
 * The gate of a REPLAYED Codex hook (ADR-0020): attribution only. The event
 * applies when its generation is the tab's recorded active one, and is skipped
 * otherwise; it never holds the generation.
 *
 * It runs no process proof and takes no target lock, because both are live
 * conditions. The proof checks the process tree running now, which says
 * nothing about an event spooled during a restart. It spawns one `pgrep` per
 * node for the pane's tree and again for the agent's: on 28 Sep (2 590
 * processes, load 75) one walk of a Codex pane's 30 descendants took 4.8 s. The
 * lock queues the replay behind every live hook of the same busy tab, each
 * running that proof: the drain spent 10 s to 130 s per Codex event, and the
 * poll waited for the drain.
 *
 * Without the lock, the layout read can return the tab as it was just before
 * a relaunch wrote its `pending` launch. So the launch the status manager
 * tracks in memory (`tracked`) decides too: a `pending` launch or another
 * generation skips the event. After the layout read, the checks and `work` run
 * in one turn of the event loop, so `work` must be synchronous: its type
 * refuses a promise.
 */
export const withReplayedCodexHookGeneration = async <T extends TSyncReplayValue>(
  sessionName: string,
  generation: string | null | undefined,
  work: (identity: IValidatedCodexHookGeneration) => T,
  tracked: TTrackedCodexLaunch,
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> => {
  if (!generation) return { ok: false, reason: 'generation-required' };
  const parsed = (await import('@/lib/layout-store')).parseSessionName(sessionName);
  if (!parsed) return { ok: false, reason: 'invalid-session-name' };
  const found = await findTab(parsed.wsId, parsed.tabId);
  const active = found?.tab.codexLaunchRuntime?.active;
  // A generation held only for an unread proof is still current; the replay never clears that hold (it runs no proof).
  if (!found || !isCurrentCodexRuntime(active) || active.generation !== generation
    || found.tab.codexLaunchRuntime?.pending || active.sessionName !== sessionName) {
    return { ok: false, reason: 'generation-not-active' };
  }
  const launch = tracked(parsed.tabId);
  if (launch && (launch.phase !== 'active' || launch.generation !== generation)) {
    return { ok: false, reason: 'launch-changed' };
  }
  return { ok: true, value: work({ workspaceId: parsed.wsId, tabId: parsed.tabId, generation }) };
};

export const validateCodexHookGeneration = async (
  sessionName: string,
  generation: string | null | undefined,
): Promise<{ ok: true } & IValidatedCodexHookGeneration | { ok: false; reason: string }> => {
  const result = await withValidatedCodexHookGeneration(sessionName, generation, (identity) => identity);
  return result.ok ? { ok: true, ...result.value } : result;
};

/**
 * Compatibility gate for a Codex process that predates launch generations.
 * It never creates runtime state or a bootstrap allowance, and stops applying
 * as soon as any managed lifecycle state exists for the tab.
 */
export const withValidatedLegacyCodexHook = async <T>(
  sessionName: string,
  hook: { sessionId?: string | null; jsonlPath?: string | null },
  work: (identity: Omit<IValidatedCodexHookGeneration, 'generation'>) => Promise<T> | T,
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> => {
  const parsed = (await import('@/lib/layout-store')).parseSessionName(sessionName);
  if (!parsed) return { ok: false, reason: 'invalid-session-name' };
  return withCodexTargetLock(parsed.wsId, parsed.tabId, async () => {
    const found = await findTab(parsed.wsId, parsed.tabId);
    if (!found || found.tab.panelType !== 'codex-cli') {
      return { ok: false, reason: 'tab-not-found' };
    }
    if (found.tab.codexLaunchRuntime?.active || found.tab.codexLaunchRuntime?.pending) {
      return { ok: false, reason: 'managed-generation-present' };
    }
    const boundSessionId = codexProvider.readSessionId(found.tab);
    const boundJsonlPath = codexProvider.readJsonlPath(found.tab);
    if (!boundSessionId || !boundJsonlPath || !hook.sessionId || hook.sessionId !== boundSessionId) {
      return { ok: false, reason: 'legacy-session-binding-mismatch' };
    }
    if (hook.jsonlPath && hook.jsonlPath !== boundJsonlPath) {
      return { ok: false, reason: 'legacy-session-binding-mismatch' };
    }
    const { getCodexModelStatus } = await import('./model-observation');
    const modelStatus = await getCodexModelStatus(found.tab);
    if (modelStatus.status !== 'match') {
      return { ok: false, reason: 'legacy-model-unverified' };
    }
    const value = await work({ workspaceId: parsed.wsId, tabId: parsed.tabId });
    return { ok: true, value };
  });
};

export const clearCodexLaunchLifecycleState = (): void => {
  state.targetLocks.clear();
};
