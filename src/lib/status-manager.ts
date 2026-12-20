import { reportMissionReceiverEvent } from '@/lib/mission-receiver-events';
import { acknowledgeOrchestrationActivity } from '@/lib/orchestration-activity';
import { WebSocket } from 'ws';
import { getWorkspaces, getWorkspaceByIdCached, getWorkspacesCached } from '@/lib/workspace-store';
import { readLayoutFile, resolveLayoutFile, collectAllTabs, updateTabCliStatus, updateTabAgentSummary, updateTabAgentState, parseSessionName, clearReportsTo, updateTabWatchdogTurnEnd, updateTabOrphanHold, findTabBySessionName } from '@/lib/layout-store';
import { HOOK_REPLAY_WINDOW_MS, HOOK_SPOOL_DIR, type IHookSpoolDrainResult } from '@/lib/hook-spool';
import { HookFloorStore } from '@/lib/hook-floors';
import { onTabClosed, onTabClosing, onTabRestart, RESTART_WINDOW_MS, type ITabRestartEvent } from '@/lib/tab-lifecycle';
import { captureRemotePanes, capturePaneContent, getAllPanesInfo, getListeningPorts, paneUnread as paneUnreadIn, SAFE_SHELLS, getPaneTitle, getSessionCwd, getSessionPanePid, observeRemoteProviderProcess } from '@/lib/tmux';
import { RemotePaneCaptures } from '@/lib/remote-pane-captures';
import { sessionHostOf } from '@/lib/session-host';
import { RemoteProofScheduler, type IRemoteProofRequest, type TRemoteProofWant } from '@/lib/remote-proof-scheduler';
import { getProvider, getProviderByPanelType } from '@/lib/providers/registry';
import { detectAnyActiveSession } from '@/lib/providers/session-scan';
import type { IAgentProvider, IAgentRuntimeSnapshot, ITurnError, TSessionStartSource } from '@/lib/providers/types';
import type { IAgentHookMetaPatch, TAgentWorkStateEvent } from '@/lib/providers/types';
import { deriveAgentCliState } from '@/lib/agent-state-transition';
import { cwdToProjectPath } from '@/lib/session-list';
import { formatTabTitle } from '@/lib/tab-title';
import { createRateLimitsWatcher } from '@/lib/rate-limits-watcher';
import { agentSide } from '@/lib/agent-side';
import type { IAgentWatch } from '@/lib/agent-side/types';
import { createClaudeUsagePoller } from '@/lib/claude-usage-poller';
import { createLogger } from '@/lib/logger';
import { capturePaneAtWidth } from '@/lib/capture-at-width';
import { paneShowsEmptyComposer, paneShowsIdleClaudePrompt, paneStartupPrompt, readComposerScreen } from '@/lib/composer-readiness';
import { isCodexTuiReadyContent } from '@/lib/codex-tui-ready-detector';
import { CODEX_PROVIDER_ID } from '@/lib/providers/codex';
import { isCodexJsonlPath, transcriptPresence } from '@/lib/path-validation';
import { GROK_PROVIDER_ID } from '@/lib/providers/grok';
import { resolveGrokJsonlPath } from '@/lib/providers/grok/session-detection';
import { findGrokSessionByIdOrFail } from '@/lib/providers/grok/session-store';
import { AGY_PROVIDER_ID } from '@/lib/providers/agy';
import { resolveAgyJsonlPath } from '@/lib/providers/agy/session-detection';
import { isAgentPanelType, toSessionHistoryProvider } from '@/lib/agent-panel-types';
import { runtimeHandleFor, runtimeProviderId } from '@/lib/agent-runtime-handle';
import { findCodexSessionById, findCodexSessionByIdOrFail } from '@/lib/providers/codex/session-detection';
import { cacheCodexRateLimitsFromJsonl } from '@/lib/codex-rate-limits-cache';
import { parsePermissionOptions } from '@/lib/permission-prompt';
import type { IPaneInfo } from '@/lib/tmux';
import type { ITab, IWorkspace, TPanelType } from '@/types/terminal';
import type { TCliState, TStartupPrompt } from '@/types/timeline';
import type { IStartupPromptReading, ITurnErrorEpisode, ICurrentAction, TTerminalStatus, ITabStatusEntry, IClientTabStatusEntry, ISubmitEvidence, IStatusUpdateMessage, IRateLimitsCache, TEventName, ILastEvent, IOrchestrationNudge, TOrchestrationNudgeKind, IWorkspaceStandup, TAlertKind, TAlertProviderId } from '@/types/status';
import { addStandup, readAllLatestStandups, readLatestStandupEvidence } from '@/lib/standup-store';
import { readEventScopes } from '@/lib/event-scope-store';
import { buildNudgeMessage, buildHeartbeatMessage, nudgeKindForTransition, remoteInactiveDetail, MAX_NUDGE_HISTORY, KICKOFF_FALLBACK_DELAY_MS, ORCH_IDLE_HEARTBEAT_MS, ORCH_MAX_HEARTBEATS } from '@/lib/orchestration';
import { getSignalEngine } from '@/lib/signal-engine';
import {
  IDLE_NUDGE_CONFIG_KEY,
  IDLE_NUDGE_DEFAULT_MS,
  WAIT_BACKSTOP_CONFIG_KEY,
  WAIT_BACKSTOP_DEFAULT_MS,
  classifyTurnEnd,
  extractTurnMarker,
  lastTurnLine,
  holdsOffStall,
  idleNudgeDue,
  isBackgroundWaitStalled,
  longWaitDue,
  parseIdleNudgeMinutes,
  parseWaitBackstopHours,
  readTurnEnd,
  reportOnAdmits,
} from '@/lib/turn-end';
import { NudgeDeduper } from '@/lib/nudge-dedupe';
import { readWatches } from '@/lib/watch-store';
import { readFleetConfig, valueOf } from '@/lib/fleet-config-store';
import { ADVISOR_ROLE_KEY } from '@/lib/mission-owner-gate';
import { enqueueNotice, onInboxHeld, withdrawNotice } from '@/lib/inbox-store';
import type { IInboxItem } from '@/types/inbox';
import { getLivenessManager } from '@/lib/liveness-manager';
import { findOrphanSuspects, listOrphanEntries, orphanWorkspace, type IOrphanHostEntries } from '@/lib/tab-orphans-service';
import { suspectForTab, viewOrphan, type IOrphanSuspect, type ISuspectPeer } from '@/lib/tab-orphans';
import { jobHoldsWork } from '@/lib/background-job-state';
import { readLivenessEvidence } from '@/lib/liveness-store';
import { getLeaseSweeper, setLeaseAgentStateSource, type ITabAgentState } from '@/lib/lease-sweeper';
import { readLeaseEvidence } from '@/lib/lease-store';
import type { IBackgroundJob, TBackgroundJobNotify, TLivenessEvent } from '@/types/liveness';
import { AgentModelWatch } from '@/lib/agent-model-watch';
import { AutomatedPromptDispatcher } from '@/lib/automated-prompt-dispatcher';
import { getLedgerStore } from '@/lib/ledger-store';
import type { TabEventsTable } from '@/lib/tab-events-store';
import type { TabTurnsTable } from '@/lib/tab-turns-store';
import { TurnTracker, isActingTool } from '@/lib/turn-tracker';
import { TabEventRouter, type ITabEventRoute, type ITabEventRouteResult } from '@/lib/tab-event-router';
import { WINDOWED_INBOX_KINDS, configureCoordinatorWindow, getCoordinatorWindow } from '@/lib/coordinator-window';
import { StopGate, type IStopPayload } from '@/lib/stop-gate';
import { STOP_PAYLOAD_CONFIG_KEY, TURN_END_SOURCE_CONFIG_KEY, resolveTurnEnd, synthesizeLine, tailMarker, type TStopDecision } from '@/lib/turn-end-row';
import { clearAddress } from '@/lib/messaging-directory';
import type { TurnEndsTable } from '@/lib/turn-ends-store';
import type { ITurnEndTab } from '@/lib/turn-end-service';
import { classifyWake, lastTurnMarker, type IWakeDetail } from '@/lib/wake-class';
import {
  HELD_INPUT_SCAN_MS,
  HELD_INPUT_SCAN_STATES,
  HeldInputWatch,
  defaultHeldInputPush,
  scanReadingOf,
  stateReadingOf,
  type IHeldSeat,
  type IHeldTarget,
  type THeldReading,
} from '@/lib/held-input-watch';
import {
  SUBAGENT_STALL_CONFIG_KEY,
  SUBAGENT_STALL_DEFAULT_MS,
  SUBAGENT_STALL_SCAN_MS,
  SubagentStallWatch,
  parseSubagentStallMinutes,
} from '@/lib/subagent-stall-watch';
import {
  inspectStalledSubagents,
  readBackgroundLedger,
  type IStalledSubagent,
} from '@/lib/providers/claude/background-ledger';
import { CONTEXT_TICK_MS, ContextLifecycle, ROTATE_AT_CONFIG_KEY, fleetRotateAtFrom, restartRefusalOutcome, type IContextLifecycleDeps, type TRestartOutcome } from '@/lib/context-lifecycle';
import { DEFAULT_ROTATE_AT_TOKENS } from '@/lib/constraint';
import { SERVER_PRODUCER } from '@/lib/ledger-store';
import type { ISeatTab } from '@/types/context-lifecycle';
import { createSeatHostIo, resolveSeatPlace, seatHandoffRoots } from '@/lib/seat-host-io';

import type { IPendingDigest, ITabEvent } from '@/types/tab-events';
import type { IAgentSignal, IToolActivity } from '@/types/signals';
import type { ISessionHistoryEntry } from '@/types/session-history';
import { addSessionHistoryEntry, updateSessionHistoryDismissedAt } from '@/lib/session-history';
import { alertFor, isOrchestratorTab, isStallEpisodeEnd, shouldAlert, standupAlertTabId } from '@/lib/alert-policy';
import { createStatusSocketChannel, createWebPushChannel, getNotificationDispatcher } from '@/lib/notification-dispatcher';
import { registerFcmChannel } from '@/lib/fcm-channel';
import { getConfig } from '@/lib/config-store';
import { nanoid } from 'nanoid';
import { reconcileCodexLaunchTimeout } from '@/lib/providers/codex/launch-lifecycle';
import { getOrchestratorPresenceMonitor } from '@/lib/orchestrator-presence';
import type { IOrchestratorPresenceFacts } from '@/types/coordination';
import { syncRemoteTranscript } from '@/lib/remote-transcript';
import { appendCoordinationAudit } from '@/lib/coordination-audit';
import { OUTAGE_WINDOW_MS, ProviderOutageTracker, failureKeyId, type IFailureKey } from '@/lib/provider-outage';
import { TurnErrorHoldStore, type ITurnErrorHold } from '@/lib/turn-error-holds';
import { needsDecisionPushDetail } from '@/lib/needs-decision';
import {
  needsDecisionDeps,
  needsDecisionLineKey,
  needsDecisionAskerNotice,
  needsDecisionDeliveryText,
  needsDecisionItemNotice,
  openNeedsDecisionItem,
  stableNeedsDecisionItemId,
  type TNeedsDecisionAskerNotice,
  type TNeedsDecisionOutcome,
} from '@/lib/needs-decision-opener';

const toAlertProvider = (providerId: string | undefined): TAlertProviderId =>
  providerId === 'codex' || providerId === 'grok' || providerId === 'agy' ? providerId : 'claude';

/** Thrown inside a poll that a newer one superseded: it stops there and writes nothing more (review r3 C3). */
class PollSuperseded extends Error {
  constructor() {
    super('poll superseded');
    this.name = 'PollSuperseded';
  }
}

/** A remote tab's pane read: whether the scan read its host, and the process proof of its agent. */
interface IRemotePaneRead {
  answered: boolean;
  /** True, false, or null when no proof answered (vel-D61: the poll never waits for one). */
  proof: (want: TRemoteProofWant) => boolean | null | Promise<boolean | null>;
}

const remoteProofName = (providerId: string): TRemoteProofWant | null =>
  providerId === 'claude' || providerId === 'codex' || providerId === 'grok' || providerId === 'agy' ? providerId : null;

/**
 * The proof cache key: a new session, pane, foreground command or agent launch proves again. The launch stamp
 * covers an in-place restart, where the pane's shell and its pid stay (review r2).
 */
const remoteProofKey = (sessionName: string, paneInfo: IPaneInfo, launchedAt: number | undefined): string =>
  `${sessionName}\t${paneInfo.paneRef ?? ''}\t${paneInfo.command}\t${launchedAt ?? ''}`;

/**
 * Whether the pane's agent runs. A remote pane has no pid here (ADR-0022): its
 * foreground command, which tmux reports over ssh, is the cheap evidence. A
 * foreground that is not the provider (a node launch, a version-named binary, a
 * shell over a live agent) is proven on the host by the pane's process walk
 * before it can read as gone (vel-D61): only an answered absence is false.
 * `null` is "cannot tell": a host that the scan or the proof did not read (a
 * failure, a timeout, the backoff), or a local pane's processes unread. No transition may act on it (review r3 B1).
 */
const agentRunningIn = async (
  paneInfo: IPaneInfo | undefined,
  provider: IAgentProvider | null,
  remote: IRemotePaneRead | null = null,
  /** A local pane the scan could not read (the list is unknown): cannot tell, never "not running" (S5d r1 gate). */
  localUnread = false,
): Promise<boolean | null> => {
  if (!provider) return false;
  if (remote) {
    if (!paneInfo?.host) return remote.answered ? false : null;
    if (provider.matchesProcess(paneInfo.command)) return true;
    const want = remoteProofName(provider.id);
    if (!want) return false;
    return remote.proof(want);
  }
  if (!paneInfo && localUnread) return null;
  if (!paneInfo || !paneInfo.pid) return false;
  // Processes that could not be listed or read: cannot tell (S5b2-2d 4c).
  const state = await provider.agentRunState(paneInfo.pid);
  return state === 'unknown' ? null : state === 'running';
};

const log = createLogger('status');

/** A `tab_events` row with a source tab is a watchdog nudge (ADR-0035 §4). */
const nudgeFromEvent = (row: ITabEvent): IOrchestrationNudge => ({
  id: `te-${row.seq}`,
  workspaceId: row.workspaceId,
  tabId: row.sourceTabId ?? row.tabId,
  tabName: row.sourceTabName ?? '',
  kind: row.kind as TOrchestrationNudgeKind,
  message: row.text,
  at: row.at,
  delivered: row.deliveredAt !== null,
  wakeClass: row.class,
});
const hookLog = createLogger('hooks');

/** What a tab's transcript says now. `unreadable` (S5b2-2d): the agent side could not read it, so it says nothing. */
interface ITabMetadata {
  lastAssistantSnippet: string | null;
  currentAction: ICurrentAction | null;
  jsonlPath: string | null;
  unreadable?: true;
}

const entryAgentFields = (
  provider: IAgentProvider | null,
  tab: ITab,
  jsonlPath: string | null | undefined,
): { agentProviderId?: string; agentSessionId: string | null; agentSummary: string | null } => ({
  agentProviderId: provider?.id,
  agentSummary: provider?.readSummary(tab) ?? null,
  agentSessionId: provider?.sessionIdFromJsonlPath(jsonlPath ?? null)
    ?? provider?.readSessionId(tab)
    ?? null,
});

// Notification hook의 notification_type 중 권한 요청류만 needs-input으로 전환.
// idle_prompt(응답 후 60s idle 알람), computer_use_*, elicitation_*, auth_success 등은 상태 변경 없이 무시한다.
const INPUT_REQUESTING_NOTIFICATION_TYPES = new Set(['permission_prompt', 'worker_permission_prompt']);

const COMPACT_STALE_MS = 60_000;

// A tab's scope is set at creation and effectively never changes, so a long TTL
// keeps the layout read off the per-tool-call path.
const TAB_SCOPE_TTL_MS = 5 * 60_000;

const POLL_INTERVAL_SMALL = 30_000;
/** A poll running longer than this many poll intervals is taken as hung (vel-D61 review r2). */
export const POLL_MAX_AGE_INTERVALS = 10;
/** An unread absent proof expires after this many poll intervals (vel-PMX-FU). */
export const REMOTE_ABSENT_TTL_INTERVALS = 10;
const POLL_INTERVAL_MEDIUM = 45_000;
const POLL_INTERVAL_LARGE = 60_000;
const TAB_COUNT_MEDIUM = 11;
const TAB_COUNT_LARGE = 21;
const BUSY_STUCK_MS = 10 * 60 * 1000;

/**
 * The provider's open background tasks for the turn-end classifier: null when it counts them and could not read them
 * now (unknown, never 0). A provider that cannot observe them, and a stop with no snapshot, keep 0 as before.
 */
const backgroundCountOf = (snapshot: IAgentRuntimeSnapshot | null): number | null =>
  snapshot?.openBackgroundTasks === null ? null : snapshot?.openBackgroundTasks ?? 0;
/** A WAITING stop on a count that could not be read is read again at most this often, by the poll (#215 r1). */
const UNKNOWN_COUNT_REREAD_MS = 60 * 1000;
/**
 * After this long the stop falls back to ready-for-review, as an unreadable transcript does (story 37): a count that is
 * unknown and really 0 has nothing else to wake the tab, and an orchestrator tab that stays busy gets no heartbeat.
 */
const UNKNOWN_COUNT_FALLBACK_MS = 15 * 60 * 1000;
const UNKNOWN_COUNT_STUCK_DETAIL = 'It ended its turn with no end line, and its count of open background tasks could not be read.';

const IDLE_NUDGE_IGNORE_CONFIG_KEY = 'watchdog.idle-no-end-line.ignore';

/** Tabs registered as peer advisor or listed in `watchdog.idle-no-end-line.ignore` skip `idle-no-end-line` nudges. */
const isIdleNudgeExempt = (
  workspaceId: string,
  tabId: string,
  fleet: Awaited<ReturnType<typeof readFleetConfig>> | null,
): boolean => {
  if (!fleet) return false;
  const seat = `${workspaceId}/${tabId}`;
  if (valueOf(fleet, ADVISOR_ROLE_KEY)?.value?.trim() === seat) return true;
  const raw = valueOf(fleet, IDLE_NUDGE_IGNORE_CONFIG_KEY)?.value?.trim();
  if (!raw) return false;
  return raw.split(/[\s,]+/).some((token) => token === seat || token === tabId);
};

/** The tab is busy on a WAITING stop whose only reason is a background count that could not be read. */
const waitsOnUnknownCount = (entry: ITabStatusEntry): boolean => {
  const record = entry.turnEnd;
  return entry.cliState === 'busy' && record?.kind === 'waiting' && record.openBackgroundTasks === null
    && !record.liveRegisteredJobs && !record.armedWatches
    && entry.lastEvent?.name === 'stop' && entry.lastEvent.seq === record.seq;
};
/** The busy reconcile reads a tab's pane at most this often (PMUX-STUCK-BUSY). */
const IDLE_RECONCILE_GAP_MS = 5 * 60 * 1000;
/** A pane as the reconcile compares two reads of it: escapes and trailing blanks dropped, so only a redraw differs. */
const idleScreenOf = (content: string): string => content
  .replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, '')
  .split('\n').map((line) => line.trimEnd()).join('\n').trimEnd();
const STOP_SETTLE_MS = 500;
/** Backoff resumes a rate-limited episode gets before its target is nudged (PMUX-REMOTE-RESILIENCE fix 1). */
export const RATE_LIMIT_MAX_RESUMES = 3;
/** 1, 2, then 4 minutes; never more than 15. */
export const rateLimitBackoffMs = (attempts: number): number => Math.min(60_000 * 2 ** attempts, 15 * 60_000);
/** What a restored hold tells the target: the resume or notice it was owed is gone with the previous server. */
const restoredHoldDetail = (hold: ITurnErrorHold): string => {
  if (hold.owed === 'notice') {
    return 'it failed again after the resume its provider\'s recovery owed it, and a provider outage held it when the server restarted; no further automatic resume';
  }
  if (hold.reason === 'auth-wait') {
    return 'it waited for its provider to answer on its host again when the server restarted: the resume purplemux promised will not come; re-prompt it once its account is signed in again';
  }
  if (hold.reason === 'backoff') return 'it waited out a rate-limit backoff when the server restarted: no automatic resume will follow; re-prompt it once the limit clears';
  return 'it was held by a provider outage when the server restarted: the resume the outage alert promised will not come; re-prompt it when the provider answers';
};
const TURN_ERROR_ALERT_LEAD: Readonly<Record<'api-error' | 'usage-limit' | 'auth-failure' | 'rate-limit', string>> = {
  'api-error': 'API error after its one automatic resume',
  'usage-limit': 'halted by a usage limit',
  'auth-failure': 'provider/account auth failure',
  'rate-limit': 'rate limited after its backoff resumes',
};
const PROCESS_START_CACHE_MS = 60_000;
const AGENT_LAUNCH_GRACE_MS = 5_000;
/** The orphan list runs once an hour, and first a few minutes after start so a restart does not skip it. */
export const ORPHAN_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const ORPHAN_SWEEP_FIRST_MS = 5 * 60 * 1000;
/** At most this many pids or sessions are named per kind in the hourly line. */
const ORPHAN_LINE_NAMES = 5;
// A Claude or Grok tab whose SessionStart hook never fired stays `inactive` with
// its prompt up, and `tab send` refuses it (L8: W1, 2026-09-26 01:06Z). After this
// long inactive with the agent running, the poll looks at the pane (story 17).
export const READINESS_PROBE_AFTER_MS = 8_000;
// Claude only. grok-cli joins once a real grok pane is pinned as a fixture
// (story 30 F8): its `[›❯>]` marker also matches a bare `>` line.
const PANE_PROBE_PANELS: ReadonlySet<TPanelType> = new Set<TPanelType>(['claude-code', 'agy-cli']);
/**
 * A persisted state as a restart reads it: `busy` is unknown until a hook speaks, and `startup-prompt` (runtime
 * only, D14) is `inactive` until the pane probe reads the dialog again.
 */
const restoredCliState = (persisted: TCliState): TCliState => (persisted === 'busy'
  ? 'unknown'
  : persisted === 'startup-prompt' ? 'inactive' : persisted);

/** What the Claude pane probe saw: an empty composer, a startup dialog, another screen, or no look yet. */
type TPaneProbeReading = 'ready' | TStartupPrompt | 'other' | 'unread';

const AGENT_GUARDED_STATES: Set<TCliState> = new Set(['busy', 'idle', 'needs-input', 'ready-for-review', 'startup-prompt']);
// tmux set-titles emits "<cmd>|<path>" once a shell takes over the pane.
// An agent CLI normally writes its own title (no pipe), so this regex
// distinguishes "agent gone" from "agent rewrote title" without a process call.
const SHELL_TITLE_RE = /^[^|]+\|[^|]+$/;

const PROCESS_RETRY_COUNT = 3;

/**
 * The states a misread inactive gives back (PMUX-REMOTE-SEND r2). A resting tab only: a turn, a question or a dialog
 * goes to the pane probe and the transcript, which read what the agent shows now.
 */
const MISREAD_RESTORABLE: ReadonlySet<TCliState> = new Set<TCliState>(['idle', 'ready-for-review']);
/** After this, a misread inactive is not given back: a hand relaunch whose hooks did not cross would get stale state. */
export const MISREAD_RESTORE_WINDOW_MS = 10 * 60_000;

interface IProbeInactive {
  prevState: TCliState;
  readyForReviewAt: number | null;
  seq: number | undefined;
  launch: number | undefined;
  at: number;
}
/**
 * A tab announced as closing (`tab-closing`) is retired for this long, or until
 * its `tab-closed` or `aborted` event: a close reaps within seconds. A closed
 * tab stays retired this long again, so a poll that read the layout before the
 * close cannot bring its entry back (L38: a poll 38 s after the close did).
 */
const CLOSING_RETIRE_MS = 60_000;
const CLOSED_RETIRE_MS = 5 * 60_000;
const JSONL_WATCH_DEBOUNCE_MS = 100;
// 9.5 s and 12 s: the first polls past READINESS_PROBE_AFTER_MS, counted from
// the first poll that sees the agent running (~0.7 s), so a tab whose
// SessionStart hook never fires is probed without waiting for the interval poll.
export const LAUNCH_READY_POLL_DELAYS_MS = [700, 1_500, 3_000, 5_000, 8_000, 9_500, 12_000] as const;
/** Hook events kept per tab in `getHookHistory`. */
export const HOOK_HISTORY_LIMIT = 32;
/** The second boot drain, for hooks that renamed their file after the first one listed the spool. */
export const HOOK_SPOOL_LATE_DRAIN_MS = 5_000;

/** One hook event a tab received, live or replayed from the spool (ADR-0020). */
export interface IHookHistoryItem {
  event: string;
  at: number;
  replayed: boolean;
  /** Older than the tab's hook floor or the replay window: recorded here, never applied to its state. */
  stale: boolean;
}

const g = globalThis as unknown as {
  __ptStatusManager?: StatusManager;
  __ptNeedsDecisionPushes?: Map<string, number>;
  __ptNeedsDecisionAskerNotices?: Map<string, number>;
};

/**
 * One owner push, and one notice to the asking tab, per NEEDS-DECISION line a day (ADR-0041 §2, story 36); in memory,
 * so a restart may send one more of each.
 */
export const NEEDS_DECISION_PUSH_WINDOW_MS = 24 * 60 * 60_000;
export const NEEDS_DECISION_PUSH_MEMORY = 2_000;
const needsDecisionPushes = (): Map<string, number> => {
  if (!g.__ptNeedsDecisionPushes) g.__ptNeedsDecisionPushes = new Map();
  return g.__ptNeedsDecisionPushes;
};
const needsDecisionAskerNotices = (): Map<string, number> => {
  if (!g.__ptNeedsDecisionAskerNotices) g.__ptNeedsDecisionAskerNotices = new Map();
  return g.__ptNeedsDecisionAskerNotices;
};

/** The earlier send time when the key was sent inside the window; otherwise records `now` and returns null. */
const onceADay = (sent: Map<string, number>, key: string, now: number): number | null => {
  const at = sent.get(key);
  if (at !== undefined && now - at < NEEDS_DECISION_PUSH_WINDOW_MS) return at;
  sent.delete(key);
  sent.set(key, now);
  while (sent.size > NEEDS_DECISION_PUSH_MEMORY) sent.delete(sent.keys().next().value!);
  return null;
};

interface INeedsDecisionResult {
  /** Appended to the end line in the escalation target's nudge. */
  note: string;
  /** The nudge goes out whatever the tab's reportOn. */
  mustReach: boolean;
  /** The nudge's recipient, chosen for a reportsTo tab's question (D28); absent: the escalation target. */
  target?: string;
  /**
   * What the asking tab itself is told, once per line, notice and id a day. `ifUnheard`: only when the nudge carrying
   * the note does not go out (no escalation target, or its reportOn holds the marker back).
   */
  asker: { lineKey: string; notice: TNeedsDecisionAskerNotice; ifUnheard: boolean } | null;
}

/** The latest sign that the orchestrator took a turn: its last prompt-submit or stop, or its recorded turn end. */
export const orchestratorTurnAt = (entry: Pick<ITabStatusEntry, 'lastEvent' | 'turnEnd'>): number | null => {
  const event = entry.lastEvent && (entry.lastEvent.name === 'prompt-submit' || entry.lastEvent.name === 'stop') ? entry.lastEvent.at : null;
  const ended = entry.turnEnd?.at ?? null;
  if (event === null) return ended;
  return ended === null ? event : Math.max(event, ended);
};

/**
 * The coordinator's current stop ended CHECKPOINTED: (ADR-0049 §5): the turn-marker record is the stop that is the
 * tab's last event, so no prompt and no later stop came after it.
 */
export const checkpointedAtStop = (entry: Pick<ITabStatusEntry, 'lastEvent' | 'turnEnd'>): boolean => {
  const record = entry.turnEnd;
  if (record?.kind !== 'turn-marker' || record.seq === undefined) return false;
  if (lastTurnMarker(record.marker) !== 'CHECKPOINTED') return false;
  return entry.lastEvent?.name === 'stop' && entry.lastEvent.seq === record.seq;
};

/**
 * The stall alert's detail. A remote coordinator none of whose heartbeats was typed did not sleep through them: its host
 * may not answer, and the alert says so (ADR-0049, follow-up b).
 */
export const stallAlertDetail = (idleMinutes: number, undeliveredHost: string | null): string => (undeliveredHost
  ? `Idle ~${idleMinutes} min with no worker activity; the ${ORCH_MAX_HEARTBEATS} heartbeats to its host ${undeliveredHost} were not delivered: check that the host answers.`
  : `Idle ~${idleMinutes} min with no worker activity after ${ORCH_MAX_HEARTBEATS} heartbeats.`);

/** Reservation leases hold no work (ADR-0049 §5): a `num:` number outlives its tab for days, a `pool-cancel:` is a mark. */
const PARK_IGNORED_LEASE_KINDS = new Set(['num', 'pool-cancel']);

/** How far back an undelivered urgent event keeps a parked coordinator's heartbeat (ADR-0049 §5). */
const PARK_UNDELIVERED_WINDOW_MS = 24 * 60 * 60 * 1000;

const ORPHAN_KIND_LABEL: Readonly<Record<string, string>> = {
  'unowned-tab': 'marked for a tab in no layout',
  'duplicate-agent': 'agent outside its tab\'s pane',
  'unowned-session': 'session no layout owns',
  'unmarked-agent': 'agent with no tab marker',
};

/** The hourly line for one workspace: its own entries and those of no workspace, per host and kind; null for none. */
export const orphanSweepDetail = (hosts: readonly IOrphanHostEntries[], workspaceId: string): string | null => {
  const parts: string[] = [];
  for (const h of hosts) {
    const byKind = new Map<string, string[]>();
    for (const entry of h.entries) {
      const owner = orphanWorkspace(entry);
      if (owner !== null && owner !== workspaceId) continue;
      const view = viewOrphan(entry);
      const name = entry.kind === 'unowned-session' ? view.session! : `pid ${view.pid}${view.tabId ? ` (tab ${view.tabId})` : ''}`;
      byKind.set(view.kind, [...(byKind.get(view.kind) ?? []), name]);
    }
    if (byKind.size === 0) continue;
    const kinds = [...byKind].map(([kind, names]) => {
      const shown = names.slice(0, ORPHAN_LINE_NAMES).join(', ');
      return `${names.length} ${ORPHAN_KIND_LABEL[kind] ?? kind} (${shown}${names.length > ORPHAN_LINE_NAMES ? ', …' : ''})`;
    });
    const unread = h.tree && !h.tree.complete ? ` [pane tree unreadable (${h.tree.reason}): nothing there can be reaped]` : '';
    parts.push(`${h.host}: ${kinds.join('; ')}${unread}`);
  }
  if (parts.length === 0) return null;
  return `${parts.join(' | ')}. List: purplemux tab orphans [--host H]. Reap the first two kinds only: purplemux tab orphans --reap`;
};

/**
 * The tab ended its turn to wait on its own work (an armed watch, a live job, open background work): its newest state
 * event is a stop, and the WAITING record belongs to that stop. Such a tab is busy, takes inbox messages, and is never
 * reconciled.
 */
const waitingOnStop = (entry: Pick<ITabStatusEntry, 'turnEnd' | 'lastEvent'>): boolean =>
  entry.turnEnd?.kind === 'waiting' && entry.lastEvent?.name === 'stop' && entry.turnEnd.seq === entry.lastEvent.seq;

export class StatusManager {
  private tabs = new Map<string, ITabStatusEntry>();
  private orchestrationPendingLaunches = new Set<string>();
  private pollingTimer: ReturnType<typeof setInterval> | null = null;
  /** The running poll; null when none runs. */
  private pollRun: { generation: number; startedAt: number } | null = null;
  private pollGeneration = 0;
  /** The one poll queued behind the running one, shared by every caller that asked meanwhile. */
  private pollFollowUp: { promise: Promise<void>; resolve: () => void; reject: (err: unknown) => void } | null = null;
  /** Remote agent process proofs, off the poll's path (vel-D61). */
  private readonly remoteProofs = new RemoteProofScheduler({
    observe: (sessionName, want) => observeRemoteProviderProcess(sessionName, want),
    now: () => Date.now(),
    onUnknown: (req, reason) => log.info({ tabId: req.tabId, host: req.host, reason }, 'remote process proof unknown; host proofs back off'),
    // An unread absent waits for its read, but not for ever (vel-PMX-FU): ten poll intervals.
    absentTtlMs: () => REMOTE_ABSENT_TTL_INTERVALS * this.pollIntervalMs(),
  });
  /** The readiness probe's remote pane captures, one background ssh per host (vel-PMX-FU). */
  private readonly remoteCaptures = new RemotePaneCaptures({
    capture: (host, sessions) => captureRemotePanes(host, sessions),
    now: () => Date.now(),
    maxAgeMs: () => 2 * this.pollIntervalMs(),
    onFailure: (host, reason) => log.info({ host, reason }, 'remote readiness capture failed; host captures back off'),
  });
  private currentInterval = 0;
  private clients = new Set<WebSocket>();
  private initialized = false;
  private rateLimitsWatcher: ReturnType<typeof createRateLimitsWatcher> | null = null;
  private claudeUsagePoller: ReturnType<typeof createClaudeUsagePoller> | null = null;
  private lastRateLimits: IRateLimitsCache | null = null;
  private jsonlWatchers = new Map<string, { watcher: IAgentWatch; jsonlPath: string; debounceTimer: ReturnType<typeof setTimeout> | null }>();
  private compactStaleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private standups = new Map<string, IWorkspaceStandup>();

  // Scope/cwd are read from the layout file, which is far too slow to touch per
  // tool call. Cached with a short TTL and refreshed off the hot path.
  private tabScopeCache = new Map<string, { scope?: string[]; cwd?: string; at: number }>();
  private readonly stopGate: StopGate;
  /** Fleet kill switches (F10 steps 1-2), read by every status poll: `turn-end.source`, `hook.stop-payload`. */
  private turnEndSourceRow = true;
  private stopPayloadIsTail = true;
  /** `delivered`: a beat of this episode was typed (ADR-0049, follow-up b); absent counts as none. */
  private orchKeeper = new Map<string, { idleSince: number | null; beats: number; lastBeatAt: number; stallAlerted: boolean; delivered?: boolean }>();
  /** Identical nudges within 60 s are dropped and counted (L49). */
  private nudgeDedupe = new NudgeDeduper();
  /** Turn-marker nudges a tab's `reportOn` withheld since the server started (ADR-0025). */
  private reportOnFiltered = 0;
  /** When each tab's last registered job reported its exit: a sign of life for the stall check. */
  private jobEventAt = new Map<string, number>();
  /**
   * Tabs being closed or restarted, or just closed, with the time their retirement ends (L38) and what
   * set it: a restart's end restores only a retirement its own `restarting` set (ADR-0028 §5).
   */
  private retiredTabs = new Map<string, { until: number; by: 'close' | 'restart' }>();
  /** Per tab, the restarts whose end event has not come yet (ADR-0028 §5). */
  private openRestarts = new Map<string, Set<string>>();
  /** Per restart, the registered jobs its `restarting` took, given back on `failed`. */
  private restartJobs = new Map<string, Promise<IBackgroundJob[]>>();
  private modelWatch = new AgentModelWatch();
  private automatedPrompts: AutomatedPromptDispatcher;
  /** Every event bound for a tab goes through its wake class and into `tab_events` (ADR-0035). */
  private tabEvents: TabEventRouter;
  /** Seats rotate from their handoff file (ADR-0036). */
  private readonly contextLifecycle: ContextLifecycle;
  /** Each agent tab's turns and acting tool calls, the effect counts' second input (story 15, ADR-0035 §7). */
  private readonly turns: TurnTracker;
  private turnWriteFailing = false;
  private contextTimer: ReturnType<typeof setInterval> | null = null;
  private fleetRotateAt = DEFAULT_ROTATE_AT_TOKENS;
  private cacheCodexRateLimits: typeof cacheCodexRateLimitsFromJsonl;
  private updateAgentState: typeof updateTabAgentState;
  /** Tab → when its once-per-busy-stretch `stuck` nudge went out (the fleet panel reads the time, ADR-0023). */
  private stuckNudgedTabs = new Map<string, number>();
  /**
   * Tab → when the busy reconcile last READ its pane (PMUX-STUCK-BUSY): at most one read per IDLE_RECONCILE_GAP_MS.
   * Cleared when the tab leaves busy or closes. A remote capture asked for and not yet taken sets nothing.
   */
  private readonly idleReconcileReadAt = new Map<string, number>();
  /** Prompt stalls: each held tab's episode, its lead line and its Scrum Master line (held-input-watch.ts). */
  private readonly heldInput: HeldInputWatch;
  /** Prompt stalls (B1): when the scan last read each tab's pane; at most once per HELD_INPUT_SCAN_MS. */
  private readonly heldInputScanAt = new Map<string, number>();
  private heldInputPassRunning = false;
  /** The agent tabs of the first pass after the boot: only their holds are told as held across the restart. */
  private heldInputBootTabs: Set<string> | null = null;
  /** Subagent stalls: one-shot per-episode tracker routed as digest (subagent-stall-watch.ts). */
  private readonly subagentStall = new SubagentStallWatch();
  /** When each live Claude tab was last scanned for stalled subagents; at most once per SUBAGENT_STALL_SCAN_MS. */
  private readonly subagentStallScanAt = new Map<string, number>();
  private subagentStallPassRunning = false;
  /**
   * Tab → the first idle screen the busy reconcile read, awaiting a second identical read one poll later
   * (PMUX-STUCK-BUSY r2): a working TUI redraws between reads, an idle prompt does not.
   */
  private readonly idleReconcileScreen = new Map<string, { screen: string; seq: number | undefined }>();
  /**
   * Tab → the time of the latest sign that its agent worked which sets no `lastEvent` (PMUX-STUCK-BUSY r2): an applied
   * compaction event or a tool call. A stop older than it is never rescued: the agent worked after that stop, so a
   * newer turn may run whose prompt-submit was lost too.
   */
  private readonly workSignAt = new Map<string, number>();
  /** Tab → when it last became `inactive` (runtime only; the fleet panel times the dead agent from it). */
  private inactiveSince = new Map<string, number>();
  private transcriptFallbackLogged = new Set<string>();
  /**
   * The session that the last hook named for the agent that runs in the tab (later_connect_hook_session). A connect and
   * a new watch start from it, since the process arguments name only the session that the agent started with. In memory
   * only: the stored `agentSessionId` is never cleared at an exit, so after a server restart a connect reads the detect.
   * Cleared only on a settled answer that the agent is gone (a poll that read the pane's processes and found none, or an
   * unknown tab resolved to none), at a launch, and at a close.
   */
  private hookSessions = new Map<string, { providerId: string; sessionId: string; jsonlPath: string | null; seq: number }>();
  /** Counts the sessions recorded: a read of the processes clears only a record whose session was named before it began. */
  private hookSessionSeq = 0;
  /** `<tabId>\0<handle>` of each refused background-ledger read already logged (#215 r1 (3)). */
  private unknownCountLogged = new Set<string>();
  /** When the poll last read the ledger again for a tab WAITING on an unknown count. */
  private unknownCountReadAt = new Map<string, number>();
  /** When the poll first saw each tab `inactive` (the pane-probe clock). */
  private inactiveSeenAt = new Map<string, number>();
  /**
   * Session ids the poll persisted because no hook bound one (L8). The poll may
   * move its own binding (a hookless `/clear`), never one a hook or a launch set.
   */
  private pollBoundSessions = new Map<string, string>();
  /** Bumped by every hook or launch binding: a poll write that lands after one never claims ownership. */
  private sessionBindingEpoch = new Map<string, number>();
  private orphanResumesEscalated = new Set<string>();
  /** Remote tabs moved from inactive to unknown because their host did not answer (fix 3), with when they went inactive. */
  private readonly unreadInactive = new Map<string, number | null>();
  /** Local tabs `resolveUnknown` left unknown on an unread pane list (S5d): the poll resolves them once it reads. */
  private readonly unreadLocalDeferred = new Set<string>();
  /**
   * Remote tabs the process probe moved to inactive from a resting state, with what they showed then
   * (PMUX-REMOTE-SEND). A later answered read that proves the agent still runs gives that state back.
   */
  private readonly probeInactive = new Map<string, IProbeInactive>();
  /**
   * Tabs held `unknown`, not `inactive`, because an unmarked agent outside their pane may be their own (the orphan
   * liveness guard), with the suspect and the state they showed before. Nothing turns them inactive or restarts them
   * while the suspect lives; once it is gone the tab takes its state back and the poll judges it again.
   */
  private readonly orphanHolds = new Map<string, { pid: number; prevState: TCliState }>();
  /** The hourly orphan list (list only, never a kill): when it next runs, and whether one runs now. */
  private orphanSweepDueAt = Date.now() + ORPHAN_SWEEP_FIRST_MS;
  private orphanSweepRunning = false;
  /** Fleet outage mode (PMUX-REMOTE-RESILIENCE fix 2): N tabs failing with one key hold every such tab. */
  private readonly outages = new ProviderOutageTracker();
  /** A rate-limited tab's pending backoff resume. */
  private readonly backoffResumes = new Map<string, ReturnType<typeof setTimeout>>();
  private rateLimitBackoff: (attempts: number) => number = rateLimitBackoffMs;
  /** The resumes owed only in memory, persisted so a restart escalates them (review r1). */
  private readonly turnErrorHolds = new TurnErrorHoldStore();
  private holdsSaveQueued = false;
  private holdsSaved = '{}';
  private processStartCache = new Map<string, { startedAt: number | null; checkedAt: number; stamp: number | null }>();
  private pendingKickoffs = new Map<string, { prompt: string; timer: ReturnType<typeof setTimeout> }>();
  private codexLifecycleEpoch = new Map<string, { generation: string; phase: 'pending' | 'active'; epoch: number }>();
  /**
   * Each tab's hook floor: when its latest applied hook STATE event happened.
   * Saved in `hook-spool/.floors.json` (never the layout) and loaded at boot,
   * so an older replayed event is history only across restarts too (ADR-0020).
   */
  private hookFloors = new HookFloorStore({ dir: HOOK_SPOOL_DIR });
  /** Set once `init()`'s scan has built every tab: a drain before it would find no tabs (ADR-0020). */
  private hookScanReady = false;
  private scansInFlight = 0;
  /** The latest scan started, settled either way; the boot drain waits for it (ADR-0020). */
  private latestScan: Promise<void> = Promise.resolve();
  private settleBootHookSpoolDrain!: () => void;
  private readonly bootHookSpoolDrain = new Promise<void>((resolve) => {
    this.settleBootHookSpoolDrain = resolve;
  });
  private hookHistory = new Map<string, IHookHistoryItem[]>();
  private hookSpoolDrain: (() => Promise<IHookSpoolDrainResult>) | null = null;
  private hookSpoolDraining: Promise<void> | null = null;
  /**
   * Replayed STATE events that changed no state (older than the tab's floor or
   * the replay window), counted in `admitHookEvent`, and replayed hooks their
   * gate refused (`recordSkippedReplay`); a drain logs its delta. A stale
   * metadata patch is not counted: its state event, if any, is.
   */
  private staleReplays = 0;

  constructor(
    automatedPrompts = new AutomatedPromptDispatcher(),
    cacheCodexRateLimits = cacheCodexRateLimitsFromJsonl,
    updateAgentState = updateTabAgentState,
    tabEventTable: () => TabEventsTable = () => getLedgerStore().tabEvents,
    tabTurnTable: () => TabTurnsTable = () => getLedgerStore().tabTurns,
    turnEndTable: () => TurnEndsTable = () => getLedgerStore().turnEnds,
  ) {
    this.automatedPrompts = automatedPrompts;
    // F6 (F10 steps 1-2): the Claude stop's payload and its typed turn end.
    this.stopGate = new StopGate({
      now: () => Date.now(),
      table: turnEndTable,
      rowsAreSource: () => this.turnEndSourceRow,
      payloadIsTail: () => this.stopPayloadIsTail,
      isCoordinator: async (workspaceId, tabId) => {
        const ws = await getWorkspaceByIdCached(workspaceId);
        return !!ws?.orchestration?.enabled && ws.orchestration.orchestratorTabId === tabId;
      },
      isScoped: async (workspaceId, tabId) =>
        (await readEventScopes()).scopes.some((scope) => scope.workspaceId === workspaceId && scope.tabId === tabId),
      roleOf: async (workspaceId, tabId) => {
        const layout = await readLayoutFile(resolveLayoutFile(workspaceId));
        return (layout ? collectAllTabs(layout.root).find((tab) => tab.id === tabId)?.role : undefined) ?? null;
      },
      inRotation: (tabId) => this.contextLifecycle.holdsDigest(tabId),
      openWork: (tabId) => this.openWorkForStop(tabId),
    });
    // F6 change 3: one coordinator window, shared by this router and the inbox (getCoordinatorWindow).
    configureCoordinatorWindow({
      now: () => Date.now(),
      isCoordinator: async (workspaceId, tabId) => {
        const ws = await getWorkspaceByIdCached(workspaceId);
        return !!ws?.orchestration?.enabled && ws.orchestration.orchestratorTabId === tabId;
      },
      lastGoverned: (workspaceId, tabId) => tabEventTable().lastGovernedDelivery(workspaceId, tabId, WINDOWED_INBOX_KINDS, Date.now()),
      oldestDigestAt: (workspaceId, tabId) => tabEventTable().pending(workspaceId, tabId)[0]?.at ?? null,
    });
    this.tabEvents = new TabEventRouter({
      table: tabEventTable,
      window: getCoordinatorWindow,
      now: () => Date.now(),
      deliver: (workspaceId, tabId, message, whenReady, readyCheck) => this.deliverAutomatedPrompt(workspaceId, tabId, message, 'tab event', whenReady, readyCheck),
      atPrompt: (tabId) => this.isAtPrompt(tabId),
      // A seat that owes a rotation, or waits for its first message, takes no digest (ADR-0036, F1, F4).
      holdDigest: (tabId) => this.contextLifecycle.holdsDigest(tabId),
      holdUrgent: (tabId) => this.contextLifecycle.holdsUrgent(tabId),
      // The client holds these nudges as "held for digest": the same ids again, now delivered (review r2, F9).
      onDigestDelivered: (events) => {
        for (const event of events) {
          if (event.sourceTabId !== null) this.broadcast({ type: 'orchestration:nudge', nudge: nudgeFromEvent(event) });
        }
      },
      isKnownTab: (tabId) => this.tabs.has(tabId),
      // G7: the coordinator's digest and nudges carry its pending notes, read from the note store.
      pendingNotes: async (workspaceId, tabId) => (await import('@/lib/note-pending')).readPendingNotesLine(workspaceId, tabId, Date.now()),
      onStale: (stale) => {
        void this.alertStaleDigest(stale).catch((err) => {
          log.warn(`held-digest alert failed: ${err instanceof Error ? err.message : err}`);
        });
      },
    });
    this.heldInput = new HeldInputWatch({
      now: () => Date.now(),
      leadOf: (seat) => this.heldInputLead(seat),
      scrumMaster: (seat) => this.heldInputScrumMaster(seat),
      route: async (to, text, seats) => {
        // The state first (no lock, nothing logged); then, inside the target's dispatch lock, its screen and its state
        // again just before the paste (#232 r1 (1)).
        if (!this.heldInputStateReady(to.tabId)) return 'not-ready';
        const [seat] = seats;
        const result = await this.routeTabEvent({
          workspaceId: to.workspaceId, tabId: to.tabId, kind: 'held-input', text, class: classifyWake('held-input'),
          sourceTabId: seats.length === 1 ? seat.tabId : null, sourceTabName: seats.length === 1 ? seat.tabName : null,
          whenReady: () => this.heldInputStateReady(to.tabId),
          readyCheck: () => this.heldInputScreenReady(to.tabId),
        });
        if (result.delivered) return 'typed';
        return result.notReady ? 'not-ready' : 'not-typed';
      },
      push: defaultHeldInputPush,
      // Before the first pass (an early inbox reading) every tab is one of the boot's (#232 r2 nit).
      existedAtBoot: (tabId) => (this.heldInputBootTabs ? this.heldInputBootTabs.has(tabId) : true),
      stranded: async (seat) => {
        const [{ readInboxState, awaitsDelivery }] = await Promise.all([import('@/lib/inbox-store')]);
        const now = Date.now();
        return (await readInboxState()).items
          .filter((item) => item.targetWorkspaceId === seat.workspaceId && item.targetTabId === seat.tabId && awaitsDelivery(item, now)).length;
      },
    }, { bootAt: Date.now() });
    this.contextLifecycle = new ContextLifecycle(this.contextLifecycleDeps());
    this.turns = new TurnTracker({
      record: (turn) => this.writeTurn(() => tabTurnTable().record(turn)),
      addToolCall: (id) => {
        this.writeTurn(() => {
          tabTurnTable().addToolCall(id);
          return id;
        });
      },
    });
    this.cacheCodexRateLimits = cacheCodexRateLimits;
    this.updateAgentState = updateAgentState;
  }

  /** A turn the ledger cannot take is lost to the effect counts, never to the tab: logged once per failing stretch. */
  private writeTurn(write: () => number): number | null {
    try {
      const id = write();
      this.turnWriteFailing = false;
      return id;
    } catch (err) {
      if (!this.turnWriteFailing) log.warn(`tab turn not recorded: ${err instanceof Error ? err.message : err}`);
      this.turnWriteFailing = true;
      return null;
    }
  }

  private turnProvider(entry: ITabStatusEntry): string {
    return getProviderByPanelType(entry.panelType)?.id ?? entry.panelType ?? 'unknown';
  }

  /** The tab as a seat (ADR-0036): an agent tab created with `--handoff`, local or remote (vel-D5). */
  private seatOf(tabId: string): ISeatTab | null {
    const entry = this.tabs.get(tabId);
    if (!entry?.handoffPath || !isAgentPanelType(entry.panelType)) return null;
    return {
      workspaceId: entry.workspaceId, tabId, tabName: entry.tabName, handoffPath: entry.handoffPath, rotateAt: entry.rotateAt ?? null,
      // Undefined until the layout poll mirrors it: `resolveSeatPlace` reads the layout then, never assumes local.
      host: entry.host,
    };
  }

  /** The host a seat runs on and its working directory there (`resolveSeatPlace`: a remote seat never reads local). */
  private seatPlace(seat: ISeatTab): Promise<{ host: string | null; cwd: string | null }> {
    return resolveSeatPlace(seat, this.tabs.get(seat.tabId)?.tmuxSession ?? null, {
      findTab: (session, workspaceId) => findTabBySessionName(session, workspaceId),
      sessionCwd: (session) => getSessionCwd(session),
    });
  }

  /**
   * The roots a seat's handoff file is read from and written in (S10 review r1 F1, `handoff-path.ts`); a local seat's
   * agent side that does not answer is `SeatHostUnreachable` (`seatHandoffRoots`, S5b2-2d part 7c-4).
   */
  private async handoffRootsOf(seat: ISeatTab, cwd: string | null, remote: boolean): Promise<string[]> {
    return seatHandoffRoots(seat.workspaceId, cwd, (await getWorkspaceByIdCached(seat.workspaceId))?.directories ?? [], remote);
  }

  private contextLifecycleDeps(): IContextLifecycleDeps {
    const hostIo = createSeatHostIo();
    return {
      now: () => Date.now(),
      seat: (tabId) => this.seatOf(tabId),
      seats: () => [...this.tabs.keys()].map((tabId) => this.seatOf(tabId)).filter((seat): seat is ISeatTab => seat !== null),
      fleetRotateAt: () => this.fleetRotateAt,
      canRotate: (tabId) => this.canRotate(tabId),
      atPrompt: (tabId) => this.isAtPrompt(tabId),
      send: async (seat, text, whenReady) => (await this.tabEvents.route({
        workspaceId: seat.workspaceId, tabId: seat.tabId, kind: 'rotate', text, class: classifyWake('rotate'), whenReady,
      })).delivered,
      readHandoff: async (file, seat) => {
        const { host, cwd } = await this.seatPlace(seat);
        return hostIo.readFile(host, file, await this.handoffRootsOf(seat, cwd, host !== null));
      },
      gitFacts: async (seat, expectedHead) => {
        const { host, cwd } = await this.seatPlace(seat);
        return hostIo.gitFacts(host, cwd, expectedHead);
      },
      placeCheckpoint: async (seat, checkpoint, restoreHandoff) => {
        const { host, cwd } = await this.seatPlace(seat);
        return hostIo.placeCheckpoint(host, checkpoint, restoreHandoff, await this.handoffRootsOf(seat, cwd, host !== null));
      },
      checkpoints: {
        put: (checkpoint, at) => getLedgerStore().checkpoints.put(checkpoint, at),
        get: (workspaceId, id) => getLedgerStore().checkpoints.get(workspaceId, id),
        latest: (workspaceId, taskId) => getLedgerStore().checkpoints.latest(workspaceId, taskId),
        mark: (workspaceId, id, from, to, at) => getLedgerStore().checkpoints.mark(workspaceId, id, from, to, at),
        abandonTab: (tabId, at) => getLedgerStore().checkpoints.abandonTab(tabId, at),
      },
      restart: (seat) => this.restartSeat(seat),
      sessionId: (tabId) => this.tabs.get(tabId)?.agentSessionId ?? null,
      typeFirstMessage: (seat, text) => this.typeFirstMessage(seat.tabId, text),
      releaseUrgent: (seat, since) => {
        void this.tabEvents.releaseHeldUrgent(seat.workspaceId, seat.tabId, since)
          .catch((err) => log.warn(`held urgent events of ${seat.tabId} not released: ${err instanceof Error ? err.message : err}`));
      },
      record: (workspaceId, events) => {
        getLedgerStore().append(workspaceId, SERVER_PRODUCER, events, Date.now());
      },
      readSeatItem: (workspaceId, itemKey, holder) => {
        const item = getLedgerStore().items(workspaceId, { open: true, type: 'seat', holder }, Date.now()).items.find((row) => row.itemKey === itemKey);
        return item ? { state: item.state, attrs: item.attrs } : null;
      },
    };
  }

  /** `tab restart --clear` (ADR-0028) for a rotation; imported at call time: tab-restart reads this manager. */
  private async restartSeat(seat: ISeatTab): Promise<TRestartOutcome> {
    try {
      const { restartTab } = await import('@/lib/tab-restart');
      // A stop WAITING only on armed watches is busy to `tab restart` (ADR-0028 §3), but its turn has ended and the
      // watches survive the restart; `canRotate` already proved no task or job would die with it (consult 10-C1).
      // Decided inside the restart lock (F1): only while the latest event is still that WAITING stop and nothing
      // was submitted after it, so a delivered turn is never killed.
      const result = await restartTab({
        workspaceId: seat.workspaceId, tabId: seat.tabId, clear: true, interrupt: false,
        interruptIf: (tab) => this.isWaitingAtPrompt(seat.tabId) && !this.submittedAfterStop(seat.tabId, tab),
        by: { kind: 'server', reason: 'context-rotation' },
      });
      if (result.status === 200) return { ok: true };
      return restartRefusalOutcome(result.body.code, result.body.error);
    } catch (err) {
      // The remote kit probe runs before the kill and throws past the restart's own answers (tab-restart.ts).
      if (err instanceof Error && err.name === 'RemoteKitBrokenError') return restartRefusalOutcome('remote-kit-broken', err.message);
      return { ok: false, busy: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** A paste recorded after the tab's latest stop (orchestration-activity.ts): a turn is on its way. */
  private submittedAfterStop(tabId: string, tab: ITab): boolean {
    const stop = this.tabs.get(tabId)?.lastEvent;
    const submitted = tab.orchestrationActivity?.turn?.at;
    return submitted !== undefined && (stop?.name !== 'stop' || submitted >= stop.at);
  }

  /** Idle or ready for review: not mid-turn, not waiting on its own work, not halted, not closing or restarting. */
  isIdleAtPrompt(tabId: string): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry || !isAgentPanelType(entry.panelType) || this.isRetired(tabId) || this.isHaltedByUsageLimit(tabId)) return false;
    return entry.cliState === 'idle' || entry.cliState === 'ready-for-review';
  }

  /**
   * A rotation may start (ADR-0036 §2, consult 10-C1): the tab is at its prompt (idle, ready for review, or WAITING
   * with no newer event) with no live registered `tab bg` job and no open background task of its own, both read
   * now: they die with the restart. Armed watches, probes and leases survive it (ADR-0028 §5) and never block. An
   * unknown task count is not zero: a transcript that cannot be read blocks the rotation.
   */
  private async canRotate(tabId: string): Promise<boolean> {
    if (!this.isAtPrompt(tabId)) return false;
    if (await this.liveRegisteredJobs(tabId) > 0) return false;
    const entry = this.tabs.get(tabId);
    const handle = entry ? this.runtimeHandle(entry) : null;
    const provider = entry ? getProviderByPanelType(entry.panelType) : null;
    if (!entry || !handle || !provider) return false;
    try {
      const snapshot = await provider.readRuntimeSnapshot(handle, { tasksSince: await this.agentProcessStartedAt(tabId, entry), withBackground: true });
      const open = snapshot.openBackgroundTasks;
      if (snapshot.transcriptRead === false || open === undefined || open === null || open > 0) return false;
    } catch (err) {
      hookLog.debug({ tabId, err: String(err) }, 'background task read failed: no rotation');
      return false;
    }
    return this.isAtPrompt(tabId);
  }

  /** A statusline reading (AC 5): the context of the session it names, kept on the tab bound to it. */
  recordContextReading(agentSessionId: string, contextTokens: number): void {
    for (const [tabId, entry] of this.tabs) {
      if (entry.agentSessionId === agentSessionId) {
        this.contextLifecycle.onContext(tabId, contextTokens, agentSessionId);
        return;
      }
    }
  }

  /**
   * A rotated seat's first message (ADR-0036 §2). The lifecycle asks only once a session newer than the restart
   * reported in (F4); it is typed only while the fresh agent is idle at its prompt, re-checked inside the dispatch
   * lock, so a launch that failed never gets it typed into a bare shell.
   */
  private async typeFirstMessage(tabId: string, text: string): Promise<boolean> {
    const entry = this.tabs.get(tabId);
    if (!entry || !this.isIdleAtPrompt(tabId)) return false;
    // A TUI that just started can drop a paste: the same 800 ms settle as a kickoff.
    await new Promise((resolve) => setTimeout(resolve, 800));
    return (await this.deliverAutomatedPrompt(entry.workspaceId, tabId, text, 'rotation first message', () => this.isIdleAtPrompt(tabId))) === true;
  }

  /** A tab created with `--handoff` opens its seat item at once. */
  registerSeat(tabId: string): void {
    this.contextLifecycle.register(tabId);
  }

  private async contextTick(): Promise<void> {
    try {
      const fleet = await readFleetConfig();
      this.fleetRotateAt = fleetRotateAtFrom(valueOf(fleet, ROTATE_AT_CONFIG_KEY)?.value ?? null, (value) => {
        log.warn({ key: ROTATE_AT_CONFIG_KEY, value }, 'fleet config value out of range; the default applies');
      });
    } catch (err) {
      log.warn(`fleet config unreadable; the rotate threshold stays at ${this.fleetRotateAt}: ${err instanceof Error ? err.message : err}`);
    }
    await this.contextLifecycle.tick();
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    getSignalEngine().setEmitter((signal) => this.deliverSignal(signal));

    // Standups are file-backed so "where are things at" survives a restart;
    // ticks posted while hydration is in flight win via the at-comparison.
    readAllLatestStandups().then((latest) => {
      for (const [wsId, standup] of Object.entries(latest)) {
        const current = this.standups.get(wsId);
        if (!current || current.at < standup.at) this.standups.set(wsId, standup);
      }
    }).catch(() => {});

    await this.hookFloors.load();
    await this.scanAll();
    // Floors of tabs closed while no server ran go; a missing floor is only too low, never wrong.
    this.hookFloors.retain(new Set(this.tabs.keys()));
    await this.escalateRestoredHolds();
    this.hookScanReady = true;
    this.startPolling();
    this.tabEvents.start();
    this.contextTimer = setInterval(() => {
      this.contextTick().catch((err) => log.warn(`context lifecycle tick failed: ${err instanceof Error ? err.message : err}`));
    }, CONTEXT_TICK_MS);
    this.contextTimer.unref?.();
    void this.contextTick().catch((err) => log.warn(`context lifecycle tick failed: ${err instanceof Error ? err.message : err}`));

    this.rateLimitsWatcher = createRateLimitsWatcher((data) => {
      this.lastRateLimits = data;
      this.broadcast({ type: 'rate-limits:update', data });
    });
    this.rateLimitsWatcher.start();
    this.claudeUsagePoller = createClaudeUsagePoller();
    this.claudeUsagePoller.start();
  }

  private async scanAll(): Promise<void> {
    this.scansInFlight += 1;
    const scan = this.scanAllTabs();
    this.latestScan = scan.then(() => {}, () => {});
    try {
      await scan;
    } finally {
      this.scansInFlight -= 1;
    }
  }

  /**
   * Drain once no scan runs: waits for a scan in flight (a rescan overlapping
   * the boot) instead of skipping, so the boot drain is a real one.
   */
  private async drainHookSpoolAfterScans(): Promise<void> {
    while (this.scansInFlight > 0) await this.latestScan;
    await this.drainHookSpool();
  }

  private async scanAllTabs(): Promise<void> {
    const { workspaces } = await getWorkspaces();
    const panesInfo = await getAllPanesInfo();
    for (const tabId of [...this.jsonlWatchers.keys()]) {
      this.stopJsonlWatch(tabId);
    }
    // A pane this scan could not read keeps the state the last scan showed (S5d r1 gate).
    const before = new Map(this.tabs);
    this.tabs.clear();

    for (const ws of workspaces) {
      const layout = await readLayoutFile(resolveLayoutFile(ws.id));
      if (!layout) continue;

      const tabs = collectAllTabs(layout.root);
      for (const tab of tabs) {
        const paneInfo = panesInfo.get(tab.sessionName);
        const provider = getProviderByPanelType(tab.panelType);
        const detected = await this.readTabMetadata(paneInfo, provider, tab);
        const persisted: TCliState = (tab.cliState as TCliState | undefined) ?? 'idle';
        const cliState: TCliState = restoredCliState(persisted);

        // A transcript the agent side could not read says nothing: the entry keeps what the last scan showed (S5b2-2d).
        // Not across another panel type, nor over another session id in the layout: that binding is newer (as in the poll).
        const last = detected.unreadable ? before.get(tab.id) : undefined;
        const boundSessionId = provider?.readSessionId(tab) ?? null;
        const sameBinding = !boundSessionId || boundSessionId === last?.agentSessionId;
        const old = last?.panelType === tab.panelType && sameBinding ? last : undefined;
        const metadata: ITabMetadata = old
          ? { lastAssistantSnippet: old.lastAssistantMessage ?? null, currentAction: old.currentAction ?? null, jsonlPath: old.jsonlPath ?? null }
          : detected;

        const kept = paneUnreadIn(panesInfo, tab) ? before.get(tab.id) : undefined;
        const { terminalStatus, listeningPorts } = kept
          ? { terminalStatus: kept.terminalStatus ?? 'idle', listeningPorts: kept.listeningPorts ?? [] }
          : provider
            ? { terminalStatus: 'idle' as const, listeningPorts: [] as number[] }
            : await this.detectTerminalStatus(paneInfo);
        const currentProcess = kept ? kept.currentProcess : paneInfo?.command;
        const paneTitle = kept ? kept.paneTitle : paneInfo ? `${paneInfo.command}|${paneInfo.path}` : undefined;
        // lastEvent는 메모리 전용이라 재시작 시 유실. persisted needs-input 복원 시
        // 클라 ack가 seq=0과 매칭할 baseline이 필요하므로 합성한다.
        const syntheticLastEvent: ILastEvent | null = cliState === 'needs-input'
          ? { name: 'notification', at: Date.now(), seq: 0 }
          : null;
        this.tabs.set(tab.id, {
          cliState,
          workspaceId: ws.id,
          tabName: tab.name || (paneTitle ? formatTabTitle(paneTitle, tab.panelType) : ''),
          currentProcess,
          paneTitle,
          tmuxSession: tab.sessionName,
          panelType: tab.panelType,
          terminalStatus,
          listeningPorts,
          ...entryAgentFields(provider, tab, metadata.jsonlPath),
          ...(old ? { agentSessionId: old.agentSessionId ?? null } : {}),
          reportsTo: tab.reportsTo ?? null,
          reportOn: tab.reportOn ?? null,
          handoffPath: tab.handoffPath ?? null,
          rotateAt: tab.rotateAt ?? null,
          host: tab.host ?? null,
          lastUserMessage: tab.lastUserMessage,
          lastAssistantMessage: metadata.lastAssistantSnippet,
          currentAction: metadata.currentAction,
          readyForReviewAt: cliState === 'ready-for-review' ? Date.now() : null,
          busySince: null,
          dismissedAt: tab.dismissedAt ?? null,
          jsonlPath: metadata.jsonlPath,
          lastEvent: syntheticLastEvent,
          eventSeq: 0,
        });
        this.applyRestoredStop(tab, this.tabs.get(tab.id)!);
        this.restoreOrphanHold(tab, this.tabs.get(tab.id)!);
        this.reconcileJsonlWatch(tab.id, this.tabs.get(tab.id)!);
        if (cliState === 'unknown') {
          this.resolveUnknown(tab.id).catch((err) => log.warn('resolveUnknown failed: %s', err));
        }
      }
    }
  }

  private async resolveUnknown(tabId: string): Promise<void> {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.cliState !== 'unknown') return;
    // Held by an orphan suspect: the poll releases it, never this resolution (it would read the absent agent as idle).
    if (this.orphanHolds.has(tabId)) return;

    const provider = getProviderByPanelType(entry.panelType);
    const panes = await getAllPanesInfo();
    const paneInfo = panes.get(entry.tmuxSession);
    const remoteHost = await sessionHostOf(entry.tmuxSession);
    const localPaneUnread = !remoteHost && paneUnreadIn(panes, { sessionName: entry.tmuxSession });
    const readFrom = this.hookSessionSeq;
    const agentRunning = await agentRunningIn(paneInfo, provider, remoteHost
      ? {
          answered: !!panes.answeredRemoteHosts?.has(remoteHost),
          proof: (want) => this.remoteProofs.prove({ tabId, host: remoteHost, sessionName: entry.tmuxSession, want, key: remoteProofKey(entry.tmuxSession, paneInfo!, entry.lastResumeOrStartedAt) }),
        }
      : null, localPaneUnread);
    if (!remoteHost && !localPaneUnread && this.tabs.get(tabId) === entry) this.noteProcessesRead(tabId, entry, agentRunning !== null, Date.now());
    // A host not read (remote, or this one's unknown list): the tab stays unknown until a hook or a read pane says
    // (review r3 B1, S5d r1 gate). A local one is marked for the poll, which has no host to key the re-read on.
    if (agentRunning === null) {
      if (!remoteHost && this.tabs.get(tabId) === entry) this.unreadLocalDeferred.add(tabId);
      return;
    }
    this.unreadLocalDeferred.delete(tabId);
    // Inactive before its host stopped answering (fix 3): an agent still absent is that same exit, nudged once already.
    const wasInactive = this.unreadInactive.has(tabId);
    const inactiveSince = this.unreadInactive.get(tabId) ?? null;
    this.unreadInactive.delete(tabId);

    if (!agentRunning) {
      if (this.tabs.get(tabId) !== entry || entry.cliState !== 'unknown') return;
      this.forgetHookSessionSeenGone(tabId, readFrom);
      this.applyCliState(tabId, entry, wasInactive ? 'inactive' : 'idle', wasInactive ? { silent: true, nudge: null } : { silent: true });
      // The same exit: the fleet's clock keeps the time the agent was first seen gone.
      if (wasInactive && inactiveSince !== null) this.inactiveSince.set(tabId, inactiveSince);
      this.persistToLayout(entry);
      this.broadcastUpdate(tabId, entry);
      return;
    }

    await syncRemoteTranscript(entry.tmuxSession).catch(() => false);
    const unknownStateHandle = this.runtimeHandle(entry);
    if (provider && unknownStateHandle) {
      const snapshot = await provider.readRuntimeSnapshot(unknownStateHandle, {
        tasksSince: await this.agentProcessStartedAt(tabId, entry),
        withBackground: true,
      });
      const { idle, stale, lastAssistantSnippet } = snapshot;
      const liveRegisteredJobs = await this.liveRegisteredJobs(tabId);
      const armedWatches = await this.armedWatches(entry.workspaceId, tabId);
      // No await past this point: a hook event must not be overwritten.
      if (this.tabs.get(tabId) !== entry || entry.cliState !== 'unknown') return;
      const turnEnd = idle && !stale && lastAssistantSnippet
        ? classifyTurnEnd({
            tail: snapshot.lastAssistantTail,
            transcript: true,
            openBackgroundTasks: this.backgroundCount(tabId, unknownStateHandle, snapshot),
            liveRegisteredJobs,
            armedWatches,
          })
        : null;
      if (turnEnd?.kind === 'waiting') {
        // A restart lost the stop this tab ended on; rebuild it, silently, so
        // `tab send` (ruling A′) and the stall check still see a WAITING tab.
        // Dated at the transcript's last entry, so the stall clocks do not restart.
        const at = snapshot.lastEntryTs ?? Date.now();
        const seq = (entry.eventSeq ?? 0) + 1;
        entry.eventSeq = seq;
        entry.lastEvent = { name: 'stop', at, seq };
        entry.turnEnd = { kind: 'waiting', at, seq, openBackgroundTasks: turnEnd.openBackgroundTasks, liveRegisteredJobs: turnEnd.liveRegisteredJobs, armedWatches: turnEnd.armedWatches };
        this.applyCliState(tabId, entry, 'busy', { silent: true });
        this.persistToLayout(entry);
        this.broadcastUpdate(tabId, entry);
        return;
      }
      if (idle && !stale && lastAssistantSnippet) {
        this.applyCliState(tabId, entry, 'ready-for-review', { silent: true });
        this.persistToLayout(entry);
        this.broadcastUpdate(tabId, entry);
        return;
      }
    }
  }

  private async readTabMetadata(
    paneInfo: IPaneInfo | undefined,
    provider: IAgentProvider | null,
    tab?: ITab,
  ): Promise<ITabMetadata> {
    const empty: ITabMetadata = { lastAssistantSnippet: null, currentAction: null, jsonlPath: null };
    const unknown: ITabMetadata = { ...empty, unreadable: true };
    // The cheap foreground check only: this read changes no state, so it spends no ssh process proof.
    const running = paneInfo?.host ? !!provider?.matchesProcess(paneInfo.command) : await agentRunningIn(paneInfo, provider);
    // Whether the agent runs is unknown, so the known session stays (S5b2-2d 4c).
    if (running === null) return unknown;
    if (!running || !paneInfo || !provider) return empty;
    // A remote tab's transcript is the local copy its hooks bound (ADR-0022); nothing else is local.
    if (paneInfo.host) {
      const copy = tab ? provider.readJsonlPath(tab) : null;
      if (!copy) return empty;
      const presence = await transcriptPresence(copy);
      if (presence !== 'present') return presence === 'unreadable' ? unknown : empty;
      try {
        const { lastAssistantSnippet, currentAction } = await provider.readRuntimeSnapshot(copy);
        return { lastAssistantSnippet, currentAction, jsonlPath: copy };
      } catch {
        return empty;
      }
    }

    if (tab) {
      const persistedJsonlPath = provider.readJsonlPath(tab);
      if (persistedJsonlPath) {
        // S5b2-2d: a transcript the agent side cannot read is unknown, so no other one stands in for it this round.
        const presence = await transcriptPresence(persistedJsonlPath);
        if (presence === 'unreadable') return unknown;
        if (presence === 'present') {
          try {
            const { lastAssistantSnippet, currentAction } = await provider.readRuntimeSnapshot(persistedJsonlPath);
            return { lastAssistantSnippet, currentAction, jsonlPath: persistedJsonlPath };
          } catch { /* fall through */ }
        }
      }

      // Codex and grok both key their stores by their own index rather than by
      // the pane's cwd, so a persisted session id resolves to a transcript
      // without re-detecting the process.
      const persistedSessionId = provider.readSessionId(tab);
      if (persistedSessionId) {
        let storeJsonlPath: string | null = null;
        try {
          if (provider.id === CODEX_PROVIDER_ID) storeJsonlPath = (await findCodexSessionByIdOrFail(persistedSessionId))?.jsonlPath ?? null;
          else if (provider.id === GROK_PROVIDER_ID) storeJsonlPath = (await findGrokSessionByIdOrFail(persistedSessionId))?.jsonlPath ?? null;
          else if (provider.id === AGY_PROVIDER_ID) storeJsonlPath = await resolveAgyJsonlPath(persistedSessionId);
        } catch {
          return unknown; // a store the agent side could not read: the known transcript stays
        }
        const handle = runtimeHandleFor(provider.id, {
          jsonlPath: storeJsonlPath,
          sessionId: persistedSessionId,
        });
        if (handle) {
          const { lastAssistantSnippet, currentAction } = await provider.readRuntimeSnapshot(handle);
          return { lastAssistantSnippet, currentAction, jsonlPath: storeJsonlPath };
        }
      }
    }

    const session = await provider.detectActiveSession(paneInfo.pid);
    if (session.status === 'unknown' || session.unread !== undefined) return unknown;
    if (session.status !== 'running' || !session.jsonlPath) {
      return { lastAssistantSnippet: null, currentAction: null, jsonlPath: session.jsonlPath ?? null };
    }

    const { lastAssistantSnippet, currentAction } = await provider.readRuntimeSnapshot(session.jsonlPath);
    return { lastAssistantSnippet, currentAction, jsonlPath: session.jsonlPath };
  }

  private async detectTerminalStatus(
    paneInfo?: IPaneInfo,
  ): Promise<{ terminalStatus: TTerminalStatus; listeningPorts: number[] }> {
    // A remote pane has no local pid (ADR-0022 §11): its foreground command alone, no ports.
    if (paneInfo?.host) return { terminalStatus: SAFE_SHELLS.has(paneInfo.command) ? 'idle' : 'running', listeningPorts: [] };
    if (!paneInfo || !paneInfo.pid) return { terminalStatus: 'idle', listeningPorts: [] };

    const ports = await getListeningPorts(paneInfo.pid);
    if (ports.length > 0) return { terminalStatus: 'server', listeningPorts: ports };

    const isShell = SAFE_SHELLS.has(paneInfo.command);
    return { terminalStatus: isShell ? 'idle' : 'running', listeningPorts: [] };
  }

  private getPollingInterval(): number {
    const count = this.tabs.size;
    if (count >= TAB_COUNT_LARGE) return POLL_INTERVAL_LARGE;
    if (count >= TAB_COUNT_MEDIUM) return POLL_INTERVAL_MEDIUM;
    return POLL_INTERVAL_SMALL;
  }

  async rescan(): Promise<void> {
    await this.scanAll();
  }

  startPolling(): void {
    this.stopPolling();
    this.currentInterval = this.getPollingInterval();
    this.pollingTimer = setInterval(() => {
      this.poll().catch((err) => {
        log.error({ err }, 'Polling error');
      });
    }, this.currentInterval);
  }

  stopPolling(): void {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = null;
      this.currentInterval = 0;
    }
  }

  /** The replay of the hook spool, set by the server before `init` (ADR-0020). */
  setHookSpoolDrain(drain: (() => Promise<IHookSpoolDrainResult>) | null): void {
    this.hookSpoolDrain = drain;
  }

  /**
   * Replay the hook spool; one drain at a time, a caller during one waits for it.
   * A no-op until `init()`'s scan has built the tabs, and while a rescan
   * rebuilds them: an event for a tab not yet built would be deleted unapplied.
   * The files wait for the next drain. A drain that found files logs one line:
   * applied, the replayed state events among them that were stale
   * (history only), timed out, bad, and its duration.
   */
  drainHookSpool(): Promise<void> {
    if (!this.hookSpoolDrain || !this.hookScanReady || this.scansInFlight > 0) return Promise.resolve();
    if (!this.hookSpoolDraining) {
      const startedAt = Date.now();
      const staleBefore = this.staleReplays;
      this.hookSpoolDraining = this.hookSpoolDrain()
        .then((result) => {
          this.logHookSpoolDrain(result, this.staleReplays - staleBefore, Date.now() - startedAt);
        }, (err) => {
          hookLog.error({ err, durationMs: Date.now() - startedAt }, 'hook spool drain failed');
        })
        .finally(() => {
          this.hookSpoolDraining = null;
        });
    }
    return this.hookSpoolDraining;
  }

  private logHookSpoolDrain(result: IHookSpoolDrainResult, stale: number, durationMs: number): void {
    const { applied, timedOut, bad, dropped, metadataOnly } = result;
    const deferred = result.deferred ?? 0;
    const refused = result.refused ?? 0;
    if (applied + bad + dropped + metadataOnly + deferred + refused === 0) return;
    const fields = { applied, stale, timedOut, deferred, bad, dropped, metadataOnly, refused, durationMs };
    const line = `hook spool drain: ${applied} applied (${stale} stale), ${timedOut} timed out, ${deferred} deferred, ${bad} bad, ${refused} refused, in ${durationMs} ms`;
    if (timedOut > 0 || bad > 0) hookLog.warn(fields, line);
    else hookLog.info(fields, line);
  }

  /**
   * The boot drains, started once the server listens and has written its port
   * file, and never awaited: a large spool must not hold up startup or the
   * deploy's health gate. The second drain catches a hook that saw no port
   * file and renamed its spool file after the first drain listed the spool.
   * Both wait for a scan in flight rather than skip; `bootHookSpoolDrained()`
   * settles only after the first has drained (the inbox caps its wait at 10 s).
   */
  startBootHookSpoolDrains(lateDelayMs = HOOK_SPOOL_LATE_DRAIN_MS): void {
    void this.drainHookSpoolAfterScans().then(() => this.settleBootHookSpoolDrain());
    const timer = setTimeout(() => { void this.drainHookSpoolAfterScans(); }, lateDelayMs);
    timer.unref?.();
  }

  /** Settles when the first boot drain has finished; the inbox holds its first tick for it. */
  bootHookSpoolDrained(): Promise<void> {
    return this.bootHookSpoolDrain;
  }

  getHookHistory(tabId: string): IHookHistoryItem[] {
    return [...(this.hookHistory.get(tabId) ?? [])];
  }

  private isStaleReplay(tabId: string, replayedAt: number | undefined): boolean {
    return this.staleReason(tabId, replayedAt) !== null;
  }

  /** Why an event with this time may change no state: past the replay window, under the floor, or null. */
  private staleReason(tabId: string, replayedAt: number | undefined): 'window' | 'floor' | null {
    if (replayedAt === undefined) return null;
    // A remote tab's event arrives when a pull takes it, however late (PMUX-REMOTE-RESILIENCE fix 4): the
    // drain judged its age from that pull. Only the floor orders it here.
    if (!this.tabs.get(tabId)?.host && Date.now() - replayedAt > HOOK_REPLAY_WINDOW_MS) return 'window';
    const floor = this.hookFloors.get(tabId);
    return floor !== undefined && replayedAt < floor ? 'floor' : null;
  }

  /**
   * A stop or interrupt under the floor that still ends the tab's turn (PMUX-STUCK-BUSY, ADR-0020 §4 amendment): the
   * tab is busy, its latest applied state event is known and strictly older than the stop, the agent was launched
   * before it, and no sign of work (a compaction event, a tool call: `workSignAt`) came after it. A compaction raises
   * the floor and proves the agent worked after the stop: a newer turn may run whose prompt-submit was lost to the
   * spool too (r2 CONCERN), so the tab stays busy and the idle-prompt reconcile decides from the pane. What is left is a
   * floor that only the rule before this one raised (a non-input notification), with no newer observation of the tab.
   * A missing `lastEvent` (a restart: busy came back through `resolveUnknown`) leaves the floor as the only order.
   */
  private stopEndsBusyTurn(tabId: string, event: string, at: number): boolean {
    if (event !== 'stop' && event !== 'interrupt') return false;
    const entry = this.tabs.get(tabId);
    if (!entry || entry.cliState !== 'busy' || !entry.lastEvent) return false;
    const workedAfter = (this.workSignAt.get(tabId) ?? -Infinity) >= at;
    return !workedAfter && entry.lastEvent.at < at && (entry.lastResumeOrStartedAt ?? 0) <= at;
  }

  /** A sign the tab's agent worked at `at` that sets no `lastEvent`: a compaction event or a tool call. */
  private noteWorkSign(tabId: string, at: number): void {
    if (at > (this.workSignAt.get(tabId) ?? -Infinity)) this.workSignAt.set(tabId, at);
  }

  /**
   * Record a hook event in the tab's history. Returns the event's time when it may change the tab's state, null when
   * it may not: a live event always may, a replayed one only when it is not older than the floor (or, for a stop, when
   * `stopEndsBusyTurn` says it is still the tab's newest state event). Admitting raises no floor: only an event that
   * applies a state does, through `raiseHookFloor` (ADR-0020 §4).
   */
  private admitHookEvent(tabId: string, event: string, replayedAt: number | undefined): number | null {
    const at = replayedAt ?? Date.now();
    const reason = this.staleReason(tabId, replayedAt);
    const rescued = reason === 'floor' && this.stopEndsBusyTurn(tabId, event, at);
    const stale = reason !== null && !rescued;
    this.recordHookHistory(tabId, { event, at, replayed: replayedAt !== undefined, stale });
    if (rescued) {
      hookLog.info({ tabId, event, at, floor: this.hookFloors.get(tabId), lastEventAt: this.tabs.get(tabId)?.lastEvent?.at },
        'replayed stop under the floor applied: the tab is busy and no newer state event was applied (PMUX-STUCK-BUSY)');
    }
    if (stale) {
      this.staleReplays += 1;
      hookLog.info({ tabId, event, at, floor: this.hookFloors.get(tabId) }, 'replayed hook event older than the tab\'s floor or the replay window: history only');
      // The stop's decision, taken before this check, is never applied: it must not stay held for a later stop.
      if (event === 'stop') this.stopGate.take(tabId);
      return null;
    }
    return at;
  }

  /** The tab's floor rises only where a hook STATE event applies (ADR-0020 §4): never for a non-input notification. */
  private raiseHookFloor(tabId: string, at: number): void {
    this.hookFloors.raise(tabId, at);
  }

  /** Insert one event in the tab's hook history, in time order, keeping the last `HOOK_HISTORY_LIMIT`. */
  private recordHookHistory(tabId: string, item: IHookHistoryItem): void {
    const history = this.hookHistory.get(tabId) ?? [];
    let index = history.length;
    while (index > 0 && history[index - 1].at > item.at) index -= 1;
    history.splice(index, 0, item);
    if (history.length > HOOK_HISTORY_LIMIT) history.splice(0, history.length - HOOK_HISTORY_LIMIT);
    this.hookHistory.set(tabId, history);
  }

  /** The Codex launch this server tracks for the tab in memory; null when it tracks none (e.g. since a restart). */
  codexLaunchLifecycle(tabId: string): { generation: string; phase: 'pending' | 'active' } | null {
    const tracked = this.codexLifecycleEpoch.get(tabId);
    return tracked ? { generation: tracked.generation, phase: tracked.phase } : null;
  }

  /**
   * A replayed hook its gate refused (ADR-0020): it changes no state, like a
   * stale replay, and is recorded the same way — in the tab's history as
   * stale, in the drain's stale count, and in one log line with the reason.
   */
  recordSkippedReplay(tmuxSession: string, event: string, replayedAt: number, reason: string): void {
    const tabId = this.findTabIdBySession(tmuxSession);
    if (tabId) this.recordHookHistory(tabId, { event, at: replayedAt, replayed: true, stale: true });
    this.staleReplays += 1;
    hookLog.info({ tabId, tmuxSession, event, at: replayedAt, reason }, `replayed hook event skipped (${reason}): history only`);
  }

  /**
   * One poll at a time (vel-D61). A poll asked for while one runs (a tick, the hook poll trigger, a launch
   * readiness timer) is coalesced: exactly one follow-up poll runs when the current one ends, and every caller
   * that asked meanwhile waits for it (review r2 M2). A poll older than POLL_MAX_AGE_INTERVALS poll intervals is
   * taken as hung: the next request runs a new poll at once, with one error line, and the hung poll is superseded
   * and applies nothing more when it settles (review r2 L-M).
   */
  poll(): Promise<void> {
    const current = this.pollRun;
    if (current) {
      const runningForMs = Date.now() - current.startedAt;
      const maxAgeMs = POLL_MAX_AGE_INTERVALS * this.pollIntervalMs();
      if (runningForMs < maxAgeMs) {
        if (!this.pollFollowUp) {
          let resolve!: () => void;
          let reject!: (err: unknown) => void;
          const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
          this.pollFollowUp = { promise, resolve, reject };
          log.info({ runningForMs }, 'poll asked for while one runs: one follow-up poll queued');
        }
        return this.pollFollowUp.promise;
      }
      log.error({ runningForMs, maxAgeMs, generation: current.generation }, 'poll exceeded its maximum age: a new poll runs and the hung one is superseded');
    }
    return this.startPoll();
  }

  private startPoll(): Promise<void> {
    const run = { generation: ++this.pollGeneration, startedAt: Date.now() };
    this.pollRun = run;
    const done = this.runPoll(run.generation).finally(() => {
      // A superseded poll's end starts nothing: the poll that replaced it owns the follow-up.
      if (this.pollRun !== run) return;
      this.pollRun = null;
      const followUp = this.pollFollowUp;
      if (!followUp) return;
      this.pollFollowUp = null;
      this.startPoll().then(followUp.resolve, followUp.reject);
    });
    return done;
  }

  /** The poll interval in force, or the one the tab count gives before polling starts. */
  private pollIntervalMs(): number {
    return this.currentInterval || this.getPollingInterval();
  }

  /** A fresh batched capture of the remote pane, taken once; undefined after asking for the next one. */
  private takeRemoteCapture(host: string, sessionName: string): string | null | undefined {
    const content = this.remoteCaptures.take(sessionName);
    if (content === undefined) this.remoteCaptures.request(host, sessionName);
    return content;
  }

  /** False once a newer poll superseded this one: it then stops and applies nothing more. */
  private isCurrentPoll(generation: number): boolean {
    return generation === this.pollGeneration;
  }

  private async runPoll(generation: number): Promise<void> {
    try {
      await this.runPollBody(() => {
        if (!this.isCurrentPoll(generation)) throw new PollSuperseded();
      });
      // Prompt stalls: never awaited, so a slow pane read never holds the next poll.
      void this.heldInputPass(Date.now());
      // Subagent stalls: stat-first scan at most once per SUBAGENT_STALL_SCAN_MS, one-shot digest alerts.
      void this.subagentStallPass(Date.now());
    } catch (err) {
      if (!(err instanceof PollSuperseded)) throw err;
      log.info({ generation }, 'superseded poll stopped before its next write');
    }
  }

  /** `current()` throws once a newer poll superseded this one; it runs after every await that a write follows. */
  private async runPollBody(current: () => void): Promise<void> {
    // Started, never awaited (ADR-0020): the liveness reconcile, the stuck
    // checks and the idle nudges must not wait for a slow replay. The drain is
    // one shared promise, so a poll during a drain starts no second one. On
    // 28 Sep a drain of 11 files held every poll for 7 minutes.
    if (this.hookSpoolDrain) void this.drainHookSpool();
    this.tickOutages();
    const { workspaces } = await getWorkspaces();
    const panesInfo = await getAllPanesInfo();
    current();
    const knownTabIds = new Set<string>();
    const tabsBeforePoll = new Set(this.tabs.keys());
    const proofRequests: IRemoteProofRequest[] = [];
    const suspectScans = new Map<string, Promise<IOrphanSuspect[] | null>>();
    const now = Date.now();
    for (const [tabId, retirement] of this.retiredTabs) {
      if (retirement.until <= now) this.retiredTabs.delete(tabId);
    }

    for (const ws of workspaces) {
      const layout = await readLayoutFile(resolveLayoutFile(ws.id));
      if (!layout) continue;

      const tabs = collectAllTabs(layout.root);
      for (const tab of tabs) {
        current();
        if (tab.panelType === 'codex-cli' && tab.codexLaunchRuntime?.pending) {
          await reconcileCodexLaunchTimeout(ws.id, tab.id, now).catch((err) => {
            log.warn(`Codex launch timeout reconciliation failed: ${err instanceof Error ? err.message : err}`);
          });
          current();
        }
        const trackedLifecycle = this.codexLifecycleEpoch.get(tab.id);
        const persistedLifecycle = tab.codexLaunchRuntime?.pending
          ? { generation: tab.codexLaunchRuntime.pending.generation, phase: 'pending' as const }
          : tab.codexLaunchRuntime?.active
            ? { generation: tab.codexLaunchRuntime.active.generation, phase: 'active' as const }
            : null;
        if (trackedLifecycle && (
          !persistedLifecycle
          || trackedLifecycle.generation !== persistedLifecycle.generation
          || trackedLifecycle.phase !== persistedLifecycle.phase
        )) {
          continue;
        }
        const lifecycleEpoch = trackedLifecycle?.epoch ?? 0;
        knownTabIds.add(tab.id);
        // Being closed, or closed after this layout was read: its reap is no death (L38).
        if (this.isRetired(tab.id)) continue;
        const existing = this.tabs.get(tab.id);
        const provider = getProviderByPanelType(tab.panelType);
        const persistedSessionId = provider?.readSessionId(tab) ?? null;
        const sessionBindingChanged = !!existing
          && !!persistedSessionId
          && persistedSessionId !== existing.agentSessionId;
        if (existing && sessionBindingChanged) {
          this.stopJsonlWatch(tab.id);
          existing.agentSessionId = persistedSessionId;
          existing.jsonlPath = null;
          existing.agentSummary = null;
          existing.lastUserMessage = null;
          existing.lastAssistantMessage = null;
          existing.currentAction = null;
          existing.permissionRequest = null;
        }
        await this.modelWatch.check(tab, async (detail) => {
          await this.nudgeLiveness(ws.id, tab.id, tab.name, 'model-drift', detail, undefined, `model-drift:${detail}`);
          return true;
        }).catch((err) => log.warn(`model policy check failed: ${err instanceof Error ? err.message : err}`));
        current();
        if ((this.codexLifecycleEpoch.get(tab.id)?.epoch ?? 0) !== lifecycleEpoch) continue;
        const paneInfo = panesInfo.get(tab.sessionName);
        // A tab whose host this scan did not read (a remote host, or this host's unknown list) keeps what it showed
        // (review r3 B1, S5d r1 gate).
        const hostAnswered = !!tab.host && !!panesInfo.answeredRemoteHosts?.has(tab.host);
        const paneUnread = paneUnreadIn(panesInfo, tab);

        const { terminalStatus, listeningPorts } = paneUnread && existing
          ? { terminalStatus: existing.terminalStatus ?? 'idle', listeningPorts: existing.listeningPorts ?? [] }
          : provider
            ? { terminalStatus: 'idle' as const, listeningPorts: [] as number[] }
            : await this.detectTerminalStatus(paneInfo);
        current();
        const currentProcess = paneUnread && existing ? existing.currentProcess : paneInfo?.command;
        const newPaneTitle = paneUnread && existing ? existing.paneTitle : paneInfo ? `${paneInfo.command}|${paneInfo.path}` : undefined;

        if (!existing) {
          const persisted: TCliState = (tab.cliState as TCliState | undefined) ?? 'idle';
          const initialState: TCliState = restoredCliState(persisted);
          const detected = await this.readTabMetadata(paneInfo, provider, tab);
          current();
          // lastEvent는 메모리 전용이라 재시작 시 유실. persisted needs-input을 복원할 때는
          // 클라이언트 ack가 seq=0과 매칭할 baseline이 필요하므로 합성한다.
          const syntheticLastEvent: ILastEvent | null = initialState === 'needs-input'
            ? { name: 'notification', at: Date.now(), seq: 0 }
            : null;
          const entry: ITabStatusEntry = {
            cliState: initialState,
            workspaceId: ws.id,
            tabName: tab.name || (newPaneTitle ? formatTabTitle(newPaneTitle, tab.panelType) : ''),
            currentProcess,
            paneTitle: newPaneTitle,
            tmuxSession: tab.sessionName,
            panelType: tab.panelType,
            terminalStatus,
            listeningPorts,
            ...entryAgentFields(provider, tab, detected.jsonlPath),
            reportsTo: tab.reportsTo ?? null,
            reportOn: tab.reportOn ?? null,
            handoffPath: tab.handoffPath ?? null,
            rotateAt: tab.rotateAt ?? null,
            host: tab.host ?? null,
            lastUserMessage: tab.lastUserMessage,
            lastAssistantMessage: detected.lastAssistantSnippet,
            currentAction: detected.currentAction,
            jsonlPath: detected.jsonlPath,
            lastEvent: syntheticLastEvent,
            eventSeq: 0,
          };
          this.applyRestoredStop(tab, entry);
          this.restoreOrphanHold(tab, entry);
          this.tabs.set(tab.id, entry);
          this.persistPolledSession(tab.id, tab, provider, detected.jsonlPath);
          this.reconcileJsonlWatch(tab.id, entry);
          this.persistToLayout(entry);
          this.broadcastUpdate(tab.id, entry);
          if (initialState === 'unknown') {
            this.resolveUnknown(tab.id).catch((err) => log.warn('resolveUnknown failed: %s', err));
          }
          continue;
        }

        // A busy remote tab's copy follows the remote transcript between hooks (ADR-0022): the
        // watch on the copy then updates the snippet and current action.
        if (paneInfo?.host && (existing.cliState === 'busy' || existing.cliState === 'needs-input')) {
          void syncRemoteTranscript(tab.sessionName).catch(() => false);
        }
        const processChanged = existing.currentProcess !== currentProcess;
        const messageChanged = existing.lastUserMessage !== tab.lastUserMessage;
        const panelTypeChanged = existing.panelType !== tab.panelType;
        const refreshed = await this.readTabMetadata(paneInfo, provider, tab);
        current();
        if ((this.codexLifecycleEpoch.get(tab.id)?.epoch ?? 0) !== lifecycleEpoch) continue;
        existing.tabName = tab.name || (newPaneTitle ? formatTabTitle(newPaneTitle, tab.panelType) : '');
        existing.currentProcess = currentProcess;
        existing.paneTitle = newPaneTitle;
        existing.workspaceId = ws.id;
        existing.panelType = tab.panelType;
        existing.agentProviderId = provider?.id;
        // A transcript the agent side could not read says nothing about the session: the known one stays (S5b2-2d).
        if (!refreshed.unreadable || panelTypeChanged) {
          existing.agentSessionId = provider?.sessionIdFromJsonlPath(refreshed.jsonlPath)
            ?? provider?.readSessionId(tab) ?? null;
          this.persistPolledSession(tab.id, tab, provider, refreshed.jsonlPath);
        }
        existing.jsonlPath = refreshed.jsonlPath ?? existing.jsonlPath;
        existing.lastUserMessage = tab.lastUserMessage;
        existing.reportsTo = tab.reportsTo ?? null;
        existing.reportOn = tab.reportOn ?? null;
        existing.handoffPath = tab.handoffPath ?? null;
        existing.rotateAt = tab.rotateAt ?? null;
        existing.host = tab.host ?? null;
        this.reconcileJsonlWatch(tab.id, existing);

        if (processChanged) {
          existing.processRetries = PROCESS_RETRY_COUNT;
        }
        const processRetryNeeded = !processChanged && (existing.processRetries ?? 0) > 0;
        if (processRetryNeeded) {
          existing.processRetries = existing.processRetries! - 1;
        }

        const prevPorts = existing.listeningPorts;
        const portsChanged = prevPorts?.length !== listeningPorts.length
          || listeningPorts.some((p, i) => prevPorts![i] !== p);
        const terminalChanged = existing.terminalStatus !== terminalStatus || portsChanged;
        if (terminalChanged) {
          existing.terminalStatus = terminalStatus;
          existing.listeningPorts = listeningPorts;
        }

        let summaryChanged = false;
        const tabSummary = provider ? provider.readSummary(tab) : null;
        if (existing.cliState === 'busy' || existing.cliState === 'needs-input') {
          // A remote pane's title came with the scan, one ssh per host (review r3 C1); a host the scan did not
          // read keeps the last summary and costs no call. A local title is one local tmux call, and an unread local
          // pane list keeps the last summary too (#157 r1).
          const paneTitle = tab.host
            ? (paneInfo?.host ? paneInfo.title ?? null : undefined)
            : paneUnread ? undefined : await getPaneTitle(tab.sessionName);
          current();
          if (paneTitle !== undefined) {
            const liveSummary = provider?.parsePaneTitle(paneTitle) ?? null;
            const nextSummary = liveSummary ?? tabSummary;
            if (nextSummary !== existing.agentSummary) {
              existing.agentSummary = nextSummary;
              summaryChanged = true;
              if (liveSummary && provider) {
                updateTabAgentSummary(tab.sessionName, provider, liveSummary).catch(() => {});
              }
            }
          }
        } else {
          if (existing.agentSummary !== tabSummary) {
            existing.agentSummary = tabSummary;
            summaryChanged = true;
          }
        }

        let agentRunningCache: boolean | null | undefined;
        const agentRunningNow = async (): Promise<boolean | null> => {
          if (agentRunningCache === undefined) {
            const host = tab.host;
            const readFrom = this.hookSessionSeq;
            agentRunningCache = await agentRunningIn(paneInfo, provider, host ? {
              answered: hostAnswered,
              proof: (want) => {
                // An inactive tab at its shell has nothing a proof could change: no ssh for it.
                if (existing.cliState === 'inactive' && SAFE_SHELLS.has(paneInfo!.command)) return false;
                const req = { tabId: tab.id, host, sessionName: tab.sessionName, want, key: remoteProofKey(tab.sessionName, paneInfo!, existing.lastResumeOrStartedAt) };
                const answer = this.remoteProofs.read(req);
                if (answer === null) proofRequests.push(req);
                return answer;
              },
            } : null, !host && paneUnread);
            current();
            if (!host && !paneUnread) this.noteProcessesRead(tab.id, existing, agentRunningCache !== null, now);
            // A settled answer that no agent runs, whatever the tab's state does next (#221 r1 (4), (5)).
            if (agentRunningCache === false) this.forgetHookSessionSeenGone(tab.id, readFrom);
          }
          return agentRunningCache;
        };
        const checkAgentRunning = async (): Promise<boolean> => (await agentRunningNow()) === true;

        // PMUX-REMOTE-RESILIENCE fix 3: a host that did not answer (an ssh timeout) cannot show that an agent
        // exited, so its inactive tab reads unknown, never inactive. Once the host answers, resolveUnknown
        // decides; an agent still absent goes back to inactive with no second nudge.
        if (existing.cliState === 'inactive' && tab.host && paneUnread && provider) {
          log.info({ tabId: tab.id, host: tab.host }, 'remote host not read: an inactive tab reads unknown until it answers');
          this.unreadInactive.set(tab.id, this.inactiveSince.get(tab.id) ?? null);
          this.applyCliState(tab.id, existing, 'unknown', { silent: true, nudge: null });
          this.persistToLayout(existing);
          this.broadcastUpdate(tab.id, existing);
          continue;
        }

        // PMUX-REMOTE-SEND: the probe read this remote agent as gone and an answered read now proves it in its
        // pane, with no event and no launch since. Nothing changed but the reading: the tab gets its state back.
        const probedGone = tab.host && !paneUnread ? this.probeInactive.get(tab.id) : undefined;
        if (probedGone && existing.cliState === 'inactive') {
          if (existing.eventSeq !== probedGone.seq || existing.lastResumeOrStartedAt !== probedGone.launch
              || now - probedGone.at > MISREAD_RESTORE_WINDOW_MS) {
            this.probeInactive.delete(tab.id);
          } else if ((await agentRunningNow()) === true) {
            current();
            log.info({ tabId: tab.id, host: tab.host, state: probedGone.prevState }, 'remote agent proven present again — inactive was a misread, state restored');
            this.restoreMisreadInactive(tab.id, existing, probedGone);
            continue;
          }
        }

        // A remote tab left unknown while its host was not read, or a local one left unknown while this host's pane
        // list was not read (#157 r1), is resolved once its pane reads again.
        if (existing.cliState === 'unknown' && !paneUnread && (tab.host || this.unreadLocalDeferred.has(tab.id))) {
          this.unreadLocalDeferred.delete(tab.id);
          this.resolveUnknown(tab.id).catch((err) => log.warn('resolveUnknown failed: %s', err));
        }

        // A tab whose pane is unread may be mid-turn: no timeout, idle or inactive transition acts on it. With the pane
        // read and only its processes unread, the check goes on from the transcript and the pane (#200 r1 (2)).
        if (existing.cliState === 'busy' && existing.lastEvent && now - existing.lastEvent.at > BUSY_STUCK_MS
            && ((await agentRunningNow()) !== null || (!tab.host && !paneUnread))) {
          if ((await agentRunningNow()) === false) {
            log.info({ tabId: tab.id }, 'busy stuck — agent process gone, forcing idle');
            this.applyCliState(tab.id, existing, 'idle', { silent: true });
            this.persistToLayout(existing);
            this.broadcastUpdate(tab.id, existing);
            continue;
          }
          // A registered job that died speaks first: its completion event, not a stall and not a reconcile (L49,
          // tab-peo88o; PMUX-STUCK-BUSY r2). Its report holds the tab off STALLED for BUSY_STUCK_MS (`jobEventAt`),
          // so the reconcile below waits for the tab's answer to it. As before, it is asked only before the stuck nudge.
          const deadJobSpoke = !this.stuckNudgedTabs.has(tab.id) && await this.reportDeadJobs(tab.id);
          current();
          // PMUX-STUCK-BUSY: outside the one-nudge latch, so a tab already nudged as stuck is still reconciled.
          const reconcile = deadJobSpoke ? { outcome: 'skipped' as const, stalled: undefined } : await this.reconcileIdlePrompt(tab.id, existing, now);
          current();
          if (reconcile.outcome === 'reconciled') continue;
          // A pane read still in flight (remote, or the confirming second read) holds the stuck nudge for the poll that reads it.
          if (!deadJobSpoke && reconcile.outcome !== 'pending' && !this.stuckNudgedTabs.has(tab.id)
              && (reconcile.stalled ?? await this.looksStalled(tab.id, existing, now))) {
            current();
            this.stuckNudgedTabs.set(tab.id, now);
            this.nudgeOrchestrator(tab.id, existing, 'stuck', waitsOnUnknownCount(existing) ? UNKNOWN_COUNT_STUCK_DETAIL : undefined).catch((err) => {
              log.warn(`stuck nudge failed: ${err instanceof Error ? err.message : err}`);
            });
          }
        }

        const hold = this.orphanHolds.get(tab.id);
        if (hold && existing.cliState === 'unknown') {
          const running = await agentRunningNow();
          current();
          const suspect = running === false ? await this.orphanSuspect(tab, existing, paneInfo, panesInfo, suspectScans) : null;
          current();
          // The agent is back in its pane, or the suspect is gone: the tab takes its state back and is judged below.
          if (running !== null && !suspect) {
            log.info({ tabId: tab.id, pid: hold.pid, running }, 'orphan hold released');
            this.orphanHolds.delete(tab.id);
            updateTabOrphanHold(tab.sessionName, null).catch(() => {});
            existing.cliState = hold.prevState;
            this.persistToLayout(existing);
            this.broadcastUpdate(tab.id, existing);
          }
        }

        if (provider && AGENT_GUARDED_STATES.has(existing.cliState)) {
          const stamp = existing.lastResumeOrStartedAt;
          const inGrace = stamp !== undefined && now - stamp < AGENT_LAUNCH_GRACE_MS;
          if (!inGrace) {
            const title = existing.paneTitle ?? '';
            const titleShellStyle = !!title && SHELL_TITLE_RE.test(title);
            if ((!title || titleShellStyle) && (await agentRunningNow()) === false) {
              const suspect = await this.orphanSuspect(tab, existing, paneInfo, panesInfo, suspectScans);
              current();
              if (suspect) {
                this.holdForOrphan(tab, existing, suspect);
                continue;
              }
              log.info({ tabId: tab.id, prevState: existing.cliState, host: tab.host }, 'agent process gone — transitioning to inactive');
              const prevState = existing.cliState;
              const prevReadyForReviewAt = existing.readyForReviewAt ?? null;
              this.applyCliState(tab.id, existing, 'inactive', {
                silent: true,
                ...(tab.host ? { nudge: { kind: 'inactive' as const, detail: remoteInactiveDetail(tab.host, ws.id, tab.id) } } : {}),
              });
              if (tab.host && MISREAD_RESTORABLE.has(prevState)) {
                this.probeInactive.set(tab.id, {
                  prevState, readyForReviewAt: prevReadyForReviewAt, seq: existing.eventSeq, launch: existing.lastResumeOrStartedAt, at: now,
                });
              }
              this.persistToLayout(existing);
              this.broadcastUpdate(tab.id, existing);
              continue;
            }
          }
        }

        if (existing.cliState === 'inactive' && existing.panelType === 'codex-cli' && provider) {
          const seq = existing.eventSeq;
          if (await this.checkCodexTuiReady(existing, checkAgentRunning)
              && this.stillInactiveAt(tab.id, existing, seq)) {
            current();
            hookLog.debug({ tabId: tab.id }, 'codex tui ready — synthetic session-start');
            this.updateTabFromHook(existing.tmuxSession, 'session-start');
            continue;
          }
        }

        if (existing.cliState !== 'inactive' && existing.cliState !== 'startup-prompt') {
          this.inactiveSeenAt.delete(tab.id);
        } else if (provider && existing.panelType && PANE_PROBE_PANELS.has(existing.panelType)) {
          const seq = existing.eventSeq;
          const probedState = existing.cliState;
          const reading = await this.checkAgentPaneReady(tab.id, existing, now, checkAgentRunning);
          current();
          if (reading === 'ready' && this.stillAt(tab.id, existing, probedState, seq)) {
            this.inactiveSeenAt.delete(tab.id);
            hookLog.info({ tabId: tab.id, panelType: existing.panelType }, 'readiness: pane-probe — synthetic session-start');
            this.updateTabFromHook(existing.tmuxSession, 'session-start');
            continue;
          }
          // PMUX-REMOTE-RESILIENCE fix 3: a remote tab that a hook bound to a session, inactive while
          // its agent runs (the probe reads only with the agent proven) and showing neither a composer nor a dialog,
          // is mid-turn. It is not inactive: unknown until its transcript or its next hook says what it is.
          if (reading === 'other' && tab.host && probedState === 'inactive' && existing.agentSessionId
              && this.stillAt(tab.id, existing, probedState, seq)) {
            log.info({ tabId: tab.id, host: tab.host }, 'remote tab inactive while its agent runs: unknown until its transcript or a hook says');
            this.inactiveSeenAt.delete(tab.id);
            this.applyCliState(tab.id, existing, 'unknown', { silent: true, nudge: null });
            this.persistToLayout(existing);
            this.broadcastUpdate(tab.id, existing);
            this.resolveUnknown(tab.id).catch((err) => log.warn('resolveUnknown failed: %s', err));
            continue;
          }
          if (reading !== 'ready' && reading !== 'unread' && this.stillAt(tab.id, existing, probedState, seq)
              && this.applyStartupPromptReading(tab.id, existing, reading, now)) {
            continue;
          }
        }

        if (terminalChanged || processChanged || processRetryNeeded || messageChanged || panelTypeChanged || summaryChanged || sessionBindingChanged) {
          this.broadcastUpdate(tab.id, existing);
        }
      }
    }

    current();
    // Not awaited: the next poll reads what these proofs and captures answer (vel-D61, vel-PMX-FU).
    if (proofRequests.length > 0) void this.remoteProofs.schedule(proofRequests);
    void this.remoteCaptures.flush();

    for (const tabId of tabsBeforePoll) {
      if (!knownTabIds.has(tabId) && this.tabs.has(tabId)) {
        this.remoteProofs.forget(tabId);
        this.remoteCaptures.forget(this.tabs.get(tabId)!.tmuxSession);
        this.stopJsonlWatch(tabId);
        this.tabs.delete(tabId);
        this.orchestrationPendingLaunches.delete(tabId);
        this.jobEventAt.delete(tabId);
        this.modelWatch.forget(tabId);
        this.codexLifecycleEpoch.delete(tabId);
        this.stuckNudgedTabs.delete(tabId);
        this.idleReconcileReadAt.delete(tabId);
        this.idleReconcileScreen.delete(tabId);
        this.workSignAt.delete(tabId);
        this.clearBackoffResume(tabId);
        this.outages.forget(tabId);
        this.transcriptFallbackLogged.delete(tabId);
        this.hookSessions.delete(tabId);
        this.forgetUnknownCount(tabId);
        this.inactiveSeenAt.delete(tabId);
        this.inactiveSince.delete(tabId);
        this.unreadInactive.delete(tabId);
        this.unreadLocalDeferred.delete(tabId);
        this.probeInactive.delete(tabId);
        this.orphanHolds.delete(tabId);
        this.pollBoundSessions.delete(tabId);
        this.sessionBindingEpoch.delete(tabId);
        this.processStartCache.delete(tabId);
        this.clearPendingKickoff(tabId);
        this.broadcastRemove(tabId);
      }
    }

    const newInterval = this.getPollingInterval();
    if (this.pollingTimer && newInterval !== this.currentInterval) {
      this.startPolling();
    }

    // A superseded poll stops between the steps too, not only inside the tab loop (vel-PMX-FU, D61 CONFIRM).
    current();
    await this.runWatchdogTimers(Date.now()).catch((err) => {
      log.warn(`watchdog timers failed: ${err instanceof Error ? err.message : err}`);
    });

    current();
    await this.runOrchestratorKeeper().catch((err) => {
      log.warn(`orchestrator keeper failed: ${err instanceof Error ? err.message : err}`);
    });
    // Not awaited: a remote host's scan takes seconds, and the list kills nothing. Only a started server sweeps.
    if (this.initialized) void this.runOrphanSweep(Date.now());

    current();
    await getLivenessManager().tick((event) => {
      this.handleLivenessEvent(event).catch((err) => {
        log.warn(`liveness event handling failed: ${err instanceof Error ? err.message : err}`);
      });
    }).catch((err) => {
      log.warn(`liveness tick failed: ${err instanceof Error ? err.message : err}`);
    });

    current();
    await getLeaseSweeper().sweep().catch((err) => {
      log.warn(`lease sweep failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  /**
   * A WAITING worker sits at an empty composer: its turn ended on a stop from
   * the current process and only its background work runs. `tab send` may
   * paste into it (ADR-0018, architect ruling A′). Only while that stop is
   * still the latest event, and no agent launch has happened since it — a
   * relaunched TUI is booting, the race ADR-0008's composer gate exists for.
   */
  isWaitingAtPrompt(tabId: string): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.cliState !== 'busy') return false;
    const stop = entry.lastEvent;
    if (!stop || !waitingOnStop(entry)) return false;
    return (entry.lastResumeOrStartedAt ?? 0) < stop.at;
  }

  /**
   * The tab sits at its prompt (ADR-0035): an agent idle or ready for review, or busy only because its
   * ended turn waits on its own background work; not halted by a usage limit, not being closed. The
   * state half of the inbox's readiness: a digest is never typed mid-turn.
   */
  isAtPrompt(tabId: string): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry || !isAgentPanelType(entry.panelType) || this.isRetired(tabId) || this.isHaltedByUsageLimit(tabId)) return false;
    return entry.cliState === 'idle' || entry.cliState === 'ready-for-review' || this.isWaitingAtPrompt(tabId);
  }

  /** Agent tabs whose agent runs, of one workspace or (null) of all: who a changed standing order reaches (ADR-0041). */
  liveAgentTabs(workspaceId: string | null): Array<{ workspaceId: string; tabId: string }> {
    const live: Array<{ workspaceId: string; tabId: string }> = [];
    for (const [tabId, entry] of this.tabs) {
      if (!isAgentPanelType(entry.panelType) || this.isRetired(tabId) || entry.cliState === 'inactive') continue;
      if (workspaceId !== null && entry.workspaceId !== workspaceId) continue;
      live.push({ workspaceId: entry.workspaceId, tabId });
    }
    return live;
  }

  /** A closed tab's held events will never be typed (ADR-0035; review F12). */
  retireTabEvents(workspaceId: string, tabId: string): void {
    this.tabEvents.retire(workspaceId, tabId);
  }

  /** Prompt stalls: one screen reading of a tab from an inbox delivery attempt (G2), to the held-input watch. */
  observeHeldComposer(seat: IHeldSeat, reading: THeldReading): void {
    this.heldInput.observeComposer(seat.tabName ? seat : { ...seat, tabName: this.tabs.get(seat.tabId)?.tabName || null }, reading);
  }

  /** Prompt stalls (B2): lines the inbox's boot pass held, typed before the stop and maybe not sent, by tab. */
  noteUncertainDeliveries(items: readonly { id: string; targetTabId: string }[]): void {
    const byTab = new Map<string, string[]>();
    for (const item of items) byTab.set(item.targetTabId, [...(byTab.get(item.targetTabId) ?? []), item.id]);
    for (const [tabId, ids] of byTab) this.heldInput.noteUncertain(tabId, ids);
  }

  /**
   * Whether a held-input line may be typed into `tabId`, by its state: idle or ready-for-review, or a busy Claude tab
   * (Claude queues text typed while it works and reads it after the next tool call, ADR-0050 RS-1). Never a tab that
   * waits for input or shows a permission prompt. Sync: the dispatcher checks it again just before the paste.
   */
  private heldInputStateReady(tabId: string): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.permissionRequest) return false;
    return entry.cliState === 'idle' || entry.cliState === 'ready-for-review' || (entry.cliState === 'busy' && entry.panelType === 'claude-code');
  }

  /**
   * The target's screen, read inside its dispatch lock (#232 r1 (1)): an empty composer, with no option list and no typed
   * text. An urgent paste types and presses Enter with no screen check, and an Enter at a dialog could choose one of its
   * options. One pane read at the pane's own size: never resized (#232 r1 (2)). A target gets at most one line a tick
   * (r1 (3)), so at most one read a tick, shared by every seat in that line.
   */
  private async heldInputScreenReady(tabId: string): Promise<boolean> {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    const screen = await capturePaneContent(entry.tmuxSession, { escapes: true }).catch(() => null);
    return readComposerScreen(entry.panelType, screen).ok;
  }

  /** The seat's lead for a held-input line: the turn-end escalation target (ADR-0018), with its name. */
  private async heldInputLead(seat: IHeldSeat): Promise<IHeldTarget | null> {
    const entry = this.tabs.get(seat.tabId);
    const ws = entry ? await getWorkspaceByIdCached(seat.workspaceId) : null;
    const target = entry && ws ? this.escalationTarget(seat.tabId, entry, ws) : null;
    return target ? { workspaceId: seat.workspaceId, tabId: target, tabName: this.tabs.get(target)?.tabName || null } : null;
  }

  /**
   * The selected Scrum Master for a held-input line past the lead (lead ruling 3): the human-saved selection, when it
   * names the seat's workspace and its tab is a live agent tab, not halted, other than the seat. Null: the owner's push.
   */
  private async heldInputScrumMaster(seat: IHeldSeat): Promise<IHeldTarget | null> {
    const snapshot = (await import('@/lib/scrum-master-access')).currentScrumMasterSelection();
    if (!snapshot) return null;
    const { managerWorkspaceId, managerTabId, workspaceIds } = snapshot.selection;
    // The selection covers the workspaces it names (#232 r1 nit: its own workspace only when it names it too).
    if (!workspaceIds.includes(seat.workspaceId)) return null;
    const entry = this.tabs.get(managerTabId);
    // A halted Scrum Master counts as gone, as a halted lead does (escalationTarget).
    if (managerTabId === seat.tabId || !entry || entry.workspaceId !== managerWorkspaceId || !isAgentPanelType(entry.panelType)
      || entry.cliState === 'inactive' || this.isHaltedByUsageLimit(managerTabId)) return null;
    return { workspaceId: managerWorkspaceId, tabId: managerTabId, tabName: entry.tabName || null };
  }

  /**
   * Prompt stalls: each poll gives every agent tab's state to the held-input watch, reads the pane of a tab that is not
   * busy at most once per HELD_INPUT_SCAN_MS (B1; typed text is never read into a line), then lets the watch send what
   * is due. Never awaited by the poll; one pass at a time. A remote pane comes from the batched capture, so a remote tab
   * is read one poll after it is asked for.
   */
  private async heldInputPass(now: number): Promise<void> {
    if (this.heldInputPassRunning) return;
    this.heldInputPassRunning = true;
    try {
      // The tabs of the first pass after the boot, set before any reading of this pass.
      this.heldInputBootTabs ??= new Set([...this.tabs].filter(([, entry]) => isAgentPanelType(entry.panelType)).map(([tabId]) => tabId));
      const live = new Set<string>();
      const due: [string, ITabStatusEntry][] = [];
      for (const [tabId, entry] of this.tabs) {
        if (!isAgentPanelType(entry.panelType)) continue;
        live.add(tabId);
        this.heldInput.observeState({ workspaceId: entry.workspaceId, tabId, tabName: entry.tabName || null }, stateReadingOf(entry));
        const last = this.heldInputScanAt.get(tabId);
        if (HELD_INPUT_SCAN_STATES.has(entry.cliState) && (last === undefined || now - last >= HELD_INPUT_SCAN_MS)) due.push([tabId, entry]);
      }
      for (const tabId of [...this.heldInputScanAt.keys()]) if (!live.has(tabId)) this.heldInputScanAt.delete(tabId);
      this.heldInput.forgetAllBut(live);
      let reads = 0;
      for (const [tabId, entry] of due) {
        const content = entry.host ? this.takeRemoteCapture(entry.host, entry.tmuxSession) : await capturePaneContent(entry.tmuxSession, { escapes: true });
        if (content === undefined) continue;
        this.heldInputScanAt.set(tabId, now);
        reads += 1;
        // A tab that started working while its pane was read says nothing: a busy tab is not held.
        if (!HELD_INPUT_SCAN_STATES.has(entry.cliState)) continue;
        const reading = scanReadingOf(entry.panelType, content);
        if (reading) this.heldInput.observeComposer({ workspaceId: entry.workspaceId, tabId, tabName: entry.tabName || null }, reading);
      }
      if (reads > 0) log.debug({ reads, due: due.length }, 'held-input scan: pane reads this pass');
      await this.heldInput.tick();
    } catch (err) {
      log.warn(`held-input pass failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.heldInputPassRunning = false;
    }
  }

  /** Zero-token read of currently stalled subagents tracked for `tabId`. */
  getStalledSubagents(tabId: string): readonly IStalledSubagent[] {
    return this.subagentStall.stalledForTab(tabId);
  }

  /**
   * Subagent stalls: checks live local Claude tabs at most once per `SUBAGENT_STALL_SCAN_MS` (2 min) for open async
   * subagents or local workflow steps that went silent mid-turn past `watchdog.subagent-stall-minutes` (default 15,
   * `0`/`off` disables). Reports each stalled `(agentId, anchorKey)` episode AT MOST ONCE via `class: 'digest'` so it
   * never interrupts active turns or causes repeated context-reloading pings.
   */
  private async subagentStallPass(now: number): Promise<void> {
    if (this.subagentStallPassRunning) return;
    this.subagentStallPassRunning = true;
    try {
      let fleet: Awaited<ReturnType<typeof readFleetConfig>> | null = null;
      try {
        fleet = await readFleetConfig();
      } catch {
        fleet = null;
      }
      const rawThreshold = fleet ? valueOf(fleet, SUBAGENT_STALL_CONFIG_KEY)?.value : null;
      const thresholdMs = parseSubagentStallMinutes(rawThreshold) ?? SUBAGENT_STALL_DEFAULT_MS;
      if (thresholdMs === 0) {
        this.subagentStall.clear();
        return;
      }

      const live = new Set<string>();
      const due: [string, ITabStatusEntry][] = [];
      for (const [tabId, entry] of this.tabs) {
        if (runtimeProviderId(entry.agentProviderId, entry.panelType) !== 'claude') continue;
        live.add(tabId);
        if (
          this.isRetired(tabId)
          || entry.cliState === 'inactive'
          || !entry.jsonlPath
          || entry.host
          || this.isHaltedByUsageLimit(tabId)
        ) {
          continue;
        }
        const last = this.subagentStallScanAt.get(tabId);
        if (last === undefined || now - last >= SUBAGENT_STALL_SCAN_MS) due.push([tabId, entry]);
      }

      for (const tabId of [...this.subagentStallScanAt.keys()]) {
        if (!live.has(tabId)) this.subagentStallScanAt.delete(tabId);
      }
      this.subagentStall.forgetAllBut(live);

      for (const [tabId, entry] of due) {
        this.subagentStallScanAt.set(tabId, now);
        const jsonlPath = entry.jsonlPath;
        if (!jsonlPath) continue;
        try {
          const since = await this.agentProcessStartedAt(tabId, entry);
          const ledger = await readBackgroundLedger(jsonlPath, since);
          const stalled = await inspectStalledSubagents(jsonlPath, ledger, now, { since, thresholdMs });
          const alert = this.subagentStall.observeTab(
            { workspaceId: entry.workspaceId, tabId, tabName: entry.tabName || null },
            stalled,
          );
          if (!alert) continue;
          log.warn(
            {
              workspaceId: entry.workspaceId,
              tabId,
              count: alert.stalled.length,
              agents: alert.stalled.map((s) => s.agentId),
            },
            'stalled subagent(s) detected; routing one-shot digest alert',
          );
          await this.tabEvents.route({
            workspaceId: entry.workspaceId,
            tabId,
            kind: 'subagent-stalled',
            text: alert.text,
            class: classifyWake('subagent-stalled'),
          });
        } catch (err) {
          log.debug(
            { tabId, err: err instanceof Error ? err.message : String(err) },
            'subagent stall scan skipped for tab',
          );
        }
      }
    } catch (err) {
      log.warn(`subagent-stall pass failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.subagentStallPassRunning = false;
    }
  }

  /** Route one event to a tab by its class (ADR-0035): urgent typed now, digest held, log recorded. */
  routeTabEvent(event: ITabEventRoute): Promise<ITabEventRouteResult> {
    return this.tabEvents.route(event);
  }

  getTabAgentState(tabId: string): ITabAgentState | null {
    const entry = this.tabs.get(tabId);
    return entry ? { cliState: entry.cliState, isAgent: isAgentPanelType(entry.panelType) } : null;
  }

  /**
   * Report the tab's dead registered jobs before its stall is judged. True when
   * one was reported now or is dead and not yet reportable (its exit file is in
   * its grace): either way the stall check waits for a later pass.
   */
  private async reportDeadJobs(tabId: string): Promise<boolean> {
    try {
      const { reported, pendingDead } = await getLivenessManager().reconcileJobs(tabId, (event) => {
        this.handleLivenessEvent(event).catch((err) => {
          log.warn(`liveness event handling failed: ${err instanceof Error ? err.message : err}`);
        });
      });
      return reported + pendingDead > 0;
    } catch (err) {
      hookLog.debug({ tabId, err: String(err) }, 'registered job reconcile failed');
      return false;
    }
  }

  // Milestone watchers are silent during both success-in-progress and total
  // failure; these events are the freshness watcher that tells them apart.
  private async handleLivenessEvent(event: TLivenessEvent): Promise<void> {
    const src = 'probe' in event ? event.probe : event.job;
    // An unreachable host is no news from the job itself: the stall check must not wait on it.
    if ('job' in event && event.kind !== 'bg-host-unreachable') this.jobEventAt.set(src.tabId, Date.now());
    // The close reaps the tab's registered jobs: their exit is the close, not a failure (L38).
    if (this.isRetired(src.tabId)) {
      log.info({ tabId: src.tabId, kind: event.kind }, 'liveness event dropped: its tab is being closed');
      return;
    }
    const entry = this.tabs.get(src.tabId);
    const tabName = entry?.tabName ?? '';

    if (event.kind === 'bg-host-unreachable') {
      await this.reportUnreachableJobHost(event, tabName, entry);
      return;
    }

    let kind: TOrchestrationNudgeKind;
    let detail: string;
    if (event.kind === 'stalled') {
      kind = 'stalled';
      detail = `probe "${event.probe.label}" reports no progress for ~${Math.round(event.ageS / 60)} min (threshold ${Math.round(event.probe.stalenessThresholdS / 60)} min)`;
    } else if (event.kind === 'probe-failed') {
      kind = 'probe-failed';
      detail = `probe "${event.probe.label}" failed ${event.failures}x in a row — last error: ${event.error}`;
    } else {
      kind = event.kind;
      const label = event.job.label ? `"${event.job.label}" ` : '';
      const code = 'exitCode' in event ? `code ${event.exitCode}` : 'unknown exit code';
      detail = `${label}pid ${event.job.pid} exited with ${code}${event.stderrTail ? `; stderr tail:\n${event.stderrTail}` : ''}`;
    }

    const episode = 'job' in event
      ? `pid:${event.job.pid}`
      : event.kind === 'stalled' ? `probe:${event.probe.label}:age:${event.ageS}` : `probe:${event.probe.label}:failures:${event.failures}`;
    const delivered = await this.nudgeLiveness(src.workspaceId, src.tabId, tabName, kind, detail, 'job' in event ? event.job.notify : undefined, episode);

    if (event.kind === 'bg-completed') return;
    // A `--notify self` job whose known failure reached the tab that registered it is that tab's to
    // act on (a red gate in a TDD loop): it escalates through its own turn-end marker (ADR-0018) to a
    // live agent that also gets its `stuck` nudge if it hangs. Paging the human for each one would bury
    // the page that matters (story 34, consult ruling A) — but only when the tab can carry it on.
    if (event.kind === 'bg-failed' && event.job.notify === 'self' && delivered && await this.carriesSelfFailure(src.tabId, entry)) {
      // The wake starts a new episode: re-arm the once-per-wait stuck nudge, which this skip relies
      // on if the woken tab hangs (story 34 CONFIRM).
      this.stuckNudgedTabs.delete(src.tabId);
      return;
    }

    // Registering a probe or pid is an explicit opt-in to being watched, so a firing reaches the human
    // too (push), regardless of alert policy — an escalation that only lands in a log is not an
    // escalation. The one exception is above: a self-notified failure its own tab received and can
    // carry on. A job that vanished (`bg-exited-unknown`), a stall, a failing probe, an
    // orchestrator-notified job and any self-notice that was NOT delivered (e.g. a tab halted by a
    // usage limit) or reached a tab that cannot carry it on still page.
    const ws = await getWorkspaceByIdCached(src.workspaceId);
    await this.dispatchAlert({
      kind: event.kind === 'bg-exited-unknown' ? 'bg-job-unknown' : 'job' in event ? 'bg-job-died' : 'work-stalled',
      tabId: src.tabId,
      workspace: ws,
      workspaceId: src.workspaceId,
      tabName,
      providerId: toAlertProvider(entry?.agentProviderId),
      agentSessionId: entry?.agentSessionId,
      detail,
    });
  }

  /**
   * A remote job whose host failed the bounded probes (D63): its state is unknown, so it is never
   * reported as an exit. A local job whose pid is gone, and whose files this host's agent side could
   * not read in REMOTE_JOB_UNREACHABLE_BOUND ticks (#217 r1 (2)): its result is unknown (r2 (3)).
   * Either job stays watched. The notice goes to the reportsTo tab or the orchestrator even for
   * `--notify self`, since the registering tab runs on the host that does not answer, and it pages.
   */
  private async reportUnreachableJobHost(
    event: Extract<TLivenessEvent, { kind: 'bg-host-unreachable' }>,
    tabName: string,
    entry: ITabStatusEntry | undefined,
  ): Promise<void> {
    const { job, host, failures, error } = event;
    const label = job.label ? `"${job.label}" ` : '';
    const detail = job.host
      ? `${label}pid ${job.pid} on ${host}: the host did not answer ${failures} probes in a row (last: ${error}); the job's state is unknown. It is NOT known to have exited and stays watched: its real exit is reported when the host answers`
      : `${label}pid ${job.pid} on this host is gone, and its result is unknown: ${host} could not read its files ${failures} times in a row (last: ${error}). It stays watched: its result is reported when a read runs`;
    await this.nudgeLiveness(job.workspaceId, job.tabId, tabName, 'bg-host-unreachable', detail, undefined, `pid:${job.pid}:unreachable`);
    const ws = await getWorkspaceByIdCached(job.workspaceId);
    await this.dispatchAlert({
      kind: 'bg-host-unreachable',
      tabId: job.tabId,
      workspace: ws,
      workspaceId: job.workspaceId,
      tabName,
      providerId: toAlertProvider(entry?.agentProviderId),
      agentSessionId: entry?.agentSessionId,
      detail,
    });
  }

  /**
   * Whether a tab that received its own job's failure can carry it on without a page (story 34
   * reviews r1, r2): the tab is a live agent — a shell would run the notice and an exited agent never
   * reads it, though tmux accepts the keys for both — and so is its escalation target, which gets
   * both its turn-end marker and its `stuck` nudge. The alert policy is no substitute: the human's
   * stall alert runs only for an idle orchestrator, so a woken tab that hung would reach no one.
   */
  private async carriesSelfFailure(tabId: string, entry: ITabStatusEntry | undefined): Promise<boolean> {
    const liveAgent = (e: ITabStatusEntry | undefined): e is ITabStatusEntry =>
      !!e && isAgentPanelType(e.panelType) && e.cliState !== 'inactive' && e.cliState !== 'unknown';
    if (!liveAgent(entry)) return false;
    const ws = await getWorkspaceByIdCached(entry.workspaceId);
    const target = ws ? this.escalationTarget(tabId, entry, ws) : null;
    const targetEntry = target ? this.tabs.get(target) : undefined;
    // An orchestrator id is stored as given; one naming another workspace's tab would drop the
    // escalation (the dispatcher looks only in this workspace) — review r3.
    return liveAgent(targetEntry) && targetEntry.workspaceId === entry.workspaceId;
  }

  /**
   * Where a tab's turn-end escalation goes (ADR-0018): its live `reportsTo`, else the enabled
   * orchestrator when that is another tab. A target halted by a usage limit would have the nudge
   * withheld and dropped, so it counts as no target and an escalation falls back to the human
   * (story 26 review r2).
   */
  private escalationTarget(tabId: string, entry: ITabStatusEntry, ws: IWorkspace): string | null {
    const orch = ws.orchestration;
    const target = this.liveReportsTo(tabId, entry)
      ?? (orch?.enabled && orch.orchestratorTabId && orch.orchestratorTabId !== tabId ? orch.orchestratorTabId : null);
    return target && !this.isHaltedByUsageLimit(target) ? target : null;
  }

  /** The tab's `reportsTo` while that tab is live in the same workspace (ADR-0018). */
  private liveReportsTo(tabId: string, entry: ITabStatusEntry | undefined): string | null {
    const target = entry?.reportsTo;
    if (!target || target === tabId) return null;
    const targetEntry = this.tabs.get(target);
    return targetEntry && targetEntry.workspaceId === entry.workspaceId && isAgentPanelType(targetEntry.panelType)
      ? target
      : null;
  }

  // Unlike nudgeOrchestrator this may target the registering tab itself: when
  // the workspace has no orchestrator (or the orchestrator IS the registrant),
  // the tab whose work died is the actor that must wake up. `notify: 'self'`
  // asks for exactly that, so a worker wakes on its own gate.
  private async nudgeLiveness(
    workspaceId: string,
    tabId: string,
    tabName: string,
    kind: TOrchestrationNudgeKind,
    detail: string,
    notify: TBackgroundJobNotify | undefined,
    /** What triggered it (a job's pid, a probe's reading), for the duplicate filter. */
    episode: string,
  ): Promise<boolean> {
    const now = Date.now();
    // Sources deduplicate their own episodes. Debouncing by tab/kind here
    // drops independent jobs that finish on the same tab close together.

    const ws = await getWorkspaceByIdCached(workspaceId);
    const orch = ws?.orchestration;
    const targetTabId = notify === 'self'
      ? tabId
      : this.liveReportsTo(tabId, this.tabs.get(tabId))
        ?? (orch?.enabled && orch.orchestratorTabId ? orch.orchestratorTabId : tabId);
    if (!this.admitNudge(tabId, targetTabId, kind, episode, now)) return true;
    const message = buildNudgeMessage(kind, tabId, tabName, workspaceId, detail);
    // A job's report to the tab that registered it is what that tab waits on (consult ruling 1).
    const nudge = await this.sendNudge(workspaceId, targetTabId, tabId, tabName, kind, message, { toWaitingTab: targetTabId === tabId });
    log.info({ tabId, kind, targetTabId, delivered: nudge.delivered, wakeClass: nudge.wakeClass }, 'liveness nudge');
    return nudge.delivered;
  }

  /**
   * A hold the layout kept across a restart: the tab stays `unknown` with its launch stamp, so `resolveUnknown` does
   * not read the absent agent as idle and the poll judges the suspect again. A hold beside any other state is stale.
   */
  private restoreOrphanHold(tab: ITab, entry: ITabStatusEntry): void {
    const hold = tab.orphanHold;
    if (!hold) return;
    if (entry.cliState !== 'unknown') {
      updateTabOrphanHold(tab.sessionName, null).catch(() => {});
      return;
    }
    this.orphanHolds.set(tab.id, { pid: hold.pid, prevState: hold.prevState });
    entry.lastResumeOrStartedAt ??= hold.launchedAt;
  }

  /**
   * The orphan liveness guard: before a tab whose agent reads as gone turns inactive, the unmarked agent on its host
   * that it answers `unknown` for (`suspectForTab`), or null for `absent`. A host that cannot be scanned is absent,
   * as before. No scan runs for a tab without a launch stamp or a cwd: no suspect could match it.
   */
  private async orphanSuspect(
    tab: ITab,
    entry: ITabStatusEntry,
    paneInfo: IPaneInfo | undefined,
    panes: Map<string, IPaneInfo>,
    scans: Map<string, Promise<IOrphanSuspect[] | null>>,
  ): Promise<IOrphanSuspect | null> {
    const cwd = paneInfo?.path || tab.cwd || null;
    if (entry.lastResumeOrStartedAt === undefined || !cwd) return null;
    const host = tab.host ?? null;
    const key = host ?? '';
    if (!scans.has(key)) scans.set(key, findOrphanSuspects(host));
    const suspects = await scans.get(key)!;
    if (!suspects || suspects.length === 0) return null;
    const peers: ISuspectPeer[] = [];
    for (const [tabId, other] of this.tabs) {
      if ((other.host ?? null) !== host || !isAgentPanelType(other.panelType)) continue;
      const otherCwd = tabId === tab.id ? cwd : panes.get(other.tmuxSession)?.path || null;
      peers.push({ tabId, sessionName: other.tmuxSession, cwd: otherCwd, launchedAt: other.lastResumeOrStartedAt ?? null });
    }
    return suspectForTab(tab.id, peers, suspects);
  }

  /** `unknown`, not `inactive`: nothing restarts the tab, and its orchestrator hears once which pid holds it. */
  private holdForOrphan(tab: ITab, entry: ITabStatusEntry, suspect: IOrphanSuspect): void {
    const prevState = entry.cliState;
    log.info({ tabId: tab.id, host: tab.host, pid: suspect.pid }, 'agent gone from its pane, but an unmarked agent may be its own — unknown, not inactive');
    this.applyCliState(tab.id, entry, 'unknown', { silent: true, nudge: null });
    this.orphanHolds.set(tab.id, { pid: suspect.pid, prevState });
    this.persistToLayout(entry);
    if (entry.lastResumeOrStartedAt !== undefined) {
      updateTabOrphanHold(entry.tmuxSession, { pid: suspect.pid, prevState, launchedAt: entry.lastResumeOrStartedAt })
        .catch((err) => log.warn(`orphan hold not persisted for ${tab.id}: ${err instanceof Error ? err.message : err}`));
    }
    this.broadcastUpdate(tab.id, entry);
    const where = tab.host ? `on ${tab.host}` : 'on this host';
    const detail = `its agent is not in its pane, but pid ${suspect.pid} (${suspect.comm || 'unknown'}) ${where}, an agent with no tab marker, `
      + `started after the tab's last launch in the tab's cwd${suspect.heldBy ? ` inside its own pane (${suspect.heldBy})` : ', and no other pane holds it'}. `
      + `See it with: purplemux tab orphans --host ${tab.host ?? 'local'}`;
    this.nudgeOrchestrator(tab.id, entry, 'orphan-suspect', detail, `orphan:${suspect.pid}`).catch((err) => {
      log.warn(`orphan suspect nudge failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  /**
   * The hourly orphan list (never a kill): a non-empty list sends each workspace orchestrator one line naming what
   * is its own (a duplicate agent of its tab, a session named for its workspace) and what belongs to no workspace.
   */
  private async runOrphanSweep(now: number): Promise<void> {
    if (this.orphanSweepRunning || now < this.orphanSweepDueAt) return;
    this.orphanSweepRunning = true;
    this.orphanSweepDueAt = now + ORPHAN_SWEEP_INTERVAL_MS;
    try {
      const hosts = await listOrphanEntries();
      await this.reportOrphanSweep(hosts);
    } catch (err) {
      log.warn(`orphan sweep failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.orphanSweepRunning = false;
    }
  }

  private async reportOrphanSweep(hosts: readonly IOrphanHostEntries[]): Promise<void> {
    const total = hosts.reduce((n, h) => n + h.entries.length, 0);
    log.info({ total, hosts: hosts.map((h) => ({ host: h.host, status: h.status, orphans: h.entries.length })) }, 'orphan sweep');
    if (total === 0) return;
    const workspaceData = await getWorkspacesCached();
    for (const ws of workspaceData?.workspaces ?? []) {
      const orch = ws.orchestration;
      if (!orch?.enabled || !orch.orchestratorTabId) continue;
      const entry = this.tabs.get(orch.orchestratorTabId);
      if (!entry) continue;
      const detail = orphanSweepDetail(hosts, ws.id);
      if (!detail) continue;
      const message = buildNudgeMessage('orphan-sweep', orch.orchestratorTabId, entry.tabName, ws.id, detail);
      await this.sendNudge(ws.id, orch.orchestratorTabId, orch.orchestratorTabId, entry.tabName, 'orphan-sweep', message, {});
    }
  }

  // 워커는 상태 전환 훅이 깨워주지만, 워커가 하나도 없을 때 orchestrator가
  // idle로 잠들면 아무것도 깨우지 못한다 — 그 유일한 사각을 keeper가 메운다.
  private async runOrchestratorKeeper(): Promise<void> {
    await this.runOrchestratorPresence().catch((err) => {
      log.warn(`orchestrator presence refresh failed: ${err instanceof Error ? err.message : err}`);
    });
    const workspaceData = await getWorkspacesCached();
    if (!workspaceData) return;
    const workspaces = workspaceData.workspaces;
    const now = Date.now();
    for (const ws of workspaces) {
      const orch = ws.orchestration;
      if (!orch?.enabled || !orch.orchestratorTabId) {
        this.orchKeeper.delete(ws.id);
        continue;
      }
      const entry = this.tabs.get(orch.orchestratorTabId);
      const workersActive = [...this.tabs.entries()].some(([id, t]) =>
        id !== orch.orchestratorTabId && t.workspaceId === ws.id
        && isAgentPanelType(t.panelType)
        && (t.cliState === 'busy' || t.cliState === 'needs-input' || t.cliState === 'ready-for-review'));
      if (this.standups.get(ws.id)?.state === 'awaiting-human') { this.orchKeeper.delete(ws.id); continue; }
      if (!entry) { this.orchKeeper.delete(ws.id); continue; }

      const state = this.orchKeeper.get(ws.id) ?? { idleSince: null, beats: 0, lastBeatAt: 0, stallAlerted: false };

      // busy = working; needs-input = waiting on the HUMAN (the alert already fired) — do not nag.
      if (entry.cliState === 'busy' || entry.cliState === 'needs-input' || workersActive) {
        this.orchKeeper.set(ws.id, { idleSince: null, beats: 0, lastBeatAt: 0, stallAlerted: false });
        continue;
      }
      if (entry.cliState !== 'idle' && entry.cliState !== 'ready-for-review') continue;
      // A usage-limit halt is not a stall: no heartbeat is typed and none is counted.
      if (this.isHaltedByUsageLimit(orch.orchestratorTabId)) continue;

      let watchedWorkActive = false;
      const livenessManager = getLivenessManager();
      for (const [tabId, tab] of this.tabs) {
        if (tab.workspaceId !== ws.id) continue;
        const { backgroundJobs } = await livenessManager.statusForTab(tabId);
        if (backgroundJobs.some(jobHoldsWork)) {
          watchedWorkActive = true;
          break;
        }
      }
      if (watchedWorkActive) {
        this.orchKeeper.set(ws.id, { idleSince: null, beats: 0, lastBeatAt: 0, stallAlerted: false });
        continue;
      }

      // A parked coordinator (ADR-0049 §5): its last turn ended CHECKPOINTED: and its workspace holds nothing that
      // will need it. No heartbeat, no stall alert; the episode starts over when it is no longer parked.
      const checkpointed = checkpointedAtStop(entry);
      if (checkpointed && await this.coordinatorHoldsNothing(ws.id, orch.orchestratorTabId, entry)) {
        this.orchKeeper.set(ws.id, { idleSince: null, beats: 0, lastBeatAt: 0, stallAlerted: false });
        continue;
      }

      if (state.idleSince === null) {
        this.orchKeeper.set(ws.id, { ...state, idleSince: now });
        continue;
      }
      // F6 ruling 6: a turn the polls never saw busy (a 20 s turn between two 60 s polls) still ends the idle episode.
      // Without this, beats 2 and 3 are `log` rows nobody reads and beat 3 sends the owner a false stall alert.
      // A CHECKPOINTED: answer to a beat does not (ADR-0049 §5): it holds work it does not do, so the beats go on to
      // the owner's alert instead of starting over every window (16 Nov: one beat each ~11 min, for good).
      const turnAt = orchestratorTurnAt(entry);
      if (turnAt !== null && turnAt > Math.max(state.idleSince, state.lastBeatAt) && !(checkpointed && state.beats > 0)) {
        this.orchKeeper.set(ws.id, { idleSince: turnAt, beats: 0, lastBeatAt: 0, stallAlerted: false });
        continue;
      }
      if (now - state.idleSince < ORCH_IDLE_HEARTBEAT_MS || now - state.lastBeatAt < ORCH_IDLE_HEARTBEAT_MS) continue;
      if (state.beats >= ORCH_MAX_HEARTBEATS) continue;

      const idleMinutes = Math.round((now - state.idleSince) / 60_000);
      const message = buildHeartbeatMessage(idleMinutes, ws.id);
      const beats = state.beats + 1;
      const { delivered } = await this.sendNudge(ws.id, orch.orchestratorTabId, orch.orchestratorTabId, entry.tabName, 'heartbeat', message, { beat: beats });
      // Last heartbeat of the episode: the orchestrator slept through every
      // nudge purplemux can send, so the human is the only one left to ask.
      const stalled = isStallEpisodeEnd(beats, ORCH_MAX_HEARTBEATS, state.stallAlerted);
      const anyDelivered = state.delivered === true || delivered;
      this.orchKeeper.set(ws.id, { ...state, beats, lastBeatAt: now, stallAlerted: state.stallAlerted || stalled, delivered: anyDelivered });
      if (stalled) {
        // A remote coordinator none of whose beats was typed: say so, rather than "slept through" (ADR-0049, follow-up b).
        const undeliveredHost = entry.host && !anyDelivered ? entry.host : null;
        void this.dispatchStallAlert(ws, entry, orch.orchestratorTabId, idleMinutes, undeliveredHost).catch((err) => {
          log.warn(`orchestrator stall alert failed: ${err instanceof Error ? err.message : err}`);
        });
      }
      log.info({ workspaceId: ws.id, beats, delivered }, 'orchestrator heartbeat');
    }
  }

  /**
   * Mission Control discovery's `alive` for a remote agent tab (ADR-0049 §6): the poll's own rule (`agentRunningIn`)
   * over the pane scan discovery already read, without any ssh of its own. The provider in the foreground is alive;
   * else only a kept `present` proof under the pane's current key, read without consuming it. Anything else is not
   * alive. Cached CLI state is never evidence (ADR-0021).
   */
  async remoteAgentAlive(tab: ITab, paneInfo: IPaneInfo | undefined): Promise<boolean> {
    const host = tab.host;
    if (!host) return false;
    const launchedAt = this.tabs.get(tab.id)?.lastResumeOrStartedAt;
    return (await agentRunningIn(paneInfo, getProviderByPanelType(tab.panelType), {
      answered: false,
      proof: (want) => this.remoteProofs.peek({ tabId: tab.id, host, sessionName: tab.sessionName, want, key: remoteProofKey(tab.sessionName, paneInfo!, launchedAt) }),
    })) === true;
  }

  /**
   * Whether a CHECKPOINTED: coordinator's workspace holds nothing that will need it (ADR-0049 §5): no lease of the
   * workspace (but the reservation kinds), no watch of the workspace, and no urgent event for the coordinator that
   * was not typed. The caller has already ruled out busy workers and live registered jobs. Any unreadable source is
   * "holds something": the heartbeat goes on as before.
   */
  private async coordinatorHoldsNothing(workspaceId: string, tabId: string, entry: ITabStatusEntry): Promise<boolean> {
    try {
      const leases = await readLeaseEvidence();
      if (!leases.known) return false;
      if (leases.leases.some((lease) => lease.holder.workspaceId === workspaceId && !PARK_IGNORED_LEASE_KINDS.has(lease.kind))) return false;
      if ((await readWatches()).watches.some((watch) => watch.workspaceId === workspaceId)) return false;
      const since = Math.min(entry.turnEnd?.at ?? Date.now(), Date.now()) - PARK_UNDELIVERED_WINDOW_MS;
      return this.tabEvents.undeliveredUrgent(workspaceId, tabId, since) === 0;
    } catch (err) {
      log.debug({ workspaceId, tabId, err: err instanceof Error ? err.message : String(err) }, 'park evidence unreadable; the heartbeat stays');
      return false;
    }
  }

  private async runOrchestratorPresence(): Promise<void> {
    const monitor = getOrchestratorPresenceMonitor();
    let workspaceById = new Map<string, IWorkspace>();
    await monitor.refresh(async () => {
      const workspaceData = await getWorkspacesCached();
      if (!workspaceData) throw new Error('workspace registry unreadable');
      const workspaces = workspaceData.workspaces;
      workspaceById = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
      const observedAt = Date.now();
      const leaseEvidence = await readLeaseEvidence(observedAt);
      const statuses = this.getAllForClient();
      const liveness = getLivenessManager();
      const facts = await Promise.all(workspaces.map(async (workspace): Promise<IOrchestratorPresenceFacts> => {
        const [layout, standup, livenessEvidence] = await Promise.all([
          readLayoutFile(resolveLayoutFile(workspace.id)),
          readLatestStandupEvidence(workspace.id),
          readLivenessEvidence(workspace.id),
        ]);
        const layoutTabs = layout ? collectAllTabs(layout.root) : null;
        const tabs = layoutTabs?.map((tab) => ({
          tabId: tab.id,
          tabName: tab.name,
          isAgent: isAgentPanelType(tab.panelType),
          cliState: statuses[tab.id]?.workspaceId === workspace.id ? statuses[tab.id].cliState : null,
        })) ?? null;

        let liveBackgroundTabIds: string[] | null = livenessEvidence.known ? [] : null;
        let backgroundWorkIncomplete = !livenessEvidence.known;
        if (livenessEvidence.known) {
          const pidsByTab = new Map<string, Set<number>>();
          for (const job of livenessEvidence.data.jobs) {
            const pids = pidsByTab.get(job.tabId) ?? new Set<number>();
            pids.add(job.pid);
            pidsByTab.set(job.tabId, pids);
          }
          const readings = await Promise.allSettled([...pidsByTab].map(async ([tabId, registeredPids]) => ({
            tabId,
            registeredPids,
            status: await liveness.statusForTab(tabId),
          })));
          liveBackgroundTabIds = readings.flatMap((reading) => {
            if (reading.status !== 'fulfilled') {
              backgroundWorkIncomplete = true;
              return [];
            }
            if ([...reading.value.registeredPids].some((pid) => (
              !reading.value.status.backgroundJobs.some((job) => job.pid === pid)
            ))) backgroundWorkIncomplete = true;
            return reading.value.status.backgroundJobs.some((job) => (
              reading.value.registeredPids.has(job.pid) && jobHoldsWork(job)
            )) ? [reading.value.tabId] : [];
          });
        }

        return {
          workspaceId: workspace.id,
          workspaceName: workspace.name,
          orchestration: workspace.orchestration
            ? { enabled: workspace.orchestration.enabled, orchestratorTabId: workspace.orchestration.orchestratorTabId }
            : null,
          epicLeases: !leaseEvidence.known
            ? null
            : leaseEvidence.leases
              .filter((lease) => lease.name.startsWith('epic:') && lease.holder.workspaceId === workspace.id)
              .map((lease) => lease.name),
          standupState: standup.known ? standup.standup?.state ?? null : undefined,
          tabs,
          liveBackgroundTabIds,
          backgroundWorkIncomplete,
        };
      }));
      return { facts, observedAt };
    }, async (issue) => {
      const tabId = issue.designatedTabId ?? '';
      const entry = tabId ? this.tabs.get(tabId) : undefined;
      const workspace = workspaceById.get(issue.workspaceId);
      await this.dispatchAlert({
        kind: 'orchestrator-missing',
        tabId,
        workspace,
        workspaceId: issue.workspaceId,
        tabName: entry?.tabName ?? '',
        providerId: toAlertProvider(entry?.agentProviderId),
        agentSessionId: entry?.agentSessionId,
        detail: issue.reason,
      });
    });
  }

  private async dispatchStallAlert(ws: IWorkspace, entry: ITabStatusEntry, tabId: string, idleMinutes: number, undeliveredHost: string | null = null): Promise<void> {
    if (!shouldAlert({ id: tabId }, ws, await getConfig())) return;
    await this.dispatchAlert({
      kind: 'orchestrator-stalled',
      tabId,
      workspace: ws,
      workspaceId: ws.id,
      tabName: entry.tabName,
      providerId: toAlertProvider(entry.agentProviderId),
      agentSessionId: entry.agentSessionId,
      detail: stallAlertDetail(idleMinutes, undeliveredHost),
    });
  }

  /** The server-only facts the fleet status panel reads (ADR-0023): read only, no side effect. */
  fleetFacts(tabId: string): {
    jsonlPath: string | null;
    stallReportedAt: number | null;
    inactiveSince: number | null;
    stalledSubagents: readonly IStalledSubagent[];
  } | null {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    return {
      jsonlPath: entry.jsonlPath ?? null,
      stallReportedAt: this.stuckNudgedTabs.get(tabId) ?? null,
      inactiveSince: entry.cliState === 'inactive' ? this.inactiveSince.get(tabId) ?? null : null,
      stalledSubagents: this.subagentStall.stalledForTab(tabId),
    };
  }

  getSubmitEvidence(tabId: string): ISubmitEvidence | null {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    return {
      cliState: entry.cliState,
      eventSeq: entry.eventSeq ?? 0,
      lastPromptSubmitSeq: entry.lastPromptSubmit?.seq ?? null,
      lastEventFromTool: entry.lastEvent?.fromTool === true,
    };
  }

  getAllForClient(): Record<string, IClientTabStatusEntry> {
    const result: Record<string, IClientTabStatusEntry> = {};
    for (const [tabId, entry] of this.tabs) {
      result[tabId] = {
        cliState: entry.cliState,
        workspaceId: entry.workspaceId,
        tabName: entry.tabName,
        currentProcess: entry.currentProcess,
        paneTitle: entry.paneTitle,
        panelType: entry.panelType,
        terminalStatus: entry.terminalStatus,
        listeningPorts: entry.listeningPorts,
        agentProviderId: entry.agentProviderId,
        agentSummary: entry.agentSummary,
        lastUserMessage: entry.lastUserMessage,
        lastAssistantMessage: entry.lastAssistantMessage,
        currentAction: entry.currentAction,
        readyForReviewAt: entry.readyForReviewAt,
        busySince: entry.busySince,
        dismissedAt: entry.dismissedAt,
        agentSessionId: entry.agentSessionId,
        compactingSince: entry.compactingSince,
        permissionRequest: entry.permissionRequest,
        startupPrompt: entry.startupPrompt ?? null,
        ...(this.shellOverUnreadAgent(entry) ? { shellOverUnreadAgent: true as const } : {}),
        lastEvent: entry.lastEvent,
        eventSeq: entry.eventSeq,
        turnEnd: entry.turnEnd ?? null,
      };
    }
    return result;
  }

  private applyCliState(
    tabId: string,
    entry: ITabStatusEntry,
    newState: TCliState,
    /** `nudge: null` keeps the human alert and sends the orchestrator nothing (a stop with no end line, L49). */
    opts: {
      silent?: boolean;
      /** `target`: the recipient the caller chose (a reportsTo tab's question, D28); otherwise the escalation target. */
      nudge?: { kind: TOrchestrationNudgeKind; detail: string; target?: string } | null;
      /** The dialog of a move to `startup-prompt` (D14); every other state clears it. */
      startupPrompt?: IStartupPromptReading;
    } = {},
  ): void {
    const prevState = entry.cliState;
    if (prevState === newState) {
      this.reconcileJsonlWatch(tabId, entry);
      return;
    }
    const prevBusySince = entry.busySince;
    // Out of unknown by any other path than its resolution (a hook, the mid-turn read): the inactive it stood for is gone.
    if (prevState === 'unknown' && newState !== 'unknown') {
      this.unreadInactive.delete(tabId);
      this.unreadLocalDeferred.delete(tabId);
    }
    if (newState !== 'inactive') this.probeInactive.delete(tabId);
    if (newState !== 'unknown' && this.orphanHolds.delete(tabId)) updateTabOrphanHold(entry.tmuxSession, null).catch(() => {});
    entry.cliState = newState;
    entry.startupPrompt = newState === 'startup-prompt' ? opts.startupPrompt ?? null : null;
    // The agent process is gone: its halt went with it, and a resume would be typed into its shell.
    if (newState === 'inactive' && entry.turnError) this.closeTurnErrorEpisode(tabId, entry, 'agent-exited');
    entry.readyForReviewAt = newState === 'ready-for-review' ? Date.now() : null;
    entry.busySince = newState === 'busy' ? Date.now() : null;
    if (newState === 'inactive') this.inactiveSince.set(tabId, Date.now());
    else this.inactiveSince.delete(tabId);
    // The agent process is gone, and its messaging socket with it (ADR-0050).
    if (newState === 'inactive') clearAddress(entry.workspaceId, tabId);
    if (newState === 'busy') entry.dismissedAt = null;
    if (prevState === 'needs-input' && newState !== 'needs-input' && entry.permissionRequest) {
      entry.permissionRequest = null;
    }

    if (newState === 'ready-for-review' && entry.jsonlPath) {
      const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      delay(500).then(() => this.saveSessionHistory(tabId, entry, prevBusySince, false)).catch((err) => {
        log.warn('Failed to save session history: %s', err);
      });
    }

    if (newState === 'ready-for-review' && !opts.silent) {
      void this.dispatchTransitionAlert(tabId, entry, 'review');
    }

    if (newState === 'needs-input' && !opts.silent) {
      void this.dispatchTransitionAlert(tabId, entry, 'needs-input');
    }

    this.reconcileJsonlWatch(tabId, entry);

    if (newState !== 'busy') {
      this.stuckNudgedTabs.delete(tabId);
      this.idleReconcileReadAt.delete(tabId);
      this.idleReconcileScreen.delete(tabId);
    }
    if (newState === 'idle' && this.pendingKickoffs.has(tabId)) {
      this.deliverKickoff(tabId);
    }
    if (newState === 'idle' || newState === 'ready-for-review') this.contextLifecycle.onIdle(tabId);
    const nudgeKind = opts.nudge === null ? null : nudgeKindForTransition(prevState, newState, !!opts.silent);
    if (nudgeKind) {
      // A silent transition keeps a detail its caller gave for the same kind (a remote tab's inactive, vel-D61).
      const nudge: { kind: TOrchestrationNudgeKind; detail?: string; target?: string } = opts.nudge && (!opts.silent || opts.nudge.kind === nudgeKind)
        ? opts.nudge
        : { kind: nudgeKind };
      this.nudgeOrchestrator(tabId, entry, nudge.kind, nudge.detail, undefined, nudge.target).catch((err) => {
        log.warn(`orchestrator nudge failed: ${err instanceof Error ? err.message : err}`);
      });
    }
  }

  /**
   * Give a misread inactive back its resting state (PMUX-REMOTE-SEND r2). Not a transition: the agent never left
   * that state, so nothing a transition does runs again (no session-history row, alert, kickoff, idle hook or nudge).
   * Only the fields the move to inactive changed are set back.
   */
  private restoreMisreadInactive(tabId: string, entry: ITabStatusEntry, gone: IProbeInactive): void {
    this.probeInactive.delete(tabId);
    this.inactiveSince.delete(tabId);
    entry.cliState = gone.prevState;
    entry.readyForReviewAt = gone.prevState === 'ready-for-review' ? gone.readyForReviewAt : null;
    this.reconcileJsonlWatch(tabId, entry);
    this.persistToLayout(entry);
    this.broadcastUpdate(tabId, entry);
  }

  // Every channel — web push, the status socket, and the client-side Electron
  // and toast hooks — asks alert-policy the same question. See docs/STATUS.md.
  private async dispatchTransitionAlert(tabId: string, entry: ITabStatusEntry, kind: 'review' | 'needs-input'): Promise<void> {
    try {
      const ws = await getWorkspaceByIdCached(entry.workspaceId);
      if (!shouldAlert({ id: tabId }, ws, await getConfig())) return;
      await this.dispatchAlert({
        kind,
        tabId,
        workspace: ws,
        workspaceId: entry.workspaceId,
        tabName: entry.tabName,
        providerId: toAlertProvider(entry.agentProviderId),
        agentSessionId: entry.agentSessionId,
        lastUserMessage: entry.lastUserMessage,
      });
    } catch (err) {
      log.warn('Alert dispatch failed: %s', err);
    }
  }

  private async dispatchAlert(params: {
    kind: TAlertKind;
    tabId: string;
    workspace: IWorkspace | undefined;
    workspaceId: string;
    tabName: string;
    providerId: TAlertProviderId;
    agentSessionId?: string | null;
    lastUserMessage?: string | null;
    headline?: string | null;
    detail?: string | null;
  }): Promise<void> {
    const draft = alertFor({
      kind: params.kind,
      tabId: params.tabId,
      workspaceId: params.workspaceId,
      workspaceName: params.workspace?.name ?? '',
      tabName: params.tabName,
      providerId: params.providerId,
      isOrchestrator: isOrchestratorTab({ id: params.tabId }, params.workspace),
      at: Date.now(),
      lastUserMessage: params.lastUserMessage,
      headline: params.headline,
      detail: params.detail,
    });
    await getNotificationDispatcher().dispatch(draft, {
      agentSessionId: params.agentSessionId ?? null,
      workspaceDir: params.workspace?.directories[0] ?? null,
    });
  }

  /**
   * Feed one mutating tool call to the signal engine.
   *
   * Runs on every Edit/Write/Bash a worker makes, so it must stay allocation-
   * light and must never await the layout on the hot path — scope and cwd come
   * from a short-lived cache instead.
   */
  handleToolActivity(providerId: string, tmuxSession: string, activity: IToolActivity, replayedAt?: number): void {
    // Tool activity is signal history, so a replay feeds it whatever the tab's
    // latest event; only one past the replay window could fire a stale signal.
    if (replayedAt !== undefined && Date.now() - replayedAt > HOOK_REPLAY_WINDOW_MS) return;
    const tabId = this.findTabIdBySession(tmuxSession);
    if (!tabId) return;
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    const expectedProvider = getProviderByPanelType(entry.panelType);
    if (expectedProvider && expectedProvider.id !== providerId) return;
    this.noteWorkSign(tabId, replayedAt ?? Date.now());
    if (isActingTool(activity.tool)) this.turns.toolCall(entry.workspaceId, tabId, providerId, replayedAt ?? Date.now());

    const meta = this.tabScopeCache.get(tabId);
    if (!meta || Date.now() - meta.at > TAB_SCOPE_TTL_MS) {
      // Refresh out of band; this call uses whatever is cached, including
      // nothing on the very first tool call of a tab.
      this.refreshTabScope(tabId, entry).catch(() => {});
    }
    getSignalEngine().record(tabId, activity, meta?.scope, meta?.cwd);
  }

  /** A tool call from a provider that feeds no signal engine (Codex PostToolUse): counted on the tab's turn only. */
  handleToolCall(providerId: string, tmuxSession: string, tool: string, at: number): void {
    if (!isActingTool(tool)) return;
    const tabId = this.findTabIdBySession(tmuxSession);
    const entry = tabId ? this.tabs.get(tabId) : undefined;
    if (!tabId || !entry) return;
    const expectedProvider = getProviderByPanelType(entry.panelType);
    if (expectedProvider && expectedProvider.id !== providerId) return;
    this.noteWorkSign(tabId, at);
    // Codex starts a turn only with UserPromptSubmit: a tool call with none open belongs to a turn of unknown start.
    this.turns.toolCall(entry.workspaceId, tabId, providerId, at, false);
  }

  /** The turns this server is still counting, by tab, for the effect counts (story 15). */
  openTurns(workspaceId: string): Map<string, number | null> {
    return this.turns.openIn(workspaceId);
  }

  private async refreshTabScope(tabId: string, entry: ITabStatusEntry): Promise<void> {
    const layout = await readLayoutFile(resolveLayoutFile(entry.workspaceId));
    if (!layout) return;
    const tab = collectAllTabs(layout.root).find((t) => t.id === tabId);
    this.tabScopeCache.set(tabId, { scope: tab?.scope, cwd: tab?.cwd, at: Date.now() });
  }

  private deliverSignal(signal: IAgentSignal): void {
    const entry = this.tabs.get(signal.tabId);
    if (!entry) return;
    const evidence = signal.evidence.length ? ` (${signal.evidence.join(', ')})` : '';
    // The signal engine keeps its own per-kind cooldown; its fire time is the episode.
    this.nudgeOrchestrator(signal.tabId, entry, signal.kind, `${signal.detail}${evidence}`, `signal:${signal.at}`).catch((err) => {
      log.warn(`signal nudge failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  /** Nudge the tab's target; false when it has none (no reportsTo, no other orchestrator). */
  /**
   * `episode` names what triggered the nudge, for the 60 s duplicate filter
   * (review r1 finding 3); by default the tab's latest hook event, which every
   * transition, stop and stuck check follows.
   */
  private async nudgeOrchestrator(
    tabId: string,
    entry: ITabStatusEntry,
    kind: TOrchestrationNudgeKind,
    detail?: string,
    episode = `seq:${entry.lastEvent?.seq ?? 'none'}`,
    /** A recipient the caller already chose and checked (D28); otherwise the escalation target. */
    targetOverride?: string,
  ): Promise<boolean> {
    if (!isAgentPanelType(entry.panelType)) return false;
    // A tab being closed raises nothing: the close is deliberate (L38).
    if (this.isRetired(tabId)) {
      log.info({ tabId, kind }, 'orchestrator nudge dropped: its tab is being closed');
      return false;
    }
    const ws = await getWorkspaceByIdCached(entry.workspaceId);
    if (!ws) return false;
    const targetTabId = targetOverride ?? this.escalationTarget(tabId, entry, ws);
    if (!targetTabId) return false;

    const now = Date.now();
    if (!this.admitNudge(tabId, targetTabId, kind, episode, now)) return true;
    const message = buildNudgeMessage(kind, tabId, entry.tabName, ws.id, detail);
    const nudge = await this.sendNudge(ws.id, targetTabId, tabId, entry.tabName, kind, message,
      { markerLines: kind === 'turn-marker' && detail ? detail.split('\n') : undefined });
    log.info({ tabId, kind, targetTabId, delivered: nudge.delivered, wakeClass: nudge.wakeClass }, 'orchestrator nudge');
    return true;
  }

  /**
   * The one filter both nudge paths share (L49, review r1 finding 3): the same
   * episode of the same class from the same tab to the same recipient within
   * 60 s is dropped and counted.
   */
  private admitNudge(tabId: string, targetTabId: string, kind: TOrchestrationNudgeKind, episode: string, now: number): boolean {
    if (this.nudgeDedupe.admit({ sourceTabId: tabId, recipientTabId: targetTabId, kind, episode }, now)) return true;
    log.info({ tabId, kind, targetTabId, episode, deduplicated: this.nudgeDedupe.dropped }, 'nudge deduplicated: the same episode was nudged within 60 s');
    return false;
  }

  /** How many nudges the 60 s duplicate filter dropped since the server started. */
  getNudgeDedupeCount(): number {
    return this.nudgeDedupe.dropped;
  }

  /** How many turn-marker nudges a tab's `reportOn` withheld since the server started (ADR-0025). */
  getReportOnFilteredCount(): number {
    return this.reportOnFiltered;
  }

  /**
   * One watchdog nudge through its wake class (ADR-0035). The recipient is `targetTabId`; the nudge is
   * about `tabId`, which `tab_events` keeps as its source, so the history survives a restart.
   */
  private async sendNudge(
    workspaceId: string,
    targetTabId: string,
    tabId: string,
    tabName: string,
    kind: TOrchestrationNudgeKind,
    message: string,
    wake: IWakeDetail,
  ): Promise<IOrchestrationNudge> {
    const routed = await this.tabEvents.route({
      workspaceId, tabId: targetTabId, kind, text: message, class: classifyWake(kind, wake), sourceTabId: tabId, sourceTabName: tabName,
      markerLines: wake.markerLines,
    });
    const nudge: IOrchestrationNudge = {
      id: routed.seq === null ? nanoid(8) : `te-${routed.seq}`,
      workspaceId,
      tabId,
      tabName,
      kind,
      message,
      at: Date.now(),
      delivered: routed.delivered,
      wakeClass: routed.class,
    };
    this.broadcast({ type: 'orchestration:nudge', nudge });
    return nudge;
  }

  /** The workspace's last MAX_NUDGE_HISTORY watchdog nudges, from `tab_events` (ADR-0035): a restart keeps them. */
  getOrchestrationNudges(workspaceId: string): IOrchestrationNudge[] {
    let rows: ReturnType<TabEventsTable['list']>;
    try {
      rows = this.tabEvents.history(workspaceId, MAX_NUDGE_HISTORY);
    } catch (err) {
      log.warn(`nudge history unreadable: ${err instanceof Error ? err.message : err}`);
      return [];
    }
    return rows.map(nudgeFromEvent);
  }

  /**
   * A tab's oldest held event has waited an hour (review r2, F6): its digest never found it at its prompt
   * (a dead or always-busy tab). The human hears once per backlog, through the flag alert path (ADR-0032).
   */
  private async alertStaleDigest(stale: IPendingDigest): Promise<void> {
    const ws = await getWorkspaceByIdCached(stale.workspaceId);
    const entry = this.tabs.get(stale.tabId);
    const minutes = Math.round((Date.now() - stale.oldestAt) / 60_000);
    await this.dispatchAlert({
      kind: 'flag',
      tabId: stale.tabId,
      workspace: ws,
      workspaceId: stale.workspaceId,
      tabName: entry?.tabName ?? '',
      providerId: toAlertProvider(entry?.agentProviderId),
      agentSessionId: entry?.agentSessionId,
      detail: `${stale.count} event(s) held for ${entry?.tabName || stale.tabId}'s digest, the oldest ${minutes} min: ${this.contextLifecycle.holdReason(stale.tabId) ?? 'the tab has not been at its prompt'}. Read them: purplemux events show -w ${stale.workspaceId} ${stale.tabId} --since ${new Date(stale.oldestAt).toISOString()}`,
    });
  }

  async reportStandup(standup: IWorkspaceStandup): Promise<void> {
    const current = this.standups.get(standup.workspaceId);
    if (current && current.at > standup.at) return;
    this.standups.set(standup.workspaceId, standup);
    await addStandup(standup).catch((err) => {
      log.warn(`standup persist failed: ${err instanceof Error ? err.message : err}`);
    });
    this.broadcast({ type: 'standup:update', standup });
    log.info({ workspaceId: standup.workspaceId, state: standup.state, needsHuman: standup.needsHuman }, 'standup tick');

    void this.dispatchStandupAlert(standup).catch((err) => {
      log.warn(`standup alert failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  // A standup that needs a human is the orchestrator asking for you, so the
  // alert is addressed to the orchestrator tab rather than to whoever ticked.
  private async dispatchStandupAlert(standup: IWorkspaceStandup): Promise<void> {
    const ws = await getWorkspaceByIdCached(standup.workspaceId);
    const tabId = standupAlertTabId(standup, ws, await getConfig());
    if (!tabId) return;

    const entry = this.tabs.get(tabId);
    await this.dispatchAlert({
      kind: 'standup-needs-human',
      tabId,
      workspace: ws,
      workspaceId: standup.workspaceId,
      tabName: entry?.tabName ?? '',
      providerId: toAlertProvider(entry?.agentProviderId),
      agentSessionId: entry?.agentSessionId,
      headline: standup.headline,
    });
  }

  getStandupsForClient(): Record<string, IWorkspaceStandup> {
    return Object.fromEntries(this.standups);
  }

  queueKickoffPrompt(tabId: string, prompt: string): void {
    this.clearPendingKickoff(tabId);
    const timer = setTimeout(() => this.deliverKickoff(tabId), KICKOFF_FALLBACK_DELAY_MS);
    this.pendingKickoffs.set(tabId, { prompt, timer });
  }

  private clearPendingKickoff(tabId: string): void {
    const pending = this.pendingKickoffs.get(tabId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingKickoffs.delete(tabId);
  }

  // TUI가 뜬 직후 붙여넣으면 입력이 유실될 수 있어 800ms 정착 후 전송한다.
  private deliverKickoff(tabId: string): void {
    const pending = this.pendingKickoffs.get(tabId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingKickoffs.delete(tabId);
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    setTimeout(() => {
      void this.deliverAutomatedPrompt(
        entry.workspaceId,
        tabId,
        pending.prompt,
        'kickoff prompt',
      );
    }, 800);
  }

  /** One warning when a local tab's processes become unreadable, and one when they read again (#200 r1 (2)). */
  private noteProcessesRead(tabId: string, entry: ITabStatusEntry, read: boolean, now: number): void {
    const since = entry.processesUnreadSince;
    if (!read && since === undefined) {
      entry.processesUnreadSince = now;
      log.warn({ tabId, cliState: entry.cliState }, 'the processes of this tab could not be read: its state is kept, and whether its agent runs is unknown');
    } else if (read && since !== undefined) {
      delete entry.processesUnreadSince;
      log.warn({ tabId, cliState: entry.cliState, unreadMs: now - since }, 'the processes of this tab read again');
    }
  }

  /** Whether the agent runs is unknown, and tmux reports a shell in the foreground: nothing is typed (#200 r1 (3)). */
  private shellOverUnreadAgent(entry: ITabStatusEntry): boolean {
    return entry.processesUnreadSince !== undefined && SAFE_SHELLS.has(entry.currentProcess ?? '');
  }

  private async deliverAutomatedPrompt(
    workspaceId: string,
    targetTabId: string,
    message: string,
    context: string,
    whenReady?: () => boolean,
    readyCheck?: () => Promise<boolean>,
  ): Promise<boolean | 'not-ready'> {
    // A usage-limit halt is never typed into, by any automated path (story 26).
    if (this.isHaltedByUsageLimit(targetTabId)) {
      log.info({ targetTabId, context }, 'automated prompt withheld: target halted by a usage limit');
      return false;
    }
    const target = this.tabs.get(targetTabId);
    if (target && this.shellOverUnreadAgent(target)) {
      log.info({ targetTabId, context }, 'automated prompt withheld: a shell is in the foreground and the agent\'s processes are unread');
      return false;
    }
    const result = await this.automatedPrompts.dispatch({ workspaceId, targetTabId, message, whenReady, readyCheck });
    if (!result.delivered && result.error) {
      log.warn(`${context} delivery failed: ${result.error instanceof Error ? result.error.message : result.error}`);
    }
    if (result.delivered) return true;
    return readyCheck && result.reason === 'not-ready' ? 'not-ready' : false;
  }

  /**
   * PMUX-STUCK-BUSY: a Claude tab busy past BUSY_STUCK_MS whose turn end was lost (a stop that never reached this
   * server, or one filed history only). When the transcript is quiet (`looksStalled`) and the pane shows an idle prompt
   * (`paneShowsIdleClaudePrompt`), the reconcile applies a synthetic live `stop`: `applyStopTurnEnd` classifies it as a
   * real stop would be (waiting on open work, a turn error, an end-line marker nudged once, else ready-for-review), and
   * its floor makes a late replay of the lost stop history only. A tab WAITING on its own stop is busy by design and is
   * never read. The pane must read idle twice, one poll apart, with the same screen (r2): the first idle read answers
   * `pending`. After a decision the next read waits IDLE_RECONCILE_GAP_MS; a remote read takes two polls (`pending`).
   * `stalled` carries the stall verdict when it was computed, so the stuck nudge does not read it twice.
   */
  private async reconcileIdlePrompt(tabId: string, entry: ITabStatusEntry, now: number): Promise<{ outcome: 'reconciled' | 'pending' | 'not-idle' | 'skipped'; stalled?: boolean }> {
    if (entry.panelType !== 'claude-code' || entry.cliState !== 'busy' || !entry.lastEvent) return { outcome: 'skipped' };
    if (waitingOnStop(entry)) return { outcome: 'skipped' };
    const readAt = this.idleReconcileReadAt.get(tabId);
    if (readAt !== undefined && now - readAt < IDLE_RECONCILE_GAP_MS) return { outcome: 'skipped' };
    const stalled = await this.looksStalled(tabId, entry, now);
    if (!stalled) return { outcome: 'skipped', stalled };
    const seq = entry.eventSeq;
    const content = entry.host ? this.takeRemoteCapture(entry.host, entry.tmuxSession) : await capturePaneContent(entry.tmuxSession, { escapes: true });
    if (content === undefined) return { outcome: 'pending', stalled };
    // A hook that landed during the read decides, not this reading.
    if (content === null || !paneShowsIdleClaudePrompt(content) || entry.cliState !== 'busy' || entry.eventSeq !== seq) {
      this.idleReconcileReadAt.set(tabId, now);
      this.idleReconcileScreen.delete(tabId);
      return { outcome: 'not-idle', stalled };
    }
    // The second, independent signal (r2 nit 2): the busy footer is one string, `esc to interrupt`. A working TUI redraws
    // (its output grows, its spinner turns); an idle prompt holds still. So the screen must read idle twice, one poll
    // apart, and the same both times. A Claude release that drops the string fails toward "not reconciled" while its
    // screen moves; a busy screen that holds still for a poll AND a transcript quiet for 10 min is the residual risk.
    const screen = idleScreenOf(content);
    const first = this.idleReconcileScreen.get(tabId);
    // A first read, or one taken before a hook event that landed since: this read starts the pair.
    if (first === undefined || first.seq !== seq) {
      this.idleReconcileScreen.set(tabId, { screen, seq });
      return { outcome: 'pending', stalled };
    }
    this.idleReconcileScreen.delete(tabId);
    this.idleReconcileReadAt.set(tabId, now);
    if (first.screen !== screen) return { outcome: 'not-idle', stalled };
    // turnEnd: the record the tab held, so a reader can tell a lost turn end from a wait the tab lost another way.
    hookLog.info({
      tabId, host: entry.host ?? null, lastEvent: entry.lastEvent.name, lastEventAt: entry.lastEvent.at, busySince: entry.busySince ?? null,
      turnEnd: entry.turnEnd?.kind ?? null, turnEndAt: entry.turnEnd?.at ?? null,
    },
      'busy reconciled: the transcript is quiet and the pane shows an idle prompt; a synthetic stop classifies the lost turn end (PMUX-STUCK-BUSY)');
    this.updateTabFromHook(entry.tmuxSession, 'stop');
    return { outcome: 'reconciled', stalled };
  }

  /**
   * A tab busy past BUSY_STUCK_MS is stalled when its transcript has been quiet
   * that long — unless it waits on its own background work, which is judged by
   * that work's activity and kind (ADR-0018, L19, L25): the main transcript
   * alone is silent while a subagent or a gate waiter runs. A live registered
   * job or an armed watch holds the tab off STALLED altogether (L49), but only
   * while the tab WAITS on it: its latest event is the stop classified
   * `waiting`. A tab busy past a newer event is mid-turn, so a job that happens
   * to be alive says nothing about it; it keeps the staleness rule (review r2
   * nit 3: an agent hung in a foreground tool next to a live server).
   */
  private async looksStalled(tabId: string, entry: ITabStatusEntry, now: number): Promise<boolean> {
    const waitingOnStop = entry.turnEnd?.kind === 'waiting' && entry.lastEvent?.name === 'stop'
      && entry.turnEnd.seq === entry.lastEvent.seq;
    if (waitingOnStop && holdsOffStall(await this.liveRegisteredJobs(tabId), await this.armedWatches(entry.workspaceId, tabId))) return false;
    // A job that just reported its exit told its recipient what happened; the
    // tab gets the no-open window from that report before it can be STALLED.
    const jobEvent = this.jobEventAt.get(tabId);
    if (jobEvent !== undefined && now - jobEvent < BUSY_STUCK_MS) return false;
    const handle = this.runtimeHandle(entry);
    const provider = entry.agentProviderId ? getProvider(entry.agentProviderId) : getProviderByPanelType(entry.panelType);
    let snapshot: IAgentRuntimeSnapshot | null = null;
    if (handle && provider) {
      try {
        snapshot = await provider.readRuntimeSnapshot(handle, {
          tasksSince: await this.agentProcessStartedAt(tabId, entry),
          withBackground: true,
          withActivity: true,
        });
      } catch {
        snapshot = null;
      }
    }
    const kinds = snapshot?.openBackgroundTaskKinds ?? { shell: 0, agent: 0, monitor: 0 };
    // The stop the tab waits from is itself a sign of life.
    const activityAt = Math.max(
      snapshot?.lastEntryTs ?? -Infinity,
      snapshot?.backgroundActivityAt ?? -Infinity,
      entry.lastEvent?.at ?? -Infinity,
    );
    const waitVerdict = isBackgroundWaitStalled(kinds, Number.isFinite(activityAt) ? activityAt : null, now);
    if (!snapshot) return waitVerdict ?? true;
    if (waitVerdict !== null) return waitVerdict;
    return !(snapshot.lastEntryTs !== null && now - snapshot.lastEntryTs < BUSY_STUCK_MS);
  }

  /**
   * A turn that ended on a provider error (story 26, ADR-0018 amendment; PMUX-REMOTE-RESILIENCE fixes 1-2).
   * `api-error`: the worker is resumed ONCE through the inbox (composer gate, bounded) and no one is nudged; a
   * second failure in the same episode, or a resume notice the inbox holds, nudges the target once.
   * `usage-limit`: nothing is ever typed (typing cancels the provider's auto-continue); the target is nudged once.
   * `auth-failure`: a resume fails the same way, so the target is nudged AT ONCE and the tab waits for its
   * provider to answer on its host again (a clean turn of another tab there), then is resumed once.
   * `rate-limit`: resumed with backoff, at most RATE_LIMIT_MAX_RESUMES times, then the target is nudged once.
   * Every resumable class also counts toward fleet outage mode: N tabs that fail with one key inside the window
   * hold every such tab — no resume, no per-tab nudge — and raise ONE alert. A clean stop ends the episode.
   */
  private applyTurnError(tabId: string, entry: ITabStatusEntry, error: ITurnError, stopSeq: number | undefined): void {
    const at = Date.now();
    entry.turnEnd = { kind: error.class === 'usage-limit' ? 'usage-limit' : 'api-error', at, seq: stopSeq };
    if (entry.cliState !== 'ready-for-review') {
      this.applyCliState(tabId, entry, 'ready-for-review', { silent: true });
      this.persistToLayout(entry);
    }
    this.broadcastUpdate(tabId, entry);

    const episode = entry.turnError?.class === error.class ? entry.turnError : null;
    // A stop on a tab already ready-for-review is classified since review r1, so the
    // same failed turn can arrive twice; only a NEW failed turn is a second failure.
    if (episode && error.turnId && episode.turnId === error.turnId) {
      hookLog.debug({ tabId, turnId: error.turnId }, 'repeated stop of the same failed turn: ignored');
      return;
    }
    if (episode) episode.turnId = error.turnId || episode.turnId;
    if (!episode) this.closeTurnErrorEpisode(tabId, entry, `episode-closed:${error.class}`);
    if (error.class === 'usage-limit') {
      if (episode) return;
      // Only a provider that continues by itself after the reset is halted (review r2): typing would cancel that.
      // Claude Code does not, so its tab stays open to a re-prompt after the reset.
      const halts = (entry.agentProviderId ?? getProviderByPanelType(entry.panelType)?.id) === 'codex';
      entry.turnError = { class: 'usage-limit', code: error.code, text: error.text, startedAt: at, resumeItemId: null, escalated: true, turnId: error.turnId, halts };
      this.escalateTurnError(tabId, entry, 'usage-limit', `${error.text || error.code}${halts ? '' : ' (this provider does not continue by itself: re-prompt it after the reset)'}`);
      return;
    }
    if (error.class !== 'api-error' && error.class !== 'auth-failure' && error.class !== 'rate-limit') return;
    const cls = error.class;
    const current: ITurnErrorEpisode = episode
      ?? { class: cls, code: error.code, text: error.text, startedAt: at, resumeItemId: null, escalated: false, turnId: error.turnId };
    entry.turnError = current;

    const key: IFailureKey = { cls, provider: entry.agentProviderId ?? getProviderByPanelType(entry.panelType)?.id ?? 'unknown', host: entry.host ?? null, code: error.code };
    const verdict = this.outages.record(key, tabId);
    if (verdict.started) this.startOutage(key, verdict.held, error, verdict.alert);
    if (verdict.active) {
      this.holdForOutage(tabId, entry, failureKeyId(key));
      return;
    }

    if (cls === 'auth-failure') {
      if (!current.escalated) {
        current.escalated = true;
        current.waitingFor = failureKeyId(key);
        this.saveHolds();
        this.escalateTurnError(tabId, entry, 'auth-failure', error.text || error.code);
      } else if (current.recoveryResumed) {
        // The one resume after the recovery failed too: the account is still refused, said once more.
        this.reportAfterRecovery(tabId, entry, current, `${error.text || error.code} (again, after the resume that followed its provider's recovery)`);
      }
      return;
    }
    if (cls === 'rate-limit') {
      const attempts = current.attempts ?? 0;
      if (attempts >= RATE_LIMIT_MAX_RESUMES) {
        if (current.recoveryResumed) {
          this.reportAfterRecovery(tabId, entry, current, `${error.text || error.code} (again, after the resume that followed its provider's recovery)`);
        } else if (!current.escalated) {
          current.escalated = true;
          this.escalateTurnError(tabId, entry, 'rate-limit', `${error.text || error.code} (after ${attempts} backoff resume(s))`);
        }
        return;
      }
      current.attempts = attempts + 1;
      this.scheduleBackoffResume(tabId, entry, current, this.rateLimitBackoff(attempts));
      return;
    }
    if (episode) {
      if (episode.recoveryResumed) {
        this.reportAfterRecovery(tabId, entry, episode, `${error.text || error.code} (again, after the resume that followed its provider's recovery)`);
      } else if (!episode.escalated) {
        episode.escalated = true;
        this.withdrawResume(episode, 'episode-escalated');
        this.escalateTurnError(tabId, entry, 'api-error', error.text || error.code);
      }
      return;
    }
    this.queueResume(tabId, entry, current, error.turnId || String(at), 'api-error stop: one resume queued');
  }

  /**
   * Queue the episode's resume notice. When it cannot be queued, the episode escalates at once: no resume can go
   * out. An episode closed or escalated while the notice was queued has it withdrawn.
   */
  private queueResume(
    tabId: string,
    entry: ITabStatusEntry,
    episode: ITurnErrorEpisode,
    dedupe: string,
    logLine: string,
    opts: { kind: 'first' | 'backoff' | 'recovery' | 'canary'; onQueueFailed?: () => void } = { kind: 'first' },
  ): void {
    enqueueNotice({
      kind: 'resume',
      targetWorkspaceId: entry.workspaceId,
      targetTabId: tabId,
      dedupeKey: `resume-${tabId}-${dedupe}`,
      fields: { resumeId: `r-${nanoid(8)}` },
    }).then(({ item }) => {
      episode.resumeItemId = item.id;
      // The episode ended, escalated or was held by an outage while the resume was being queued: withdraw it.
      // A canary is the one resume an outage lets through, so its hold does not withdraw it.
      if (entry.turnError !== episode || (opts.kind === 'first' && episode.escalated) || (opts.kind !== 'canary' && episode.heldBy)) {
        this.withdrawResume(episode, episode.heldBy ? 'provider-outage' : 'episode-closed');
        return;
      }
      log.info({ tabId, resume: item.id, code: episode.code, class: episode.class }, logLine);
    }).catch((err) => {
      log.warn(`${episode.class} resume could not be queued for ${tabId}: ${err instanceof Error ? err.message : err}`);
      opts.onQueueFailed?.();
      if (opts.kind !== 'canary' && entry.turnError === episode && !episode.escalated) {
        episode.escalated = true;
        this.escalateTurnError(tabId, entry, episode.class, `${episode.text || episode.code} (the resume could not be queued)`);
      }
    });
  }

  /** A rate-limited tab's next resume, after its backoff; a newer event or a closed episode cancels it. */
  private scheduleBackoffResume(tabId: string, entry: ITabStatusEntry, episode: ITurnErrorEpisode, delayMs: number): void {
    this.clearBackoffResume(tabId);
    const attempt = episode.attempts ?? 1;
    const timer = setTimeout(() => {
      this.backoffResumes.delete(tabId);
      this.saveHolds();
      if (this.tabs.get(tabId) !== entry || entry.turnError !== episode || episode.heldBy) return;
      this.queueResume(tabId, entry, episode, `${episode.turnId || episode.startedAt}-${attempt}`, `rate-limit stop: backoff resume ${attempt} queued`, { kind: 'backoff' });
    }, delayMs);
    timer.unref?.();
    this.backoffResumes.set(tabId, timer);
    this.saveHolds();
    log.info({ tabId, attempt, delayMs, code: episode.code }, 'rate-limit stop: resume after backoff');
  }

  private clearBackoffResume(tabId: string): void {
    const timer = this.backoffResumes.get(tabId);
    if (timer) clearTimeout(timer);
    this.backoffResumes.delete(tabId);
  }

  /** The threshold was crossed: every tab in the window is held, and the human gets the one alert. */
  private startOutage(key: IFailureKey, held: readonly string[], error: ITurnError, alert: boolean): void {
    const id = failureKeyId(key);
    for (const heldTabId of held) {
      const heldEntry = this.tabs.get(heldTabId);
      if (heldEntry) this.holdForOutage(heldTabId, heldEntry, id);
    }
    if (!alert) {
      // The same key again soon after its last end: one incident, already alerted (review r1 finding 4).
      log.warn({ outage: id, held }, 'provider outage re-entered within the re-alert window: tabs held, no second alert');
      void appendCoordinationAudit({ event: 'provider-outage-reentered', outage: id, held: [...held] }).catch(() => {});
      return;
    }
    const first = held[0] ? this.tabs.get(held[0]) : undefined;
    const where = key.cls === 'auth-failure' ? ` on ${key.host ?? 'this host'}` : '';
    const when = key.cls === 'auth-failure'
      ? `each held tab is resumed once after a turn on ${key.host ?? 'this host'} succeeds again: sign the account in, then prompt any tab there`
      : 'each held tab is resumed once when the provider answers again';
    const detail = `provider outage: ${held.length} tabs failed with ${key.provider} ${key.cls} "${key.code}"${where} within ${Math.round(OUTAGE_WINDOW_MS / 60_000)} min (${error.text || error.code}). `
      + `Automatic resumes are held fleet-wide and no per-tab alert follows; ${when}.`;
    log.warn({ outage: id, held }, detail);
    void appendCoordinationAudit({ event: 'provider-outage-started', outage: id, held: [...held] }).catch(() => {});
    void getWorkspaceByIdCached(first?.workspaceId ?? '').then((ws) => this.dispatchAlert({
      kind: 'flag',
      tabId: held[0] ?? '',
      workspace: ws,
      workspaceId: first?.workspaceId ?? '',
      tabName: first?.tabName ?? '',
      providerId: toAlertProvider(first?.agentProviderId),
      agentSessionId: first?.agentSessionId,
      detail,
    })).catch((err) => log.warn(`provider outage alert failed: ${err instanceof Error ? err.message : err}`));
  }

  /** Hold one tab for an outage: its queued resume and its backoff are withdrawn, and it escalates no further. */
  private holdForOutage(tabId: string, entry: ITabStatusEntry, outageId: string): void {
    const episode = entry.turnError;
    if (!episode || episode.class === 'usage-limit') return;
    this.clearBackoffResume(tabId);
    if (episode.heldBy === outageId) return;
    episode.heldBy = outageId;
    this.withdrawResume(episode, 'provider-outage');
    this.saveHolds();
    log.info({ tabId, outage: outageId }, 'turn error held by a provider outage');
  }

  /**
   * A clean stop proves its provider answers (on its host): the outages it ends release their tabs, and the
   * auth failures waiting on it are resumed, each once.
   */
  private noteProviderAnswered(tabId: string, entry: ITabStatusEntry, cleanAt: number): void {
    const provider = entry.agentProviderId ?? getProviderByPanelType(entry.panelType)?.id;
    if (!provider) return;
    const host = entry.host ?? null;
    for (const ended of this.outages.recover(provider, host, cleanAt)) {
      log.info({ outage: ended.id, held: ended.held, durationMs: ended.durationMs, by: tabId }, 'provider outage ended: a clean turn; held tabs resume once');
      void appendCoordinationAudit({ event: 'provider-outage-ended', outage: ended.id, held: ended.held, durationMs: ended.durationMs, by: tabId }).catch(() => {});
      for (const heldTabId of ended.held) this.resumeAfterRecovery(heldTabId, ended.id);
    }
    const authKey = failureKeyId({ cls: 'auth-failure', provider, host, code: '' });
    for (const [waitingTabId, waiting] of this.tabs) {
      if (waitingTabId !== tabId && waiting.turnError?.waitingFor === authKey) this.resumeAfterRecovery(waitingTabId, authKey);
    }
  }

  /**
   * The provider answers again: the tab is released. Its first recovery owes it one resume. A tab that already had
   * that resume and was held again (a second outage in the same episode, review r1) is owed no second one: it is
   * told to its target once, so no tab stays held behind an alert that promised it a resume.
   */
  private resumeAfterRecovery(tabId: string, reason: string): void {
    const entry = this.tabs.get(tabId);
    const episode = entry?.turnError;
    if (!entry || !episode || episode.class === 'usage-limit') return;
    episode.heldBy = null;
    episode.waitingFor = null;
    this.saveHolds();
    if (episode.recoveryResumed) {
      log.info({ tabId, outage: reason }, 'turn error released by a second recovery: already resumed once');
      this.reportAfterRecovery(tabId, entry, episode, `${episode.text || episode.code} (it failed again after the resume its provider's recovery owed it, and ${reason} held it again; no further automatic resume)`);
      return;
    }
    episode.recoveryResumed = true;
    this.queueResume(tabId, entry, episode, `recovered-${episode.turnId || episode.startedAt}`, `turn error: resumed once after ${reason} recovered`, { kind: 'recovery' });
  }

  /**
   * The failure after a recovery resume is told to the target once, whatever the class and whatever was said
   * before the recovery (review r2): the nudge or alert that came before promised that resume.
   */
  private reportAfterRecovery(tabId: string, entry: ITabStatusEntry, episode: ITurnErrorEpisode, detail: string): void {
    if (episode.class === 'usage-limit' || episode.escalatedAfterRecovery) return;
    episode.escalatedAfterRecovery = true;
    episode.escalated = true;
    this.saveHolds();
    this.escalateTurnError(tabId, entry, episode.class, detail);
  }

  /** What each tab is still owed only in memory (see `turn-error-holds.ts`). */
  private collectHolds(): Record<string, ITurnErrorHold> {
    const holds: Record<string, ITurnErrorHold> = {};
    for (const [tabId, entry] of this.tabs) {
      const episode = entry.turnError;
      if (!episode || episode.class === 'usage-limit') continue;
      const reason = episode.heldBy ? 'outage' : episode.waitingFor ? 'auth-wait' : this.backoffResumes.has(tabId) ? 'backoff' : null;
      if (!reason) continue;
      const owed = reason === 'backoff' || !episode.recoveryResumed ? 'resume' : episode.escalatedAfterRecovery ? null : 'notice';
      if (!owed) continue;
      holds[tabId] = { workspaceId: entry.workspaceId, class: episode.class, code: episode.code, text: episode.text, reason, owed };
    }
    return holds;
  }

  /** Persist what is owed; coalesced to one write per tick, and none when the set did not change. */
  private saveHolds(): void {
    if (this.holdsSaveQueued) return;
    this.holdsSaveQueued = true;
    queueMicrotask(() => {
      this.holdsSaveQueued = false;
      const holds = this.collectHolds();
      const text = JSON.stringify(holds);
      if (text === this.holdsSaved) return;
      this.holdsSaved = text;
      void this.turnErrorHolds.save(holds);
    });
  }

  /**
   * Boot: the owed resumes the previous server held in memory are gone with it. Each tab that still exists and
   * whose target was not yet told is escalated once; the file then holds this server's set (none yet).
   */
  private async escalateRestoredHolds(): Promise<void> {
    const restored = await this.turnErrorHolds.load();
    this.holdsSaved = JSON.stringify(restored);
    for (const [tabId, hold] of Object.entries(restored)) {
      const entry = this.tabs.get(tabId);
      if (!entry || entry.workspaceId !== hold.workspaceId) continue;
      log.info({ tabId, hold }, 'turn-error hold lost at a server restart: escalated');
      this.escalateTurnError(tabId, entry, hold.class, `${hold.text || hold.code} (${restoredHoldDetail(hold)})`);
    }
    this.saveHolds();
  }

  /** The poll's outage step: one canary resume per outage whose quiet period passed. */
  private tickOutages(): void {
    for (const { id, tabId } of this.outages.dueCanaries()) {
      const entry = this.tabs.get(tabId);
      const episode = entry?.turnError;
      if (!entry || !episode || episode.class === 'usage-limit') {
        this.outages.forget(tabId);
        continue;
      }
      log.info({ outage: id, tabId }, 'provider outage quiet: one canary resume');
      this.queueResume(tabId, entry, episode, `canary-${Date.now()}`, 'provider outage canary resume queued', { kind: 'canary', onQueueFailed: () => this.outages.canaryFailed(id, tabId) });
    }
  }

  /**
   * Tell the tab's target. When there is none (the orchestrator itself, no
   * orchestrator and no reportsTo, or a target that is itself halted, whose
   * nudge would be withheld and dropped), the human is alerted directly,
   * whatever the alert policy: an escalation that reaches no one is not one.
   */
  private escalateTurnError(tabId: string, entry: ITabStatusEntry, kind: 'api-error' | 'usage-limit' | 'auth-failure' | 'rate-limit', detail: string): void {
    this.nudgeOrchestrator(tabId, entry, kind, detail).then(async (hadTarget) => {
      if (hadTarget) return;
      const ws = await getWorkspaceByIdCached(entry.workspaceId);
      await this.dispatchAlert({
        kind: 'review',
        tabId,
        workspace: ws,
        workspaceId: entry.workspaceId,
        tabName: entry.tabName,
        providerId: toAlertProvider(entry.agentProviderId),
        agentSessionId: entry.agentSessionId,
        detail: `${TURN_ERROR_ALERT_LEAD[kind]}: ${detail}`,
      });
    }).catch((err) => {
      log.warn(`${kind} nudge failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  private withdrawResume(episode: ITurnErrorEpisode, reason: string): void {
    const id = episode.resumeItemId;
    if (!id) return;
    withdrawNotice(id, reason).then((withdrawn) => {
      if (withdrawn) log.info({ resume: id, reason }, 'resume withdrawn');
    }).catch((err) => log.warn(`resume ${id} could not be withdrawn: ${err instanceof Error ? err.message : err}`));
  }

  private closeTurnErrorEpisode(tabId: string, entry: ITabStatusEntry, reason: string): void {
    if (entry.turnError) this.withdrawResume(entry.turnError, reason);
    entry.turnError = null;
    this.clearBackoffResume(tabId);
    this.outages.forget(tabId);
    this.saveHolds();
  }

  /** True while the tab's last stop was a usage-limit halt: nothing automated types into it. */
  isHaltedByUsageLimit(tabId: string): boolean {
    const episode = this.tabs.get(tabId)?.turnError;
    return episode?.class === 'usage-limit' && episode.halts !== false;
  }

  /**
   * The inbox held a resume notice: its episode escalates once. A resume
   * queued before a server restart has no episode in memory; it escalates too,
   * once per notice. A tab held by an outage escalates nothing here: its own canary frees the outage slot.
   */
  handleHeldResume(item: IInboxItem): void {
    if (item.kind !== 'resume') return;
    const entry = this.tabs.get(item.targetTabId);
    if (!entry || entry.workspaceId !== item.targetWorkspaceId) return;
    const held = `resume notice ${item.id} held: ${item.heldReason ?? 'undelivered'}`;
    const episode = entry.turnError;
    // A tab held by an outage: the outage alert speaks for it, whichever of its resumes the inbox held. Its canary
    // frees the slot, and the next canary follows; a resume the hold withdrew (queued before the outage, held late) is
    // no orphan of a restart and escalates nothing (later_flake_canary_resume).
    if (episode && episode.class !== 'usage-limit' && episode.heldBy) {
      const ownCanary = episode.resumeItemId === item.id && this.outages.isCanary(episode.heldBy, item.targetTabId);
      if (ownCanary) this.outages.canaryFailed(episode.heldBy, item.targetTabId);
      log.info({ tabId: item.targetTabId, resume: item.id, outage: episode.heldBy, canary: ownCanary }, 'resume of a tab held by an outage was held: the outage alert speaks for it');
      return;
    }
    if (episode && episode.class !== 'usage-limit' && episode.resumeItemId === item.id) {
      if (episode.escalated) return;
      episode.escalated = true;
      this.escalateTurnError(item.targetTabId, entry, episode.class, `${episode.text || episode.code} (${held})`);
      return;
    }
    if (this.orphanResumesEscalated.has(item.id)) return;
    this.orphanResumesEscalated.add(item.id);
    this.escalateTurnError(item.targetTabId, entry, 'api-error', `the last automatic resume could not be delivered (${held})`);
  }

  private async liveRegisteredJobs(tabId: string): Promise<number> {
    try {
      return (await getLivenessManager().statusForTab(tabId)).backgroundJobs.filter(jobHoldsWork).length;
    } catch (err) {
      hookLog.debug({ tabId, err: String(err) }, 'registered job read failed');
      return 0;
    }
  }

  /**
   * The `purplemux watch` records this tab owns (ADR-0015). A record stays in the
   * store until its notice is queued, so each one will wake the tab: when its
   * condition holds, when it fails, or when it expires. An unreadable store
   * counts none, which errs toward today's nudges rather than silence.
   */
  private async armedWatches(workspaceId: string, tabId: string): Promise<number> {
    try {
      return (await readWatches()).watches.filter((w) => w.workspaceId === workspaceId && w.tabId === tabId).length;
    } catch (err) {
      hookLog.debug({ tabId, err: String(err) }, 'watch store read failed');
      return 0;
    }
  }

  /** Whether the tab is being closed, or was closed less than CLOSED_RETIRE_MS ago (L38). */
  private isRetired(tabId: string): boolean {
    const retirement = this.retiredTabs.get(tabId);
    return retirement !== undefined && retirement.until > Date.now();
  }

  /**
   * `tab-closing`: the close reaps the tab's processes next. Retire its liveness
   * checks — the poll's agent-process check, the stuck check, registered-job
   * events — and its pending idle nudge, so the reap raises no INACTIVE and no
   * job failure (L38). `aborted` restores them; `tab-closed` keeps them retired
   * a while longer (`removeTab`).
   */
  handleTabClosing(tabId: string, phase: 'closing' | 'aborted'): void {
    if (phase === 'aborted') {
      if (this.retiredTabs.get(tabId)?.by === 'close') this.retiredTabs.delete(tabId);
      // A restart still open keeps the tab retired until its own end.
      if (this.openRestarts.has(tabId)) this.retiredTabs.set(tabId, { until: Date.now() + RESTART_WINDOW_MS, by: 'restart' });
      log.info({ tabId }, 'tab close aborted: watchdog checks restored');
      return;
    }
    this.retiredTabs.set(tabId, { until: Date.now() + CLOSING_RETIRE_MS, by: 'close' });
    this.stuckNudgedTabs.delete(tabId);
    log.info({ tabId }, 'tab closing: watchdog checks retired');
  }

  /**
   * `tab-restart` (ADR-0028 §5): the restart reaps the tab's processes as a close
   * does, so `restarting` retires the same checks and takes the tab's registered
   * background jobs (the reap kills them; their exit is no failure). Probes,
   * watches and the status entry stay: the tab id lives on. Each end event is
   * paired with its `restarting` by `restartId`; the checks come back after the
   * last open restart ends, and never over a close's retirement. `failed` gives
   * the jobs back: a process may have outlived the failed reap.
   */
  handleTabRestart(event: Pick<ITabRestartEvent, 'workspaceId' | 'tabId' | 'restartId' | 'phase'>): void {
    const { workspaceId, tabId, restartId, phase } = event;
    if (phase === 'restarting') {
      const open = this.openRestarts.get(tabId) ?? new Set<string>();
      open.add(restartId);
      this.openRestarts.set(tabId, open);
      if (this.retiredTabs.get(tabId)?.by !== 'close') {
        this.retiredTabs.set(tabId, { until: Date.now() + RESTART_WINDOW_MS, by: 'restart' });
      }
      this.stuckNudgedTabs.delete(tabId);
      this.restartJobs.set(restartId, getLivenessManager().takeJobs(workspaceId, tabId).then((jobs) => {
        if (jobs.length > 0) log.info({ tabId, retired: jobs.length, reason: 'tab-restart' }, 'registered background jobs retired');
        return jobs;
      }).catch((err) => {
        log.warn({ tabId, reason: 'tab-restart', err: String(err) }, 'registered background jobs could not be retired');
        return [];
      }));
      log.info({ tabId, restartId }, 'tab restarting: watchdog checks retired');
      return;
    }
    if (phase === 'restarted') this.contextLifecycle.onRestarted(tabId);
    const open = this.openRestarts.get(tabId);
    open?.delete(restartId);
    if (open?.size === 0) this.openRestarts.delete(tabId);
    const jobs = this.restartJobs.get(restartId);
    this.restartJobs.delete(restartId);
    // A tab closed meanwhile has no jobs to watch any more.
    if (phase === 'failed' && jobs && this.tabs.has(tabId)) {
      void jobs.then(async (taken) => {
        // Only a survivor of the reap is given back: a job the restart killed would report a death it caused.
        const alive = await Promise.all(taken.map((job) => getLivenessManager().isJobAlive(job)));
        const survivors = taken.filter((_job, i) => alive[i]);
        for (const job of survivors) await getLivenessManager().registerJob(job);
        if (survivors.length > 0) log.info({ tabId, restored: survivors.length }, 'restart failed: registered background jobs restored');
      }).catch((err) => {
        log.warn({ tabId, err: String(err) }, 'restart failed: registered background jobs could not be restored');
      });
    }
    if (!this.openRestarts.has(tabId) && this.retiredTabs.get(tabId)?.by === 'restart') {
      this.retiredTabs.delete(tabId);
      log.info({ tabId, restartId, phase }, 'tab restart finished: watchdog checks restored');
    }
  }

  /** A fleet-config duration (ADR-0019), read at each pass; the default on any problem. */
  private async fleetDurationMs(
    state: Awaited<ReturnType<typeof readFleetConfig>> | null,
    key: string,
    parse: (raw: string) => number | null,
    fallback: number,
  ): Promise<number> {
    const raw = state ? valueOf(state, key)?.value ?? null : null;
    if (raw === null) return fallback;
    const parsed = parse(raw);
    if (parsed === null) log.warn({ key, value: raw }, 'fleet config value out of range; the default applies');
    return parsed ?? fallback;
  }

  /**
   * The watchdog's derived timers, run by every poll (review r1 finding 2: one
   * mechanism, derived from the recorded stop, so a restart neither loses a
   * pending nudge nor repeats a sent one):
   * - `idle-no-end-line`: ONE nudge per markerless stop with nothing live, once
   *   the tab has stayed on that stop for the idle window (L49). Any newer hook
   *   event that counts (a prompt, a stop, a permission request, a session start)
   *   moves `lastEvent` on, so the record no longer matches; a Claude
   *   `idle_prompt` notification does not.
   * - `long-wait`: ONE nudge per WAITING stretch on a live registered job or an
   *   armed watch that outlasts the backstop (review r1 finding 4). A new
   *   classified stop starts a new stretch.
   */
  private async runWatchdogTimers(now: number): Promise<void> {
    let fleet: Awaited<ReturnType<typeof readFleetConfig>> | null = null;
    try {
      fleet = await readFleetConfig();
    } catch (err) {
      log.warn(`fleet config unreadable; watchdog windows stay at their defaults: ${err instanceof Error ? err.message : err}`);
    }
    const idleMs = await this.fleetDurationMs(fleet, IDLE_NUDGE_CONFIG_KEY, parseIdleNudgeMinutes, IDLE_NUDGE_DEFAULT_MS);
    const waitMs = await this.fleetDurationMs(fleet, WAIT_BACKSTOP_CONFIG_KEY, parseWaitBackstopHours, WAIT_BACKSTOP_DEFAULT_MS);
    // F6 kill switches: unset (or any other value) keeps rows and the payload tail on.
    this.turnEndSourceRow = (fleet ? valueOf(fleet, TURN_END_SOURCE_CONFIG_KEY)?.value : null) !== 'classifier';
    this.stopPayloadIsTail = (fleet ? valueOf(fleet, STOP_PAYLOAD_CONFIG_KEY)?.value : null) !== 'off';
    for (const [tabId, entry] of [...this.tabs]) {
      if (this.isRetired(tabId)) continue;
      if (waitsOnUnknownCount(entry)) await this.recheckUnknownCount(tabId, entry, now);
      if (idleNudgeDue(entry.turnEnd, entry.lastEvent, entry.cliState, idleMs, now)) {
        await this.fireIdleNudge(tabId, entry, now, fleet);
      } else if (longWaitDue(entry.turnEnd, entry.lastEvent, entry.cliState, waitMs, now)) {
        await this.fireLongWait(tabId, entry, now);
      }
    }
  }

  private async fireIdleNudge(
    tabId: string,
    entry: ITabStatusEntry,
    now: number,
    fleet: Awaited<ReturnType<typeof readFleetConfig>> | null,
  ): Promise<void> {
    const record = entry.turnEnd!;
    const seq = record.seq!;
    // Marked before any await: a concurrent pass cannot send it twice.
    entry.turnEnd = { ...record, idleNudgeSentSeq: seq };
    this.persistTurnEnd(entry);
    if (isIdleNudgeExempt(entry.workspaceId, tabId, fleet)) {
      hookLog.debug({ tabId, workspaceId: entry.workspaceId }, 'idle nudge skipped: tab is exempt from idle-no-end-line');
      return;
    }
    const jobs = await this.liveRegisteredJobs(tabId);
    const watches = await this.armedWatches(entry.workspaceId, tabId);
    if (this.tabs.get(tabId) !== entry || entry.lastEvent?.seq !== seq || this.isRetired(tabId)) return;
    if (jobs > 0 || watches > 0) {
      // The tab waits on registered work now; that work reports its own outcome.
      hookLog.debug({ tabId, jobs, watches }, 'idle nudge skipped: the tab now waits on registered work');
      return;
    }
    // The real time since the stop, which after a restart can exceed the window (review r2 nit 2).
    const minutes = Math.round(((now - record.at) / 60_000) * 100) / 100;
    const detail = `${minutes} min ago${record.transcript === false ? ' (its transcript could not be read, so any end line is unknown)' : ''}${
      record.backgroundUnread ? ' (its count of open background tasks could not be read, so it may still wait on work)' : ''}`;
    await this.nudgeOrchestrator(tabId, entry, 'idle-no-end-line', detail, `idle:${seq}`);
  }

  private async fireLongWait(tabId: string, entry: ITabStatusEntry, now: number): Promise<void> {
    const record = entry.turnEnd!;
    const seq = record.seq!;
    entry.turnEnd = { ...record, longWaitSentSeq: seq };
    let jobs: Array<{ pid: number; label?: string | null }> = [];
    try {
      jobs = (await getLivenessManager().statusForTab(tabId)).backgroundJobs.filter(jobHoldsWork);
    } catch {
      jobs = [];
    }
    let watches: Array<{ id: string; target: string; until: string }> = [];
    try {
      watches = (await readWatches()).watches.filter((w) => w.workspaceId === entry.workspaceId && w.tabId === tabId);
    } catch {
      watches = [];
    }
    if (this.tabs.get(tabId) !== entry || entry.lastEvent?.seq !== seq || this.isRetired(tabId)) return;
    // WAITING on the provider's own tasks alone keeps the 15 / 90 min stall rules instead.
    if (jobs.length === 0 && watches.length === 0) return;
    const hours = Math.round(((now - record.at) / 3_600_000) * 10) / 10;
    const named = [
      ...jobs.map((job) => `job pid ${job.pid}${job.label ? ` "${job.label}"` : ''}`),
      ...watches.map((w) => `watch ${w.id} on ${w.target} until ${w.until}`),
    ].slice(0, 5).join(', ');
    await this.nudgeOrchestrator(tabId, entry, 'long-wait', `${hours} h on ${named}`, `long-wait:${seq}`);
  }

  /**
   * The stop record the idle nudge is derived from survives a restart (finding 2). An end-line
   * stop survives too, so the tab still reads as ended on its line after a restart (ADR-0023).
   */
  private persistTurnEnd(entry: ITabStatusEntry): void {
    const record = entry.turnEnd?.kind === 'ready-for-review' || entry.turnEnd?.kind === 'turn-marker'
      ? { ...entry.turnEnd, agentSessionId: entry.agentSessionId ?? null }
      : null;
    updateTabWatchdogTurnEnd(entry.tmuxSession, record).catch((err) => {
      hookLog.debug({ tmuxSession: entry.tmuxSession, err: String(err) }, 'watchdog turn-end persist failed');
    });
  }

  /**
   * A tab restored at boot from a persisted markerless stop gets that stop back
   * as its latest event, so the poll's idle check applies to it (finding 2) —
   * only when the record belongs to the agent session the tab runs now. A
   * record of another session (the agent was relaunched while the server was
   * down) is dropped, on disk too, so a stale stop is never nudged (r2 nit 2).
   */
  private applyRestoredStop(tab: ITab, entry: ITabStatusEntry): void {
    const record = tab.watchdogTurnEnd;
    if (!record) return;
    // An end-line stop also comes back to a tab dismissed to idle after it; it fires no nudge (the
    // idle nudge reads only a `ready-for-review` record, and the marker nudge only a new stop). An
    // idle tab not dismissed since the stop was prompted and interrupted: that line is stale.
    const dismissedAfterStop = typeof tab.dismissedAt === 'number' && tab.dismissedAt >= record.at;
    const kindFits = record.kind === 'ready-for-review'
      ? entry.cliState === 'ready-for-review'
      : record.kind === 'turn-marker'
        && (entry.cliState === 'ready-for-review' || (entry.cliState === 'idle' && dismissedAfterStop));
    const usable = kindFits
      && Number.isSafeInteger(record.seq) && Number.isFinite(record.at)
      && (record.agentSessionId ?? null) === (entry.agentSessionId ?? null);
    if (!usable) {
      hookLog.debug({ tabId: tab.id, recordSession: record.agentSessionId ?? null, session: entry.agentSessionId ?? null }, 'persisted watchdog stop dropped: not this session\'s latest stop');
      updateTabWatchdogTurnEnd(tab.sessionName, null).catch(() => {});
      return;
    }
    const seq = record.seq!;
    entry.turnEnd = { ...record };
    entry.lastEvent = { name: 'stop', at: record.at, seq };
    entry.eventSeq = seq;
    this.hookFloors.raise(tab.id, record.at);
  }

  /**
   * When the tab's current Claude process started, from its session pid file.
   * Background tasks older than it were orphaned by a restart (`--resume`
   * appends to the same transcript) and never report back. Other providers
   * report no background tasks, so they need no cutoff. Measured 2026-09-26:
   * `startedAt` is milliseconds, 1–3 s after the process start, and never
   * rewritten (`evidence/story-15/pidfile-startedat.txt`). Cached for a minute
   * and dropped on a session start.
   */
  private async agentProcessStartedAt(tabId: string, entry: ITabStatusEntry): Promise<number | null> {
    if (runtimeProviderId(entry.agentProviderId, entry.panelType) !== 'claude') return null;
    const cached = this.processStartCache.get(tabId);
    const now = Date.now();
    const stamp = entry.lastResumeOrStartedAt ?? null;
    if (cached && cached.stamp === stamp && now - cached.checkedAt < PROCESS_START_CACHE_MS) return cached.startedAt;
    let startedAt: number | null = null;
    try {
      const provider = getProviderByPanelType(entry.panelType);
      const panePid = await getSessionPanePid(entry.tmuxSession);
      if (provider && panePid) {
        startedAt = (await provider.detectActiveSession(panePid, undefined, { tmuxSession: entry.tmuxSession })).startedAt ?? null;
      }
    } catch {
      startedAt = null;
    }
    this.processStartCache.set(tabId, { startedAt, checkedAt: now, stamp });
    return startedAt;
  }

  private runtimeHandle(entry: ITabStatusEntry): string | null {
    return runtimeHandleFor(
      runtimeProviderId(entry.agentProviderId, entry.panelType),
      { jsonlPath: entry.jsonlPath, sessionId: entry.agentSessionId },
    );
  }

  private async saveSessionHistory(tabId: string, entry: ITabStatusEntry, prevBusySince: number | null | undefined, cancelled: boolean): Promise<void> {
    if (!entry.lastUserMessage) return;

    const provider = entry.agentProviderId ? getProvider(entry.agentProviderId) : getProviderByPanelType(entry.panelType);
    const handle = this.runtimeHandle(entry);
    const stats = handle && provider
      ? await provider.readSessionHistoryStats(handle)
      : null;
    const { workspaces } = await getWorkspaces();
    const ws = workspaces.find((w) => w.id === entry.workspaceId);
    const now = Date.now();
    const startedAt = stats?.firstUserTs ?? prevBusySince ?? now;
    const completedAt = cancelled ? now : (stats?.lastAssistantTs ?? now);
    const duration = cancelled
      ? completedAt - startedAt
      : (stats?.turnDurationMs ?? (completedAt - startedAt));

    const providerId = toSessionHistoryProvider(entry.agentProviderId);
    const historyEntry: ISessionHistoryEntry = {
      id: nanoid(),
      workspaceId: entry.workspaceId,
      workspaceName: ws?.name ?? entry.workspaceId,
      workspaceDir: ws?.directories[0] ?? null,
      tabId,
      providerId,
      agentSessionId: entry.agentSessionId ?? null,
      prompt: stats?.lastUserText ?? entry.lastUserMessage,
      result: stats?.lastAssistantText ?? null,
      startedAt,
      completedAt,
      duration,
      dismissedAt: completedAt,
      toolUsage: stats?.toolUsage ?? {},
      touchedFiles: stats?.touchedFiles ?? [],
      ...(cancelled ? { cancelled: true } : {}),
    };

    await addSessionHistoryEntry(historyEntry);
    this.broadcast({ type: 'session-history:update', entry: historyEntry });
  }

  dismissTab(tabId: string, exclude?: WebSocket): void {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.cliState !== 'ready-for-review') return;

    const dismissedAt = Date.now();
    this.applyCliState(tabId, entry, 'idle', { silent: true });
    entry.dismissedAt = dismissedAt;
    this.persistToLayout(entry);
    this.broadcastUpdate(tabId, entry, exclude);

    updateSessionHistoryDismissedAt(tabId, dismissedAt).then((updated) => {
      if (updated) this.broadcast({ type: 'session-history:update', entry: updated });
    }).catch((err) => {
      log.warn('Failed to update session history dismissedAt: %s', err);
    });
  }

  ackNotificationInput(tabId: string, seq: number): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    if (entry.cliState !== 'needs-input') return;
    if (entry.lastEvent?.name !== 'notification' || entry.lastEvent.seq !== seq) return;

    hookLog.debug({ tabId, seq }, 'ack: needs-input→busy');
    this.applyCliState(tabId, entry, 'busy');
    this.persistToLayout(entry);
    this.broadcastUpdate(tabId, entry);
  }

  // Codex의 SessionStart hook은 첫 사용자 메시지 후에야 발사된다(turn.rs:299).
  // 그 전엔 cliState가 'inactive'에 머물러 WebInputBar가 비활성화되므로
  // dead state. 3-layer 신호로 composer가 입력 받을 준비됐다고 확신될 때
  // 합성 session-start를 트리거해 idle로 진입시킨다.
  private async checkCodexTuiReady(
    entry: ITabStatusEntry,
    checkAgentRunning: () => Promise<boolean>,
  ): Promise<boolean> {
    if (!(await checkAgentRunning())) return false;

    const content = await capturePaneAtWidth(entry.tmuxSession, 80, 24).catch((err) => {
      log.warn('codex tui ready capture failed: %s', err);
      return null;
    });
    if (!content) return false;
    return isCodexTuiReadyContent(content);
  }

  /**
   * The Claude/Grok readiness fallback (story 17): `inactive` (or `startup-prompt`) for longer than
   * READINESS_PROBE_AFTER_MS, the agent process running, and the pane showing an
   * empty composer with no option list over it: `ready`. A trust or imports dialog
   * is not ready: its kind (D14). A first-run picker or any other screen: `other`.
   * No look at the pane (too early, no agent process): `unread`. Never inferred
   * from a persisted `idle` (no process check).
   */
  private async checkAgentPaneReady(
    tabId: string,
    entry: ITabStatusEntry,
    now: number,
    checkAgentRunning: () => Promise<boolean>,
  ): Promise<TPaneProbeReading> {
    // The clock runs only while the agent runs: a tab idling at a shell does not
    // age it, and a relaunch typed at the shell starts it again (review r1: a
    // stale clock probed a booting TUI at +700 ms). A launch through
    // markAgentLaunch is held off by the launch-stamp wait below.
    if (!(await checkAgentRunning())) {
      this.inactiveSeenAt.delete(tabId);
      return 'unread';
    }
    const since = this.inactiveSeenAt.get(tabId);
    if (since === undefined) {
      this.inactiveSeenAt.set(tabId, now);
      return 'unread';
    }
    if (now - since < READINESS_PROBE_AFTER_MS) return 'unread';
    const launch = entry.lastResumeOrStartedAt;
    if (launch !== undefined && now - launch < READINESS_PROBE_AFTER_MS) return 'unread';
    // The pane at its own size: the marker check needs no width, and a resize
    // would pause a narrow viewer on every poll while a trust prompt waits.
    // A remote pane's screen comes from the host's batched capture, read at the next poll (vel-PMX-FU).
    const content = entry.host ? this.takeRemoteCapture(entry.host, entry.tmuxSession) : await capturePaneContent(entry.tmuxSession, { escapes: true });
    if (content === undefined) return 'unread';
    if (!content) return 'other';
    if (paneShowsEmptyComposer(entry.panelType, content)) return 'ready';
    return paneStartupPrompt(entry.panelType, content) ?? 'other';
  }

  /**
   * A probe that read the pane, in `inactive` or `startup-prompt` (D14): a startup dialog moves the tab to
   * `startup-prompt` (or names the new dialog); any other screen moves a `startup-prompt` tab back to
   * `inactive`. Silent, and no orchestrator nudge: the agent did not exit. True when the state changed.
   */
  private applyStartupPromptReading(tabId: string, entry: ITabStatusEntry, reading: TStartupPrompt | 'other', now: number): boolean {
    if (reading === 'other') {
      if (entry.cliState !== 'startup-prompt') return false;
      hookLog.info({ tabId }, 'readiness: startup prompt gone — back to inactive');
      this.applyCliState(tabId, entry, 'inactive', { silent: true, nudge: null });
    } else {
      if (entry.cliState === 'startup-prompt' && entry.startupPrompt?.kind === reading) return false;
      hookLog.info({ tabId, startupPrompt: reading }, 'readiness: the agent waits at a startup prompt');
      if (entry.cliState === 'startup-prompt') entry.startupPrompt = { kind: reading, since: now };
      else this.applyCliState(tabId, entry, 'startup-prompt', { silent: true, nudge: null, startupPrompt: { kind: reading, since: now } });
    }
    this.persistToLayout(entry);
    this.broadcastUpdate(tabId, entry);
    return true;
  }

  /**
   * After a probe's awaits: the tab is still this entry, still in the probed state, and no
   * event arrived meanwhile. A prompt-submit or notification in that window must
   * not be overwritten by the synthetic session start (a false turn end).
   */
  private stillAt(tabId: string, entry: ITabStatusEntry, probedState: TCliState, seq: number | undefined): boolean {
    return this.tabs.get(tabId) === entry && entry.cliState === probedState && entry.eventSeq === seq;
  }

  /** As {@link stillAt} for an `inactive` tab (the Codex TUI detector). */
  private stillInactiveAt(tabId: string, entry: ITabStatusEntry, seq: number | undefined): boolean {
    return this.stillAt(tabId, entry, 'inactive', seq);
  }

  /** A hook or launch bound the session: the poll no longer owns it, and a write in flight does not reclaim it. */
  private releasePollBinding(tabId: string): void {
    this.pollBoundSessions.delete(tabId);
    this.sessionBindingEpoch.set(tabId, (this.sessionBindingEpoch.get(tabId) ?? 0) + 1);
  }

  /**
   * Persist a session id the poll detected when no hook bound one, so `tab
   * status` / `tab list` show it and it survives a restart (L8: the binding
   * lived in memory only). A hook's or a launch's binding is never overwritten.
   */
  private persistPolledSession(tabId: string, tab: ITab, provider: IAgentProvider | null, jsonlPath: string | null): void {
    const detected = provider?.sessionIdFromJsonlPath(jsonlPath) ?? null;
    if (!provider || !detected) return;
    const persisted = provider.readSessionId(tab);
    if (persisted === detected) return;
    if (persisted && this.pollBoundSessions.get(tabId) !== persisted) return;
    // Ownership is recorded only once the write lands: a failed move leaves the
    // old id in the layout, and the next poll must still be allowed to retry it.
    // A hook or launch binding during the write wins: the epoch moved.
    const epoch = this.sessionBindingEpoch.get(tabId) ?? 0;
    this.updateAgentState(tab.sessionName, provider, { sessionId: detected }).then(() => {
      if ((this.sessionBindingEpoch.get(tabId) ?? 0) !== epoch) return;
      this.pollBoundSessions.set(tabId, detected);
      hookLog.debug({ tabId, sessionId: detected }, 'session id bound by poll — persisted');
    }).catch((err) => {
      log.warn(`poll session persist failed: ${err instanceof Error ? err.message : err}`);
    });
  }

  async recoverUnknownIfPending(tabId: string): Promise<{ recovered: boolean; reason?: string }> {
    const entry = this.tabs.get(tabId);
    if (!entry) return { recovered: false, reason: 'no-entry' };
    if (entry.cliState !== 'unknown') return { recovered: false, reason: 'not-unknown' };

    const content = await capturePaneAtWidth(entry.tmuxSession, 120, 50).catch((err) => {
      log.warn('recoverUnknownIfPending capture failed: %s', err);
      return null;
    });
    if (!content) return { recovered: false, reason: 'capture-failed' };

    const { options } = parsePermissionOptions(content);
    if (options.length === 0) return { recovered: false, reason: 'no-options' };

    const now = Date.now();
    const seq = (entry.eventSeq ?? 0) + 1;
    entry.eventSeq = seq;
    entry.lastEvent = { name: 'notification', at: now, seq };

    hookLog.debug({ tabId, seq, options: options.length }, 'recover unknown→needs-input from pane capture');
    this.applyCliState(tabId, entry, 'needs-input', { silent: true });
    this.persistToLayout(entry);
    this.broadcastUpdate(tabId, entry);
    return { recovered: true };
  }

  private findTabIdBySession(tmuxSession: string): string | undefined {
    for (const [tabId, entry] of this.tabs) {
      if (entry.tmuxSession === tmuxSession) return tabId;
    }
    return undefined;
  }

  /** The tab a hook's tmux session belongs to, as the messaging directory records it (ADR-0050); null when none. */
  tabForTmuxSession(tmuxSession: string): { tabId: string; workspaceId: string; panelType: TPanelType | undefined; host: string | null; agentSessionId: string | null } | null {
    const tabId = this.findTabIdBySession(tmuxSession);
    const entry = tabId ? this.tabs.get(tabId) : undefined;
    if (!tabId || !entry) return null;
    return { tabId, workspaceId: entry.workspaceId, panelType: entry.panelType, host: entry.host ?? null, agentSessionId: entry.agentSessionId ?? null };
  }

  /** The agent session a tab's pane is bound to, or null when none is bound (or no tab owns the pane). */
  /** The tmux session of the tab bound to an agent session, or null when no tab is bound to it. */
  tmuxSessionForAgentSession(agentSessionId: string): string | null {
    for (const entry of this.tabs.values()) {
      if (entry.agentSessionId === agentSessionId) return entry.tmuxSession;
    }
    return null;
  }

  agentSessionIdForTmuxSession(tmuxSession: string): string | null {
    const tabId = this.findTabIdBySession(tmuxSession);
    return tabId ? this.tabs.get(tabId)?.agentSessionId ?? null : null;
  }

  /** The transcript path the tab of `tmuxSession` holds, or null. */
  jsonlPathForTmuxSession(tmuxSession: string): string | null {
    const tabId = this.findTabIdBySession(tmuxSession);
    return tabId ? this.tabs.get(tabId)?.jsonlPath ?? null : null;
  }

  /** The tab as `purplemux done` sees it (F6): its workspace, panel, host and bound agent session. */
  turnEndTab(workspaceId: string, tabId: string): ITurnEndTab | null {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.workspaceId !== workspaceId) return null;
    return { workspaceId, panelType: entry.panelType, host: entry.host ?? undefined, agentSessionId: entry.agentSessionId };
  }

  /**
   * Decide a live or replayed Claude stop before it is applied (F6, F10 steps 1-2). A `block` is not applied: the
   * hook prints it and the agent continues the turn. Any other decision is applied by `applyStopTurnEnd`.
   */
  async decideClaudeStop(tmuxSession: string, payload: IStopPayload, replayedAt?: number): Promise<TStopDecision> {
    const tabId = this.findTabIdBySession(tmuxSession);
    const entry = tabId ? this.tabs.get(tabId) : undefined;
    if (!tabId || !entry) return { kind: 'classifier', why: 'no tab for the session' };
    return this.stopGate.decide(tabId, {
      workspaceId: entry.workspaceId,
      agentSessionId: entry.agentSessionId,
      host: entry.host,
      providerId: getProviderByPanelType(entry.panelType)?.id ?? entry.panelType ?? 'unknown',
    }, payload, replayedAt);
  }

  /** Open work that makes a markerless stop a WAITING one; null when any part of it cannot be read. */
  private async openWorkForStop(tabId: string): Promise<number | null> {
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    try {
      const jobs = (await getLivenessManager().statusForTab(tabId)).backgroundJobs.filter(jobHoldsWork).length;
      const watches = (await readWatches()).watches.filter((w) => w.workspaceId === entry.workspaceId && w.tabId === tabId).length;
      if (jobs + watches > 0) return jobs + watches;
      const provider = getProviderByPanelType(entry.panelType);
      const handle = this.runtimeHandle(entry);
      if (!provider || !handle) return null;
      const snapshot = await provider.readRuntimeSnapshot(handle, {
        force: true, tasksSince: await this.agentProcessStartedAt(tabId, entry), withBackground: true,
      });
      return snapshot.transcriptRead === false ? null : snapshot.openBackgroundTasks ?? null;
    } catch {
      return null;
    }
  }

  /** The classifier's background count (`backgroundCountOf`). A refused ledger read is logged once per tab and transcript. */
  private backgroundCount(tabId: string, handle: string | null, snapshot: IAgentRuntimeSnapshot | null): number | null {
    const count = backgroundCountOf(snapshot);
    const key = `${tabId}\0${handle ?? ''}`;
    if (count === null && !this.unknownCountLogged.has(key)) {
      this.unknownCountLogged.add(key);
      // The transcript's path stays in the key only: the line names the tab and the error code (#215 r2 (3)).
      log.info({ tabId, reason: snapshot?.backgroundUnreadReason ?? null }, 'background task ledger could not be read: the count is unknown');
    }
    return count;
  }

  private forgetUnknownCount(tabId: string): void {
    this.unknownCountReadAt.delete(tabId);
    for (const key of this.unknownCountLogged) if (key.startsWith(`${tabId}\0`)) this.unknownCountLogged.delete(key);
  }

  /** A stop with no end line may still ask the owner something: the curator flags it, in shadow (ADR-0038 §2). */
  private flagUnmarkedTurnEnd(tabId: string, entry: ITabStatusEntry, tail: string | null | undefined, snapshot: IAgentRuntimeSnapshot | null): void {
    const sourceId = entry.agentSessionId && snapshot?.lastAssistantUuid ? `${entry.workspaceId}/${entry.agentSessionId}/${snapshot.lastAssistantUuid}` : null;
    void import('@/lib/curator-service').then((curator) => curator.curatorOnUnmarkedTurnEnd(entry.workspaceId, tabId, tail, sourceId))
      .catch((err: unknown) => log.warn({ tabId }, `curator turn-end hook not loaded: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * A WAITING stop on a background count that could not be read (`waitsOnUnknownCount`) has nothing that wakes the tab
   * when the count is really 0 (#215 r1 (1)). The poll reads the ledger again, at most once per UNKNOWN_COUNT_REREAD_MS:
   * - a count that reads, or registered work, classifies the stop again with the classifier of the stop: open work keeps
   *   it WAITING with the new count; none makes it ready-for-review, as the stop would have been;
   * - a count still unknown UNKNOWN_COUNT_FALLBACK_MS after the stop falls back to ready-for-review with the count null
   *   (story 37). Its idle nudge says that the count is unknown, unless the stuck nudge of the busy stretch said it
   *   already, and an orchestrator tab gets its heartbeat back.
   * The stop's own time stays, so the idle window counts from the stop. A newer event owns the tab: nothing changes.
   */
  private async recheckUnknownCount(tabId: string, entry: ITabStatusEntry, now: number): Promise<void> {
    const record = entry.turnEnd!;
    const due = now - record.at >= UNKNOWN_COUNT_FALLBACK_MS;
    const readAt = this.unknownCountReadAt.get(tabId);
    if (!due && readAt !== undefined && now - readAt < UNKNOWN_COUNT_REREAD_MS) return;
    this.unknownCountReadAt.set(tabId, now);
    const provider = getProviderByPanelType(entry.panelType);
    const handle = this.runtimeHandle(entry);
    let snapshot: IAgentRuntimeSnapshot | null = null;
    if (provider && handle) {
      try {
        await syncRemoteTranscript(entry.tmuxSession).catch(() => false);
        snapshot = await provider.readRuntimeSnapshot(handle, {
          force: true, tasksSince: await this.agentProcessStartedAt(tabId, entry), withBackground: true,
        });
      } catch (err) {
        hookLog.debug({ tabId, err: String(err) }, 'background count re-read failed: the count stays unknown');
      }
    }
    const liveRegisteredJobs = await this.liveRegisteredJobs(tabId);
    const armedWatches = await this.armedWatches(entry.workspaceId, tabId);
    // No await past this point: a newer event, even a newer stop, owns the tab.
    if (this.tabs.get(tabId) !== entry || entry.turnEnd !== record || !waitsOnUnknownCount(entry) || this.isRetired(tabId)) return;
    const read = snapshot !== null && snapshot.transcriptRead !== false;
    const classified = classifyTurnEnd({
      // The stop carried no end line, or it would not be WAITING; a later end line comes with its own stop.
      tail: undefined,
      transcript: read,
      openBackgroundTasks: read ? this.backgroundCount(tabId, handle, snapshot) : null,
      liveRegisteredJobs,
      armedWatches,
    });
    if (classified.kind === 'waiting' && (classified.openBackgroundTasks !== null || liveRegisteredJobs > 0 || armedWatches > 0)) {
      entry.turnEnd = {
        ...record,
        openBackgroundTasks: classified.openBackgroundTasks, liveRegisteredJobs, armedWatches,
      };
      this.unknownCountReadAt.delete(tabId);
      hookLog.debug({ tabId, ...entry.turnEnd }, 'background count read again: still waiting');
      this.broadcastUpdate(tabId, entry);
      return;
    }
    if (classified.kind === 'waiting' && !due) return;
    const fellBack = classified.kind === 'waiting';
    // A stuck nudge of this busy stretch already said that the count is unknown: the stop gets no second nudge.
    const stuckSaidIt = fellBack && this.stuckNudgedTabs.has(tabId);
    entry.turnEnd = {
      kind: 'ready-for-review', at: record.at, seq: record.seq, transcript: true,
      openBackgroundTasks: fellBack ? null : 0, liveRegisteredJobs, armedWatches,
      ...(fellBack ? { backgroundUnread: true } : {}),
      ...(stuckSaidIt ? { idleNudgeSentSeq: record.seq } : {}),
    };
    this.unknownCountReadAt.delete(tabId);
    log.info({ tabId, waitedMs: now - record.at }, fellBack
      ? 'background count still unknown after the fallback window: ready-for-review'
      : 'background count read again: nothing open, ready-for-review');
    this.flagUnmarkedTurnEnd(tabId, entry, snapshot?.lastAssistantTail, snapshot);
    this.applyCliState(tabId, entry, 'ready-for-review', { nudge: null });
    this.persistToLayout(entry);
    this.persistTurnEnd(entry);
    this.broadcastUpdate(tabId, entry);
  }

  /**
   * Classify a `stop` before announcing it (ADR-0018). A marker line
   * (`DONE:` …) becomes a `turn-marker` nudge carrying it. No marker and open
   * background work — the provider's own tasks, read from the whole transcript,
   * or a live registered `tab bg` job — is WAITING: the tab stays busy and no
   * nudge goes out, because the harness wakes the worker when the work returns
   * (measured 2026-09-26: 95 of 108 READY nudges in one hour were such waits).
   * Otherwise today's ready-for-review. A transcript that cannot be read falls
   * back to the plain transition, so a broken transcript never hides a real
   * finish (story 37). A readable transcript whose background ledger cannot be
   * read is WAITING on an unknown count: the poll reads the ledger again and
   * falls back after UNKNOWN_COUNT_FALLBACK_MS (`recheckUnknownCount`).
   */
  private async applyStopTurnEnd(tabId: string, entry: ITabStatusEntry, tmuxSession: string, replayedAt?: number): Promise<void> {
    const stopSeq = entry.lastEvent?.seq;
    // F6 (F10 steps 1-2): taken before any await, so a later stop never applies this one's decision or message.
    const stopDecision = this.stopGate.take(tabId);
    const payloadTail = this.stopGate.takeTail(tabId, entry.agentSessionId);
    // A stop on a tab already ready-for-review makes no transition, so its end
    // line is sent here, unless it repeats the line the tab already reported
    // (a second stop event of the same turn).
    const previous = entry.turnEnd;
    let snapshot: IAgentRuntimeSnapshot | null = null;
    try {
      if (!this.runtimeHandle(entry)) await this.resolveAndWatchJsonl(tabId, tmuxSession);
      const provider = getProviderByPanelType(entry.panelType);
      const handle = this.runtimeHandle(entry);
      if (provider && handle) {
        const read = async () => {
          // A remote tab's copy is brought up to date before each read (ADR-0022).
          await syncRemoteTranscript(tmuxSession).catch(() => false);
          return provider.readRuntimeSnapshot(handle, {
            force: true,
            tasksSince: await this.agentProcessStartedAt(tabId, entry),
            withBackground: true,
          });
        };
        snapshot = await read();
        // The Stop hook can fire before the final entry reaches the file.
        if (!snapshot.idle || !snapshot.lastAssistantTail) {
          await new Promise((resolve) => setTimeout(resolve, STOP_SETTLE_MS));
          snapshot = await read();
        }
      }
    } catch (err) {
      hookLog.debug({ tabId, err: String(err) }, 'turn-end read failed; treating stop as ready');
    }
    const liveRegisteredJobs = await this.liveRegisteredJobs(tabId);
    const armedWatches = await this.armedWatches(entry.workspaceId, tabId);

    const current = this.tabs.get(tabId);
    if (!current || current !== entry) return;
    // A newer event — even a newer stop — owns the tab now.
    if (entry.lastEvent?.name !== 'stop' || entry.lastEvent.seq !== stopSeq) return;
    // Each classified stop opens a new wait: a WAITING chain never leaves busy,
    // so the one-stuck-nudge-per-busy-stretch latch re-arms here.
    this.stuckNudgedTabs.delete(tabId);

    const turnError = snapshot?.lastTurnError ?? null;
    if (turnError && turnError.class !== 'other') {
      this.applyTurnError(tabId, entry, turnError, stopSeq);
      this.persistTurnEnd(entry);
      return;
    }
    // A clean stop (or an unclassified error) ends any error episode, and a
    // resume not yet typed is withdrawn: it would be stale.
    this.closeTurnErrorEpisode(tabId, entry, 'episode-closed');
    // A turn the provider answered, read from the transcript, proves the provider (on this host) answers again.
    if (!turnError && snapshot && snapshot.transcriptRead !== false && snapshot.lastAssistantTail && !snapshot.interrupted) {
      // The stop's own time (this server's clock for a live stop): a remote transcript's clock may lag ours.
      this.noteProviderAnswered(tabId, entry, entry.lastEvent?.at ?? Date.now());
    }

    // F10 step 1: the stop's own message is the tail; the transcript read stays for the background counts, and a
    // difference between the two is logged (the shadow that measures the transcript race).
    const tail = payloadTail ?? snapshot?.lastAssistantTail;
    if (payloadTail !== null && snapshot?.lastAssistantTail !== undefined
      && extractTurnMarker(payloadTail)?.join('\n') !== extractTurnMarker(snapshot.lastAssistantTail)?.join('\n')) {
      log.info({ tabId, payload: extractTurnMarker(payloadTail)?.at(-1) ?? null, transcript: extractTurnMarker(snapshot.lastAssistantTail)?.at(-1) ?? null },
        'stop payload shadow: the transcript tail reads another end line');
    }
    const classified = classifyTurnEnd({
      tail,
      // An empty snapshot from an unreadable transcript is not a read (story 37).
      transcript: snapshot !== null && snapshot.transcriptRead !== false,
      openBackgroundTasks: this.backgroundCount(tabId, this.runtimeHandle(entry), snapshot),
      liveRegisteredJobs,
      armedWatches,
    });
    // F10 step 2 (party ruling SIMPLIFY): ONE precedence order, evaluated once, here, against E, the end line this stop
    // applies (`tail`): the higher rank wins, NEEDS-DECISION > BLOCKED > the rest, and on equal rank the row wins. A row
    // that loses is consumed and kept. The classifier's own verdict is the shadow of the row (7 days).
    let turnEnd = classified;
    let decisionTail = tail;
    if (stopDecision?.kind === 'row' && this.stopGate.consume(stopDecision.row)) {
      const row = stopDecision.row;
      const lineMarker = classified.kind === 'turn-marker' ? tailMarker(classified.lines.at(-1)) : null;
      if (row.verdict !== 'UNREPORTED' && resolveTurnEnd(row.verdict, lineMarker) === 'line') {
        log.info({ tabId, row: row.verdict, line: lineMarker }, 'turn-end precedence: the end line escalates beyond the row');
      } else {
        if (lineMarker !== row.verdict) {
          log.info({ tabId, row: row.verdict, classifier: lineMarker ?? classified.kind }, 'turn-end shadow: the classifier reads another verdict than the row');
        }
        const line = synthesizeLine(row);
        turnEnd = { kind: 'turn-marker', lines: [line] };
        decisionTail = line;
      }
    } else if (stopDecision?.kind === 'unreported') {
      try {
        this.stopGate.writeUnreported(entry, tabId, stopDecision.reason, stopDecision.turnId);
      } catch (err) {
        log.warn({ tabId, err: err instanceof Error ? err.message : String(err) }, 'UNREPORTED turn-end row not written');
      }
    }
    if (turnEnd.kind !== 'turn-marker') {
      // One end line carries one marker (D28): a refused line opens nothing, and it is logged with its text.
      const read = readTurnEnd(tail);
      if (read?.kind === 'refused') log.warn({ tabId, line: read.line, reason: read.reason }, 'end line refused: it holds two turn markers, one of them NEEDS-DECISION, so it is no end line');
    }
    // HANDOFF-READY answers a ROTATE; the check itself waits for the prompt (ADR-0036 §2).
    this.contextLifecycle.onTurnEnd(tabId, tail);
    // A replayed stop ended its turn when it happened, so the idle clocks start there.
    const at = replayedAt ?? Date.now();
    if (turnEnd.kind === 'waiting') {
      entry.turnEnd = {
        kind: 'waiting', at, seq: stopSeq,
        openBackgroundTasks: turnEnd.openBackgroundTasks, liveRegisteredJobs: turnEnd.liveRegisteredJobs, armedWatches: turnEnd.armedWatches,
      };
      hookLog.debug({ tabId, ...entry.turnEnd }, turnEnd.openBackgroundTasks === null
        ? 'stop whose background work could not be counted: waiting, no nudge'
        : 'stop with open background work: waiting, no nudge');
      if (entry.cliState !== 'busy') this.applyCliState(tabId, entry, 'busy', { silent: true });
      this.persistToLayout(entry);
      this.persistTurnEnd(entry);
      this.broadcastUpdate(tabId, entry);
      // A stop waiting only on watches is at its prompt for a rotation (consult 10-C1).
      this.contextLifecycle.onIdle(tabId);
      return;
    }
    // Whatever its reportOn, a NEEDS-DECISION turn reaches the owner as a Mission Control item (ADR-0041). The item
    // opens before the nudge, so the nudge names it and the orchestrator never copies the question (review r1, R1).
    // A tab with a reportsTo asks that tab, never the owner (D28, SO-6): only a tab with no reportsTo opens an item.
    let decision: INeedsDecisionResult = { note: '', mustReach: false, asker: null };
    const endLine = turnEnd.kind === 'turn-marker' ? turnEnd.lines.at(-1) : undefined;
    if (stopSeq !== undefined && endLine?.startsWith('NEEDS-DECISION:')) {
      const reportsTo = entry.reportsTo && entry.reportsTo !== tabId ? entry.reportsTo : null;
      const routed = reportsTo ? await this.routeNeedsDecisionToReportsTo(tabId, entry, reportsTo, decisionTail, endLine) : null;
      // A question never vanishes (review r1, 1): with no live tab to take it, it opens today's owner item.
      decision = routed ?? await this.openNeedsDecision(tabId, entry, decisionTail, endLine, stopSeq, at,
        previous?.at ?? entry.busySince ?? at, reportsTo ? `reports-to target unavailable: ${reportsTo} is gone or halted, and no live orchestrator can take it` : undefined);
      if (this.tabs.get(tabId) !== entry || entry.lastEvent?.name !== 'stop' || entry.lastEvent.seq !== stopSeq) return;
    }
    if (turnEnd.kind === 'turn-marker') {
      entry.turnEnd = { kind: 'turn-marker', at, seq: stopSeq, marker: turnEnd.lines };
    } else {
      // What the classifier saw, so `tab status` explains a READY nudge (story 37).
      entry.turnEnd = {
        kind: 'ready-for-review', at, seq: stopSeq, transcript: turnEnd.transcript,
        // null: the background ledger was not read, which differs from "read, nothing open".
        openBackgroundTasks: snapshot?.openBackgroundTasks ?? null, liveRegisteredJobs, armedWatches,
      };
      this.flagUnmarkedTurnEnd(tabId, entry, tail, snapshot);
      if (!turnEnd.transcript && !this.transcriptFallbackLogged.has(tabId)) {
        this.transcriptFallbackLogged.add(tabId);
        log.info({ tabId, panelType: entry.panelType }, 'no transcript for turn-end classification; ready-for-review fallback');
      }
    }
    // Only an end line nudges at once (L49); a stop without one waits out the idle window.
    // A marker outside the tab's `reportOn` is recorded like any other and nudges nobody (ADR-0025).
    // A question no item took must reach the orchestrator that is told to open it, whatever the reportOn (ADR-0041 §2).
    const forwarded = turnEnd.kind === 'turn-marker' && (reportOnAdmits(entry.reportOn, turnEnd.lines) || decision.mustReach);
    if (turnEnd.kind === 'turn-marker' && !forwarded) {
      this.reportOnFiltered += 1;
      log.info({ tabId, marker: turnEnd.lines.at(-1), reportOn: entry.reportOn, filtered: this.reportOnFiltered }, 'turn-marker nudge withheld: the marker is outside the tab\'s reportOn');
    }
    const nudge = forwarded && turnEnd.kind === 'turn-marker'
      ? { kind: 'turn-marker' as const, detail: `${turnEnd.lines.join('\n')}${decision.note}`, ...(decision.target ? { target: decision.target } : {}) }
      : null;
    const toTarget = decision.asker?.ifUnheard && nudge !== null
      && (decision.target !== undefined || await this.hasEscalationTarget(tabId, entry));
    if (this.tabs.get(tabId) !== entry || entry.lastEvent?.name !== 'stop' || entry.lastEvent.seq !== stopSeq) return;
    // A tab already ready-for-review that ends on the same marker again sends no second nudge: the repeat filter.
    // An identical consecutive BLOCKED marker across turns (e.g. a human-blocked worker woken by a note and ending on
    // the same BLOCKED line again) also sends no duplicate nudge until its turn end changes.
    const repeat = previous?.kind === 'turn-marker' && turnEnd.kind === 'turn-marker'
      && previous.marker?.join('\n') === turnEnd.lines.join('\n')
      && (entry.cliState === 'ready-for-review' || lastTurnMarker(turnEnd.lines) === 'BLOCKED');
    const sent = repeat ? null : nudge;
    // The note reached a tab only if the nudge that survives the repeat filter goes out to a target (review r1,
    // finding 4; #521): a held-back repeat carries no note, so the asker hears it itself.
    const askerHeard = toTarget && sent !== null;
    if (entry.cliState !== 'ready-for-review') {
      this.applyCliState(tabId, entry, 'ready-for-review', { nudge: sent });
      this.persistToLayout(entry);
    } else if (sent) {
      this.nudgeOrchestrator(tabId, entry, sent.kind, sent.detail, undefined, decision.target).catch((err) => {
        log.warn(`orchestrator nudge failed: ${err instanceof Error ? err.message : err}`);
      });
    }
    this.persistTurnEnd(entry);
    this.broadcastUpdate(tabId, entry);
    // After the stop is recorded: the notice starts a turn, whose prompt-submit must not race this stop (story 36).
    if (decision.asker && !askerHeard) this.tellAsker(tabId, entry, decision.asker.lineKey, decision.asker.notice);
  }

  private async hasEscalationTarget(tabId: string, entry: ITabStatusEntry): Promise<boolean> {
    const ws = await getWorkspaceByIdCached(entry.workspaceId);
    return !!ws && this.escalationTarget(tabId, entry, ws) !== null;
  }

  /**
   * The asking tab hears of its own NEEDS-DECISION line as an urgent Mission Control event (story 36, D1): the item
   * that opened when no nudge carries the note, or why none opened. Once per line, notice and id a day, so the line the
   * tab repeats while it waits (SO-6) never wakes it in a loop, while the open that follows a not-opened is still told.
   */
  private tellAsker(tabId: string, entry: ITabStatusEntry, lineKey: string, notice: TNeedsDecisionAskerNotice): void {
    if (this.isRetired(tabId)) return;
    // The kind keeps an `answered` or `revised` notice apart from the `item` notice of the same id (story PM-2).
    const key = `${lineKey}:${notice.kind}:${'itemId' in notice ? notice.itemId : ''}`;
    if (onceADay(needsDecisionAskerNotices(), key, Date.now()) !== null) return;
    void this.tabEvents.route({
      workspaceId: entry.workspaceId, tabId, kind: 'mission', text: needsDecisionAskerNotice(notice), class: classifyWake('mission'),
    }).catch((err) => log.warn(`NEEDS-DECISION notice to ${tabId} failed: ${err instanceof Error ? err.message : err}`));
  }

  /**
   * A NEEDS-DECISION line of a tab with a reportsTo (D28): the question belongs to that tab, so no owner item opens and no
   * owner push goes out. The recipient is the reportsTo while it is a live agent tab not halted by a usage limit, else a
   * live, un-halted orchestrator; the nudge goes to it whatever the tab's reportOn. With neither, null: the caller opens
   * today's owner item, so the question never vanishes (review r1, 1).
   */
  private async routeNeedsDecisionToReportsTo(
    tabId: string, entry: ITabStatusEntry, reportsTo: string, tail: string | null | undefined, markerLine: string,
  ): Promise<INeedsDecisionResult | null> {
    const full = lastTurnLine(tail);
    const line = full?.line.startsWith('NEEDS-DECISION:') ? full.line : markerLine;
    const ws = await getWorkspaceByIdCached(entry.workspaceId);
    const takes = (candidate: string | null | undefined): candidate is string =>
      !!candidate && candidate !== tabId && this.isLiveAgentTab(candidate) && !this.isHaltedByUsageLimit(candidate);
    const live = this.liveReportsTo(tabId, entry);
    const orch = ws?.orchestration?.enabled ? ws.orchestration.orchestratorTabId : null;
    const target = takes(live) ? live : takes(orch) ? orch : null;
    if (!target) {
      log.warn({ tabId, reportsTo, line }, 'NEEDS-DECISION of a tab with reportsTo: reports-to target unavailable and no live orchestrator; the owner item opens');
      return null;
    }
    log.info({ tabId, reportsTo, target, line }, 'NEEDS-DECISION of a tab with reportsTo: sent to that tab, no owner item (D28)');
    const by = target === reportsTo ? 'you' : `you, the orchestrator (${reportsTo} cannot take it)`;
    return {
      note: ` [no owner item: this tab reports to ${reportsTo}, so its NEEDS-DECISION is answered by ${by}, never sent to the owner (SO-6); answer it, or ask the owner on your own end line]`,
      mustReach: true,
      target,
      asker: null,
    };
  }

  /**
   * Open the turn's NEEDS-DECISION item (ADR-0041 §2) and return what the orchestrator's nudge says of it. The question
   * is built from the whole last line of the tail, not the marker line clipped for the nudge (review r1, R2). When no
   * item opens, the orchestrator is told to open it when it can act; otherwise the owner gets one push (confirm F1).
   */
  private async openNeedsDecision(
    tabId: string, entry: ITabStatusEntry, tail: string | null | undefined, markerLine: string, stopSeq: number, stopAt: number,
    turnStartedAt: number, fallbackReason?: string,
  ): Promise<INeedsDecisionResult> {
    const full = lastTurnLine(tail);
    const { line, complete } = full?.line.startsWith('NEEDS-DECISION:') ? full : { line: markerLine, complete: false };
    const stop = {
      workspaceId: entry.workspaceId, tabId, tabName: entry.tabName, line, lineComplete: complete, stopSeq, stopAt, turnStartedAt,
      ...(fallbackReason ? { fallbackReason } : {}),
    };
    let outcome: TNeedsDecisionOutcome;
    try {
      outcome = await openNeedsDecisionItem(await needsDecisionDeps(), stop);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      log.error(`NEEDS-DECISION opener unavailable for ${tabId}: ${detail}`);
      outcome = { opened: false, reason: 'error', itemId: stableNeedsDecisionItemId(stop, Date.now(), () => false).itemId, detail };
    }
    if (!outcome.opened && outcome.reason === 'not-needs-decision') return { note: '', mustReach: false, asker: null };
    const lineKey = needsDecisionLineKey(entry.workspaceId, tabId, line);
    // No `?`: the opener refused and logged it (D28). No push and no "open it yourself" note: the line asks nothing.
    if (!outcome.opened && outcome.reason === 'no-question') {
      return {
        note: ' [no MC item: the NEEDS-DECISION line holds no question mark, so the server opened nothing and told no one]',
        mustReach: false,
        asker: { lineKey, notice: { kind: 'no-question' }, ifUnheard: true },
      };
    }
    const ws = await getWorkspaceByIdCached(entry.workspaceId);
    const askerIsOrchestrator = (ws?.orchestration?.orchestratorTabId ?? null) === tabId;
    // The note rides the nudge to the escalation target; when that nudge does not go out, the asker hears it itself.
    // `ifUnheard: false`: the asker hears it even when the nudge goes out, because only the asker can act on it.
    const itemNotice = (ifUnheard: boolean): INeedsDecisionResult['asker'] => {
      const notice = needsDecisionItemNotice(outcome, askerIsOrchestrator);
      return notice ? { lineKey, notice, ifUnheard } : null;
    };
    if (outcome.opened) {
      return {
        note: ` [MC item ${outcome.itemId} opened for the owner by the server: do not open another]`,
        mustReach: false,
        asker: itemNotice(true),
      };
    }
    switch (outcome.reason) {
      // Rule 5, block mode: only the owner's chat opens an item for the owner. No push and no "open it yourself": the
      // orchestrator hears that the question is not in Mission Control, and the asker hears why.
      case 'owner-gate-refused':
        return {
          note: ` [no MC item: refused by the owner gate (only the owner's chat opens an item for the owner): ${outcome.finding.measured}; expected ${outcome.finding.expected}. The owner has not been told.]`,
          mustReach: false,
          asker: itemNotice(false),
        };
      case 'already-open':
        // PM-2 round 2: a held `[new]` line is a question outside Mission Control, so the orchestrator must hear it.
        if (outcome.heldNew) {
          return {
            note: ` [MC item ${outcome.itemId} already open for the owner: do not open another; this [new] line is held and is not in Mission Control: the tab's [new] question ${outcome.itemId} is still open]`,
            mustReach: true,
            asker: itemNotice(false),
          };
        }
        return { note: ` [MC item ${outcome.itemId} already open for the owner: do not open another]`, mustReach: false, asker: itemNotice(!outcome.openIds) };
      case 'asked-this-turn': return { note: ` [MC item ${outcome.itemId} opened by the tab this turn: handle it as any worker item]`, mustReach: false, asker: null };
      // Story PM-2 (D50): the tab's open item now asks this line. Only the asker can add `[new]`, so it always hears.
      case 'revised':
        return {
          note: ` [MC item ${outcome.itemId} revised for the owner by the server (revision ${outcome.revision}): do not open another]`,
          mustReach: false,
          asker: itemNotice(false),
        };
      // Story PM-2 (D51): the owner already answered; nothing opens, and the asker gets the answer again.
      case 'answered': {
        const delivered = outcome.answer.delivery.state === 'submitted' || outcome.answer.delivery.state === 'acknowledged';
        const tail = delivered ? 'relay the answer' : needsDecisionDeliveryText(outcome.answer, false).replace(/^D/, 'd');
        // PM-2 round 2: a `[new]` line held until this answered `[new]` question's answer is acknowledged.
        const held = outcome.heldNew ? ' this [new] line is held until that answer is acknowledged;' : '';
        return {
          note: ` [MC item ${outcome.itemId} already answered by the owner: no new item;${held} ${tail}]`,
          mustReach: !!outcome.heldNew,
          asker: itemNotice(false),
        };
      }
    }
    log.warn({ tabId, ...outcome }, 'NEEDS-DECISION opened no Mission Control item');
    const orchestratorTabId = ws?.orchestration?.orchestratorTabId ?? null;
    const notOpened = (fate: string): INeedsDecisionResult['asker'] => ({
      lineKey,
      ifUnheard: false,
      notice: {
        kind: 'not-opened', reason: outcome.reason, itemId: outcome.itemId, detail: outcome.detail, fate,
        askerIsOrchestrator: orchestratorTabId === tabId,
      },
    });
    // (i) A live orchestrator that gets this tab's escalations can open the item: it is told to, the owner is not.
    if (ws && outcome.reason !== 'no-orchestrator' && orchestratorTabId && orchestratorTabId !== tabId
      && this.escalationTarget(tabId, entry, ws) === orchestratorTabId && this.isLiveAgentTab(orchestratorTabId)) {
      return {
        note: ` [no MC item (${outcome.reason}): open it yourself: resume or start your Mission Control run, then open item ${outcome.itemId} from this line with your human review. The owner has not been told.]`,
        mustReach: true,
        asker: notOpened(`your orchestrator ${orchestratorTabId} was told to open it and holds the line now: do not repeat the line`),
      };
    }
    // (ii) No tab can act: one push per line a day, never awaited.
    const fate = this.pushNeedsDecision(tabId, entry, ws, line, outcome.reason);
    return { note: ` [no MC item (${outcome.reason}): ${fate}]`, mustReach: false, asker: notOpened(fate) };
  }

  private isLiveAgentTab(tabId: string): boolean {
    const target = this.tabs.get(tabId);
    return !!target && isAgentPanelType(target.panelType) && !this.isRetired(tabId) && target.cliState !== 'inactive';
  }

  /** The (ii) push; returns what the server did with it. Delivery is not observable here. */
  private pushNeedsDecision(tabId: string, entry: ITabStatusEntry, ws: IWorkspace | undefined, line: string, reason: string): string {
    const sentAt = onceADay(needsDecisionPushes(), needsDecisionLineKey(entry.workspaceId, tabId, line), Date.now());
    if (sentAt !== null) return `owner push for this line already dispatched at ${new Date(sentAt).toISOString()}`;
    void this.dispatchAlert({
      kind: 'needs-decision',
      tabId,
      workspace: ws,
      workspaceId: entry.workspaceId,
      tabName: entry.tabName,
      providerId: toAlertProvider(entry.agentProviderId),
      agentSessionId: entry.agentSessionId,
      detail: needsDecisionPushDetail({ tabId, tabName: entry.tabName, workspaceId: entry.workspaceId, workspaceName: ws?.name, line }),
    }).catch((err) => log.warn(`NEEDS-DECISION push (${reason}) failed for ${tabId}: ${err instanceof Error ? err.message : err}`));
    return 'owner push dispatched, delivery not confirmed';
  }

  /**
   * `replayedAt`: the time a spooled event happened, for a replay (ADR-0020); a live event has none. `fromTool`: a
   * prompt-submit that is a Codex tool event, which shows a running turn and starts none (story 15).
   */
  updateTabFromHook(
    tmuxSession: string, event: string, notificationType?: string, source?: TSessionStartSource, replayedAt?: number,
    /** `replayed`: the spool drain replays this event (F6 review round 2); `replayedAt` alone is only its time. */
    opts: { fromTool?: boolean; replayed?: boolean } = {},
  ): void {
    const tabId = this.findTabIdBySession(tmuxSession);
    if (!tabId) {
      hookLog.debug({ tmuxSession, event, notificationType }, 'no tabId for session');
      return;
    }
    const entry = this.tabs.get(tabId);
    if (!entry) {
      hookLog.debug({ tabId, event, notificationType }, 'no entry for tab');
      return;
    }
    const now = this.admitHookEvent(tabId, event, replayedAt);
    if (now === null) return;

    if (event === 'pre-compact' || event === 'post-compact') {
      this.raiseHookFloor(tabId, now);
      this.noteWorkSign(tabId, now);
      hookLog.debug({ tabId, event }, 'compact hook');
      this.setCompacting(tabId, entry, event === 'pre-compact' ? now : null);
      this.contextLifecycle.onCompact(tabId, event === 'pre-compact' ? 'pre' : 'post');
      // mc-receipts §4: a summary may have dropped a typed answer line; the receipt watchdog types one reminder.
      if (event === 'post-compact' && replayedAt === undefined) reportMissionReceiverEvent({ kind: 'compact', workspaceId: entry.workspaceId, tabId, at: now });
      return;
    }

    // A compaction's own SessionStart (L30, measured 2026-09-26 08:29Z on W4):
    // the agent compacted mid-turn and carries on, so it is neither a session
    // start nor a turn end. Only the hook's `source` says so; status-hook.sh is
    // rewritten on every server start, so the server that reads `source` also
    // installed the script that sends it.
    if (event === 'session-start' && source === 'compact') {
      // No state change, no nudge, no relaunch stamp: the turn goes on.
      this.raiseHookFloor(tabId, now);
      this.noteWorkSign(tabId, now);
      // An idle compaction of a tab that waits on its own stop keeps the wait (later_idle_compaction_wait): Claude
      // compacts at its prompt about 55 min after the stop and starts no turn, so the tab stays deliverable and the
      // reconcile keeps skipping it. Before this, the compacting record ended the wait, the inbox refused the tab, and
      // the reconcile logged a false "busy reconciled". A compaction in the middle of a turn records `compacting` (L30).
      const keptWait = waitingOnStop(entry);
      if (!keptWait) entry.turnEnd = { kind: 'compacting', at: now, seq: entry.lastEvent?.seq };
      hookLog.debug({ tabId, source, cliState: entry.cliState, keptWait }, keptWait ? 'idle compaction session-start: the wait goes on' : 'compaction session-start: turn continues');
      this.setCompacting(tabId, entry, null);
      if (replayedAt === undefined) reportMissionReceiverEvent({ kind: 'compact', workspaceId: entry.workspaceId, tabId, at: now });
      this.broadcastUpdate(tabId, entry);
      return;
    }

    if (event !== 'session-start' && event !== 'prompt-submit' && event !== 'notification' && event !== 'stop' && event !== 'interrupt') {
      hookLog.debug({ tabId, event, notificationType }, 'unknown event, ignoring');
      return;
    }
    const eventName = event as TEventName;
    if (replayedAt !== undefined) {
      void acknowledgeOrchestrationActivity(entry.workspaceId, tabId, tmuxSession, eventName, now)
        .catch((err) => log.warn({ err, tabId }, 'pending orchestration activity retained: hook persistence failed'));
    }

    if (eventName === 'notification' && notificationType && !INPUT_REQUESTING_NOTIFICATION_TYPES.has(notificationType)) {
      hookLog.debug({ tabId, event: eventName, notificationType }, 'non-input notification, skipping state transition');
      return;
    }
    this.raiseHookFloor(tabId, now);

    const seq = (entry.eventSeq ?? 0) + 1;
    entry.eventSeq = seq;
    entry.lastEvent = { name: eventName, at: now, seq, ...(eventName === 'prompt-submit' && opts.fromTool ? { fromTool: true as const } : {}) };
    if (eventName === 'prompt-submit' && !opts.fromTool) {
      entry.lastPromptSubmit = { seq, at: now };
      // A new prompt starts a new busy stretch: a hung turn after it gets its own stuck nudge (#215 r2 (2)).
      this.stuckNudgedTabs.delete(tabId);
    }
    // A live prompt-submit that no tool sent opens a new turn of the session for `purplemux done` rows (ruling (2)).
    if (eventName === 'prompt-submit' && !opts.fromTool && !opts.replayed && entry.agentSessionId) {
      try {
        this.stopGate.onPromptSubmit(entry.agentSessionId);
      } catch (err) {
        log.warn({ tabId, err: err instanceof Error ? err.message : String(err) }, 'turn counter not bumped: the ledger write failed');
      }
    }
    if (eventName === 'session-start') {
      if (now >= (entry.lastResumeOrStartedAt ?? 0)) {
        this.orchestrationPendingLaunches.delete(tabId);
        entry.lastResumeOrStartedAt = now;
      }
      // A new agent session is not the halted one (story 26 review r2), nor the one an auth or rate limit refused.
      if (entry.turnError && entry.turnError.class !== 'api-error') this.closeTurnErrorEpisode(tabId, entry, 'session-start');
      // A /clear or a fresh launch has no context reading yet; after a rotation it is the session the first message waits for.
      this.contextLifecycle.onSessionStart(tabId);
      // A relaunch after the agent died mid-turn: that turn ended here, with no count.
      this.turns.sessionStart(tabId, now);
      // mc-receipts §4: a new session in the same tab did not see the lines typed into the old one.
      if (replayedAt === undefined) reportMissionReceiverEvent({ kind: 'restart', workspaceId: entry.workspaceId, tabId, at: now });
    }
    if (eventName === 'prompt-submit') this.contextLifecycle.onPromptSubmit(tabId);
    if (eventName === 'prompt-submit' && opts.fromTool) this.turns.running(entry.workspaceId, tabId, this.turnProvider(entry));
    else if (eventName === 'prompt-submit') this.turns.start(entry.workspaceId, tabId, this.turnProvider(entry), now);
    else if (eventName === 'stop' || eventName === 'interrupt') this.turns.end(entry.workspaceId, tabId, this.turnProvider(entry), now);
    this.broadcast({ type: 'status:hook-event', tabId, event: entry.lastEvent });

    const prevState = entry.cliState;
    const newState = deriveAgentCliState(entry.lastEvent, prevState);

    hookLog.debug(
      { tabId, event: eventName, notificationType, seq, prevState, newState, transition: prevState !== newState },
      `processed ${eventName}${notificationType ? `(${notificationType})` : ''} ${prevState}→${newState}`,
    );

    if (newState === 'ready-for-review' && eventName === 'stop') {
      // A stop while already ready-for-review is classified too (review r1
      // finding 1): its record re-arms the idle nudge from THIS stop.
      void this.applyStopTurnEnd(tabId, entry, tmuxSession, replayedAt);
    } else if (prevState !== newState) {
      this.applyCliState(tabId, entry, newState);
      this.persistToLayout(entry);
      this.broadcastUpdate(tabId, entry);
    }

    if ((newState === 'busy' || newState === 'needs-input') && !entry.jsonlPath) {
      this.resolveAndWatchJsonl(tabId, tmuxSession).catch(() => {});
    }

    const stopHandle = this.runtimeHandle(entry);
    if (eventName === 'stop' && stopHandle) {
      const refreshSnippet = (force = false) => {
        const provider = getProviderByPanelType(entry.panelType);
        if (!provider) return;
        provider.readRuntimeSnapshot(stopHandle, { force }).then(({ currentAction, lastAssistantSnippet, reset }) => {
          let updated = false;
          if (reset) {
            if (entry.currentAction !== null) { entry.currentAction = null; updated = true; }
            if (entry.lastAssistantMessage !== null) { entry.lastAssistantMessage = null; updated = true; }
          } else {
            if (currentAction !== null && currentAction.summary !== entry.currentAction?.summary) {
              entry.currentAction = currentAction;
              updated = true;
            }
            if (lastAssistantSnippet !== null && entry.lastAssistantMessage !== lastAssistantSnippet) {
              entry.lastAssistantMessage = lastAssistantSnippet;
              updated = true;
            }
          }
          if (updated) this.broadcastUpdate(tabId, entry);
        }).catch(() => {});
      };
      refreshSnippet();
      setTimeout(() => {
        refreshSnippet(true);
      }, 500);
    }
  }

  /**
   * `replayedAt` is the event's time: a live hook passes its `occurredAt` there too, so it never tells a replay from a
   * live event. `opts.replayed` does: only the spool drain sets it (F6 review round 2).
   */
  handleProviderEvent(
    providerId: string, tmuxSession: string, event: TAgentWorkStateEvent, replayedAt?: number, opts: { replayed?: boolean } = {},
  ): boolean {
    const tabId = this.findTabIdBySession(tmuxSession);
    if (!tabId) {
      hookLog.debug({ providerId, tmuxSession, event: event.kind }, 'no tabId for provider event');
      return false;
    }
    const entry = this.tabs.get(tabId);
    if (!entry) {
      hookLog.debug({ providerId, tabId, event: event.kind }, 'no entry for provider event tab');
      return false;
    }
    const expectedProvider = getProviderByPanelType(entry.panelType);
    if (expectedProvider && expectedProvider.id !== providerId) {
      hookLog.debug(
        { providerId, expectedProviderId: expectedProvider.id, tabId, event: event.kind },
        'provider event panel mismatch',
      );
      return false;
    }
    this.handleTabWorkStateEvent(tabId, event, replayedAt, opts.replayed === true);
    return true;
  }

  /** Keep the session that an applied hook named (`hookSessions`); a hook that clears the session clears it. */
  private recordHookSession(tabId: string, providerId: string, entry: ITabStatusEntry, meta: IAgentHookMetaPatch): void {
    if (meta.sessionId !== undefined) {
      if (entry.agentSessionId) {
        this.hookSessions.set(tabId, { providerId, sessionId: entry.agentSessionId, jsonlPath: entry.jsonlPath ?? null, seq: ++this.hookSessionSeq });
      }
      else this.hookSessions.delete(tabId);
      return;
    }
    const kept = this.hookSessions.get(tabId);
    if (meta.jsonlPath !== undefined && kept && kept.providerId === providerId && kept.sessionId === entry.agentSessionId) {
      this.hookSessions.set(tabId, { ...kept, jsonlPath: entry.jsonlPath ?? null });
    }
  }

  /** A read of the tab's processes that began at `readFrom` found no agent: a record made before it goes. */
  private forgetHookSessionSeenGone(tabId: string, readFrom: number): void {
    const kept = this.hookSessions.get(tabId);
    if (kept && kept.seq <= readFrom) this.hookSessions.delete(tabId);
  }

  /** The session that a hook named for the agent of this provider that runs in the tab, or null (`hookSessions`). */
  hookSessionFor(tmuxSession: string, providerId: string): { sessionId: string; jsonlPath: string | null } | null {
    const tabId = this.findTabIdBySession(tmuxSession);
    const kept = tabId ? this.hookSessions.get(tabId) : undefined;
    return kept && kept.providerId === providerId ? { sessionId: kept.sessionId, jsonlPath: kept.jsonlPath } : null;
  }

  /** A replayed patch older than the tab's latest event changes nothing and says `stale` (ADR-0020). */
  applyAgentHookMeta(
    providerId: string,
    tmuxSession: string,
    meta: IAgentHookMetaPatch,
    replayedAt?: number,
  ): { tabId: string; cliState: TCliState; stale?: boolean } | null {
    const tabId = this.findTabIdBySession(tmuxSession);
    if (!tabId) return null;
    const entry = this.tabs.get(tabId);
    if (!entry) return null;
    const expectedProvider = getProviderByPanelType(entry.panelType);
    if (expectedProvider && expectedProvider.id !== providerId) {
      hookLog.debug(
        { providerId, expectedProviderId: expectedProvider.id, tabId },
        'provider hook meta panel mismatch',
      );
      return null;
    }
    // Ordered against the floor, but never raises it: only state events do (ADR-0020).
    if (this.isStaleReplay(tabId, replayedAt)) return { tabId, cliState: entry.cliState, stale: true };

    let changed = false;

    if (entry.agentProviderId !== providerId) {
      entry.agentProviderId = providerId;
      changed = true;
    }
    // S10 review r1 F7: a Codex hook's transcript becomes the tab's only under ~/.codex/sessions. This checks the path's
    // words; the dispatcher judged its real path through the agent side first (hook-dispatch.ts, S5b2-2d).
    if (providerId === CODEX_PROVIDER_ID && typeof meta.jsonlPath === 'string' && !isCodexJsonlPath(meta.jsonlPath)) {
      hookLog.warn({ tabId, jsonlPath: meta.jsonlPath }, 'codex hook transcript is outside ~/.codex/sessions: ignored');
      meta = { ...meta, jsonlPath: undefined };
    }
    const sessionBindingChanged = meta.sessionId !== undefined && entry.agentSessionId !== meta.sessionId;
    // A hook's binding is the provider's own word; the poll never moves it.
    if (meta.sessionId !== undefined) this.releasePollBinding(tabId);
    if (sessionBindingChanged) {
      entry.agentSessionId = meta.sessionId;
      changed = true;
      if (meta.jsonlPath === undefined && entry.jsonlPath !== null) {
        entry.jsonlPath = null;
      }
    }
    if (meta.jsonlPath !== undefined && entry.jsonlPath !== meta.jsonlPath) {
      entry.jsonlPath = meta.jsonlPath;
      changed = true;
    }
    this.recordHookSession(tabId, providerId, entry, meta);
    if (meta.clearMessages) {
      if (entry.agentSummary !== null) { entry.agentSummary = null; changed = true; }
      if (entry.lastUserMessage !== null) { entry.lastUserMessage = null; changed = true; }
      if (entry.lastAssistantMessage !== null) { entry.lastAssistantMessage = null; changed = true; }
    }
    if (meta.lastUserMessage !== undefined && entry.lastUserMessage !== meta.lastUserMessage) {
      entry.lastUserMessage = meta.lastUserMessage;
      changed = true;
    }
    if (meta.agentSummary !== undefined && entry.agentSummary !== meta.agentSummary) {
      entry.agentSummary = meta.agentSummary;
      changed = true;
    }
    if (meta.permissionRequest !== undefined && entry.permissionRequest !== meta.permissionRequest) {
      entry.permissionRequest = meta.permissionRequest;
      changed = true;
    }

    if (changed) {
      this.reconcileJsonlWatch(tabId, entry);
      const provider = expectedProvider ?? getProvider(providerId);
      if (provider) {
        this.updateAgentState(entry.tmuxSession, provider, {
          ...(meta.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
          ...(meta.jsonlPath !== undefined || sessionBindingChanged
            ? { jsonlPath: meta.jsonlPath ?? null }
            : {}),
          ...(meta.agentSummary !== undefined || meta.clearMessages
            ? { summary: meta.clearMessages ? null : meta.agentSummary ?? null }
            : {}),
          ...(meta.lastUserMessage !== undefined || meta.clearMessages
            ? { lastUserMessage: meta.clearMessages ? null : meta.lastUserMessage ?? null }
            : {}),
        }).catch(() => {});
      }
      this.persistToLayout(entry);
      this.broadcastUpdate(tabId, entry);
    }

    return { tabId, cliState: entry.cliState };
  }

  private setCompacting(tabId: string, entry: ITabStatusEntry, since: number | null): void {
    const existingTimer = this.compactStaleTimers.get(tabId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.compactStaleTimers.delete(tabId);
    }

    if ((entry.compactingSince ?? null) === since) return;
    entry.compactingSince = since;
    this.broadcastUpdate(tabId, entry);

    if (since !== null) {
      const timer = setTimeout(() => {
        this.compactStaleTimers.delete(tabId);
        const e = this.tabs.get(tabId);
        if (!e || e.compactingSince !== since) return;
        e.compactingSince = null;
        hookLog.debug({ tabId }, 'compact stale, auto-cleared');
        this.broadcastUpdate(tabId, e);
      }, COMPACT_STALE_MS);
      this.compactStaleTimers.set(tabId, timer);
    }
  }

  removeTab(tabId: string): void {
    this.stopGate.forget(tabId);
    this.contextLifecycle.onClosed(tabId, this.seatOf(tabId));
    this.turns.closed(tabId);
    const entry = this.tabs.get(tabId);
    if (entry) getLivenessManager().removeTab(entry.workspaceId, tabId);
    if (entry && (entry.cliState === 'busy' || entry.cliState === 'needs-input') && entry.lastUserMessage) {
      this.saveSessionHistory(tabId, entry, entry.busySince, true).catch((err) => {
        log.warn('Failed to save cancelled session history: %s', err);
      });
    }
    this.stopJsonlWatch(tabId);
    const compactTimer = this.compactStaleTimers.get(tabId);
    if (compactTimer) {
      clearTimeout(compactTimer);
      this.compactStaleTimers.delete(tabId);
    }
    this.stuckNudgedTabs.delete(tabId);
    this.hookSessions.delete(tabId);
    this.forgetUnknownCount(tabId);
    this.idleReconcileReadAt.delete(tabId);
    this.idleReconcileScreen.delete(tabId);
    this.workSignAt.delete(tabId);
    this.inactiveSince.delete(tabId);
    this.unreadInactive.delete(tabId);
    this.unreadLocalDeferred.delete(tabId);
    this.probeInactive.delete(tabId);
    this.jobEventAt.delete(tabId);
    this.clearBackoffResume(tabId);
    this.outages.forget(tabId);
    // A poll that read the layout before the close must not bring the tab back (L38).
    this.retiredTabs.set(tabId, { until: Date.now() + CLOSED_RETIRE_MS, by: 'close' });
    this.tabs.delete(tabId);
    this.orchestrationPendingLaunches.delete(tabId);
    this.codexLifecycleEpoch.delete(tabId);
    this.processStartCache.delete(tabId);
    this.hookFloors.forget(tabId);
    this.hookHistory.delete(tabId);
    this.broadcastRemove(tabId);
  }

  registerTab(tabId: string, entry: ITabStatusEntry): void {
    this.tabs.set(tabId, entry);
    this.reconcileJsonlWatch(tabId, entry);
    this.broadcastUpdate(tabId, entry);
  }

  private handleTabWorkStateEvent(tabId: string, event: TAgentWorkStateEvent, replayedAt?: number, replayed = false): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    switch (event.kind) {
      case 'session-start':
        this.updateTabFromHook(entry.tmuxSession, 'session-start', undefined, event.source, replayedAt, { replayed });
        break;
      case 'prompt-submit':
        this.updateTabFromHook(entry.tmuxSession, event.kind, undefined, undefined, replayedAt, { fromTool: event.fromTool === true, replayed });
        break;
      case 'stop':
      case 'interrupt':
      case 'pre-compact':
      case 'post-compact':
        this.updateTabFromHook(entry.tmuxSession, event.kind, undefined, undefined, replayedAt, { replayed });
        break;
      case 'notification':
        this.updateTabFromHook(entry.tmuxSession, 'notification', event.notificationType, undefined, replayedAt, { replayed });
        break;
      case 'summary-update':
        if (this.admitHookEvent(tabId, event.kind, replayedAt) === null) break;
        if (entry.agentSummary !== event.summary) {
          entry.agentSummary = event.summary;
          this.broadcastUpdate(tabId, entry);
        }
        break;
      case 'last-user-message':
        if (this.admitHookEvent(tabId, event.kind, replayedAt) === null) break;
        if (entry.lastUserMessage !== event.message) {
          entry.lastUserMessage = event.message;
          this.broadcastUpdate(tabId, entry);
        }
        break;
    }
  }

  isOrchestrationLaunchPending(tabId: string): boolean {
    return this.orchestrationPendingLaunches.has(tabId);
  }

  markAgentLaunch(tabId: string, options?: { resetAgentSession?: boolean; resumeSessionId?: string }): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    this.orchestrationPendingLaunches.add(tabId);
    entry.lastResumeOrStartedAt = Date.now();
    // A new agent: the last one's hook session is not its own.
    this.hookSessions.delete(tabId);
    const provider = getProviderByPanelType(entry.panelType);
    const isCodex = entry.agentProviderId === CODEX_PROVIDER_ID || entry.panelType === 'codex-cli';
    const nextSessionId = isCodex
      ? undefined
      : options?.resumeSessionId ?? (options?.resetAgentSession ? null : undefined);
    if (nextSessionId !== undefined) {
      this.releasePollBinding(tabId);
      entry.agentSessionId = nextSessionId;
      entry.jsonlPath = null;
      entry.agentSummary = null;
      entry.lastUserMessage = null;
      entry.lastAssistantMessage = null;
      entry.currentAction = null;
      entry.permissionRequest = null;
      this.stopJsonlWatch(tabId);
      this.persistToLayout(entry);
      if (provider) {
        this.updateAgentState(entry.tmuxSession, provider, {
          sessionId: nextSessionId,
          jsonlPath: null,
          summary: null,
          lastUserMessage: null,
        }).catch(() => {});
      }
      this.broadcastUpdate(tabId, entry);
    }
    for (const delay of LAUNCH_READY_POLL_DELAYS_MS) {
      setTimeout(() => {
        this.poll().catch((err) => {
          log.error({ err, tabId }, 'Launch readiness poll error');
        });
      }, delay);
    }
  }

  markCodexLaunchPending(tabId: string, generation: string): void {
    const previous = this.codexLifecycleEpoch.get(tabId);
    this.codexLifecycleEpoch.set(tabId, {
      generation,
      phase: 'pending',
      epoch: (previous?.epoch ?? 0) + 1,
    });
    this.modelWatch.forget(tabId);
  }

  applyConfirmedCodexLaunch(tabId: string, generation: string, resumeSessionId: string | null): void {
    const entry = this.tabs.get(tabId);
    if (!entry) return;
    entry.panelType = 'codex-cli';
    entry.agentProviderId = CODEX_PROVIDER_ID;
    entry.lastResumeOrStartedAt = Date.now();
    entry.agentSessionId = resumeSessionId;
    entry.jsonlPath = null;
    entry.agentSummary = null;
    entry.lastUserMessage = null;
    entry.lastAssistantMessage = null;
    entry.currentAction = null;
    entry.permissionRequest = null;
    const previous = this.codexLifecycleEpoch.get(tabId);
    this.codexLifecycleEpoch.set(tabId, {
      generation,
      phase: 'active',
      epoch: (previous?.epoch ?? 0) + 1,
    });
    this.stopJsonlWatch(tabId);
    this.broadcastUpdate(tabId, entry);
    hookLog.debug({ tabId, generation, resumeSessionId }, 'applied confirmed Codex launch');
    for (const delay of LAUNCH_READY_POLL_DELAYS_MS) {
      setTimeout(() => {
        this.poll().catch((err) => {
          log.error({ err, tabId, generation }, 'Confirmed launch readiness poll error');
        });
      }, delay);
    }
  }

  addClient(ws: WebSocket): void {
    this.clients.add(ws);
    if (this.lastRateLimits && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'rate-limits:update', data: this.lastRateLimits }));
    }
  }

  removeClient(ws: WebSocket): void {
    this.clients.delete(ws);
  }

  private persistToLayout(entry: ITabStatusEntry): void {
    // `startup-prompt` is runtime only (D14): the probe reads it again after a restart.
    const persisted = entry.cliState === 'startup-prompt' ? 'inactive' : entry.cliState;
    updateTabCliStatus(entry.tmuxSession, persisted, entry.dismissedAt).catch(() => {});
  }

  private broadcastUpdate(tabId: string, entry: ITabStatusEntry, exclude?: WebSocket): void {
    const msg: IStatusUpdateMessage = {
      type: 'status:update',
      tabId,
      cliState: entry.cliState,
      workspaceId: entry.workspaceId,
      tabName: entry.tabName,
      currentProcess: entry.currentProcess,
      paneTitle: entry.paneTitle,
      panelType: entry.panelType,
      terminalStatus: entry.terminalStatus,
      listeningPorts: entry.listeningPorts,
      agentProviderId: entry.agentProviderId,
      agentSummary: entry.agentSummary,
      lastUserMessage: entry.lastUserMessage,
      lastAssistantMessage: entry.lastAssistantMessage,
      currentAction: entry.currentAction,
      readyForReviewAt: entry.readyForReviewAt,
      busySince: entry.busySince,
      dismissedAt: entry.dismissedAt,
      agentSessionId: entry.agentSessionId,
      compactingSince: entry.compactingSince,
      permissionRequest: entry.permissionRequest,
      startupPrompt: entry.startupPrompt ?? null,
      lastEvent: entry.lastEvent,
      eventSeq: entry.eventSeq,
    };
    this.broadcast(msg, exclude);
  }

  private broadcastRemove(tabId: string): void {
    const msg: IStatusUpdateMessage = {
      type: 'status:update',
      tabId,
      cliState: null,
      workspaceId: '',
      tabName: '',
    };
    this.broadcast(msg);
  }

  private static readonly BACKPRESSURE_LIMIT = 1024 * 1024;

  broadcast(event: object, exclude?: WebSocket): void {
    const msg = JSON.stringify(event);
    for (const ws of this.clients) {
      if (ws !== exclude && ws.readyState === WebSocket.OPEN && ws.bufferedAmount < StatusManager.BACKPRESSURE_LIMIT) {
        ws.send(msg);
      }
    }
  }

  private async resolveAndWatchJsonl(tabId: string, tmuxSession: string): Promise<void> {
    const entry = this.tabs.get(tabId);
    if (!entry || entry.jsonlPath) return;

    let jsonlPath: string | null = null;

    const parsed = parseSessionName(tmuxSession);
    if (parsed) {
      const layout = await readLayoutFile(resolveLayoutFile(parsed.wsId));
      if (layout) {
        const tab = collectAllTabs(layout.root).find((t) => t.sessionName === tmuxSession);
        const tabProvider = getProviderByPanelType(tab?.panelType);
        const tabSessionId = tab && tabProvider ? tabProvider.readSessionId(tab) : null;
        if (tab && tabProvider && tabSessionId) {
          if (tabProvider.id === GROK_PROVIDER_ID) {
            jsonlPath = await resolveGrokJsonlPath(tabSessionId);
          } else if (tabProvider.id === AGY_PROVIDER_ID) {
            jsonlPath = await resolveAgyJsonlPath(tabSessionId);
          } else if (tabProvider.id === CODEX_PROVIDER_ID) {
            jsonlPath = (await findCodexSessionById(tabSessionId))?.jsonlPath ?? null;
          } else {
            const cwd = await getSessionCwd(tmuxSession);
            if (cwd) {
              const candidate = `${cwdToProjectPath(cwd)}/${tabSessionId}.jsonl`;
              const presence = await transcriptPresence(candidate);
              // S5b2-2d: unknown, so no detect picks another transcript; a later resolve asks again.
              if (presence === 'unreadable') return;
              if (presence === 'present') jsonlPath = candidate;
            }
          }
        }

        if (tab?.lastUserMessage && entry.lastUserMessage !== tab.lastUserMessage) {
          entry.lastUserMessage = tab.lastUserMessage;
          this.broadcastUpdate(tabId, entry);
        }
      }
    }

    if (!jsonlPath) {
      const panePid = await getSessionPanePid(tmuxSession);
      if (panePid) {
        const { info } = await detectAnyActiveSession(panePid);
        jsonlPath = info.jsonlPath;
      }
    }

    if (!jsonlPath) return;

    entry.jsonlPath = jsonlPath;
    const provider = getProviderByPanelType(entry.panelType);
    if (provider) {
      entry.agentProviderId = provider.id;
      entry.agentSessionId = provider.sessionIdFromJsonlPath(jsonlPath) ?? entry.agentSessionId;
    }

    this.reconcileJsonlWatch(tabId, entry);
  }

  private reconcileJsonlWatch(tabId: string, entry: ITabStatusEntry): void {
    const existing = this.jsonlWatchers.get(tabId);
    const shouldWatch = entry.cliState === 'busy'
      || entry.cliState === 'needs-input'
      || entry.cliState === 'unknown';
    if (shouldWatch && entry.jsonlPath) {
      this.startJsonlWatch(tabId, entry.jsonlPath);
      return;
    }
    const keepForFinalRead = entry.cliState === 'ready-for-review'
      && !!entry.jsonlPath
      && existing?.jsonlPath === entry.jsonlPath;
    if (!keepForFinalRead && existing) this.stopJsonlWatch(tabId);
  }

  private startJsonlWatch(tabId: string, jsonlPath: string): void {
    const existing = this.jsonlWatchers.get(tabId);
    if (existing?.jsonlPath === jsonlPath) return;
    if (existing) this.stopJsonlWatch(tabId);

    log.debug('startJsonlWatch tabId=%s path=%s', tabId, jsonlPath);
    // S5b2: the watch goes through the agent side, with content-free events. The entry holds the handle from the call
    // on; a refused watch (the file may not exist yet) or a lost one leaves the map, so the next sync starts it again.
    const isThis = () => this.jsonlWatchers.get(tabId)?.watcher === watcher;
    const watcher: IAgentWatch = agentSide().watch({ path: jsonlPath, kind: 'file' }, {
      onChange: () => {
        const w = this.jsonlWatchers.get(tabId);
        if (!w || w.watcher !== watcher) return;
        if (w.debounceTimer) clearTimeout(w.debounceTimer);
        w.debounceTimer = setTimeout(() => {
          this.onJsonlFileChange(tabId, jsonlPath).catch(() => {});
        }, JSONL_WATCH_DEBOUNCE_MS);
      },
      onLost: () => {
        if (isThis()) this.stopJsonlWatch(tabId);
      },
    });
    this.jsonlWatchers.set(tabId, { watcher, jsonlPath, debounceTimer: null });
    watcher.ready.then(() => {
      if (!isThis()) return;
      // Read once when armed, as a change event (it also caches Codex rate limits): a write before arming sends no
      // event (r2 B).
      this.onJsonlFileChange(tabId, jsonlPath).catch(() => {});
    }, () => {
      if (isThis()) this.stopJsonlWatch(tabId);
    });
  }

  private stopJsonlWatch(tabId: string): void {
    const w = this.jsonlWatchers.get(tabId);
    if (!w) return;
    log.debug('stopJsonlWatch tabId=%s', tabId);
    if (w.debounceTimer) clearTimeout(w.debounceTimer);
    try { w.watcher.close(); } catch { /* noop */ }
    this.jsonlWatchers.delete(tabId);
  }

  private async onJsonlFileChange(tabId: string, jsonlPath: string): Promise<void> {
    const entry = this.tabs.get(tabId);
    if (!entry) {
      this.stopJsonlWatch(tabId);
      return;
    }
    const isActive = entry.cliState === 'busy' || entry.cliState === 'needs-input' || entry.cliState === 'unknown';
    if (!isActive && entry.cliState !== 'ready-for-review') {
      this.stopJsonlWatch(tabId);
      return;
    }

    const provider = getProviderByPanelType(entry.panelType);
    if (!provider) return;
    const { currentAction, lastAssistantSnippet, reset, interrupted, lastEntryTs } = await provider.readRuntimeSnapshot(jsonlPath);
    if (entry.agentProviderId === CODEX_PROVIDER_ID || entry.panelType === 'codex-cli') {
      this.cacheCodexRateLimits(jsonlPath).catch(() => {});
    }

    if (
      interrupted
      && entry.cliState === 'busy'
      && lastEntryTs !== null
      && lastEntryTs > (entry.lastInterruptTs ?? 0)
      && lastEntryTs > (entry.lastEvent?.at ?? 0)
    ) {
      entry.lastInterruptTs = lastEntryTs;
      hookLog.debug({ tabId, lastEntryTs }, 'synthetic interrupt from JSONL');
      this.updateTabFromHook(entry.tmuxSession, 'interrupt');
    }

    let changed = false;

    if (reset) {
      if (entry.currentAction !== null) { entry.currentAction = null; changed = true; }
      if (entry.lastAssistantMessage !== null) { entry.lastAssistantMessage = null; changed = true; }
    } else {
      if (currentAction !== null && currentAction.summary !== entry.currentAction?.summary) {
        entry.currentAction = currentAction;
        changed = true;
      }
      if (lastAssistantSnippet !== null && entry.lastAssistantMessage !== lastAssistantSnippet) {
        entry.lastAssistantMessage = lastAssistantSnippet;
        changed = true;
      }
    }

    if (changed) {
      this.broadcastUpdate(tabId, entry);
    }
  }

  /** Stops at once; the returned promise settles when the hook floors and the turn-error holds are saved. */
  shutdown(): Promise<void> {
    const floorsSaved = this.hookFloors.flush();
    // The last owed-resume set, written now: a pending coalesced write would run after the process exits.
    const holds = this.collectHolds();
    this.holdsSaved = JSON.stringify(holds);
    const holdsSaved = this.turnErrorHolds.save(holds);
    this.stopPolling();
    this.tabEvents.stop();
    if (this.contextTimer) clearInterval(this.contextTimer);
    this.contextTimer = null;
    this.rateLimitsWatcher?.stop();
    this.claudeUsagePoller?.stop();
    for (const tabId of [...this.jsonlWatchers.keys()]) {
      this.stopJsonlWatch(tabId);
    }
    for (const ws of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1001, 'Server shutting down');
      }
    }
    this.clients.clear();
    return Promise.all([floorsSaved, holdsSaved]).then(() => {});
  }

  /** A closed tab stops receiving nudges at once; the layout copy is cleared too. */
  forgetReportsTo(workspaceId: string, closedTabId: string): void {
    for (const entry of this.tabs.values()) {
      if (entry.workspaceId === workspaceId && entry.reportsTo === closedTabId) entry.reportsTo = null;
    }
    clearReportsTo(workspaceId, closedTabId).then((cleared) => {
      if (cleared.length) log.info({ closedTabId, cleared }, 'reportsTo cleared: target tab closed');
    }).catch((err) => {
      log.warn(`reportsTo clear failed for ${closedTabId}: ${err instanceof Error ? err.message : err}`);
    });
  }

  notifyLastUserMessage(sessionName: string, message: string): void {
    const parsed = parseSessionName(sessionName);
    if (!parsed) return;
    const entry = this.tabs.get(parsed.tabId);
    if (!entry || entry.lastUserMessage === message) return;
    entry.lastUserMessage = message;
    this.broadcastUpdate(parsed.tabId, entry);
  }
}

export const getStatusManager = (): StatusManager => {
  if (!g.__ptStatusManager) {
    const manager = new StatusManager();
    g.__ptStatusManager = manager;
    const dispatcher = getNotificationDispatcher();
    dispatcher.register(createStatusSocketChannel((frame) => manager.broadcast(frame)));
    dispatcher.register(createWebPushChannel());
    registerFcmChannel(dispatcher);
    onTabClosing(({ tabId, phase }) => manager.handleTabClosing(tabId, phase));
    onTabRestart((event) => manager.handleTabRestart(event));
    onTabClosed(({ tabId, workspaceId }) => {
      manager.retireTabEvents(workspaceId, tabId);
      manager.removeTab(tabId);
      manager.forgetReportsTo(workspaceId, tabId);
    });
    onInboxHeld((item) => manager.handleHeldResume(item));
    setLeaseAgentStateSource((tabId) => manager.getTabAgentState(tabId));
  }
  return g.__ptStatusManager;
};
