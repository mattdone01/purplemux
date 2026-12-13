import { getStatusManager } from '@/lib/status-manager';
import { bodyRecord, localHookHandler, queryString } from '@/lib/hook-session';
import { createLogger } from '@/lib/logger';
import { translateClaudeHookEvent } from '@/lib/providers/claude/hook-handler';
import { parseClaudeToolActivity } from '@/lib/providers/claude/tool-activity';
import { processCodexHookPayload, shouldEmitCodexHookEvent } from '@/lib/providers/codex/hook-handler';
import { codexHookEvents } from '@/lib/providers/codex/hook-events';
import { codexTranscriptPlace } from '@/lib/providers/codex/hook-transcript';
import { isCodexSubagentHook } from '@/lib/providers/codex/subagent-hook';
import { RolloutUnreadableError } from '@/lib/providers/codex/session-meta-line';
import { processGrokHookPayload, shouldEmitGrokHookEvent } from '@/lib/providers/grok/hook-handler';
import { grokHookEvent, parseGrokToolActivity } from '@/lib/providers/grok/hook-payload';
import { grokHookEvents } from '@/lib/providers/grok/hook-events';
import type { IAgentHookMetaPatch } from '@/lib/providers/types';
import { isCodexJsonlPath, refreshCodexRootReal } from '@/lib/path-validation';
import { processAgyHookPayload, shouldEmitAgyHookEvent } from '@/lib/providers/agy/hook-handler';
import { agyHookEvent, parseAgyToolActivity } from '@/lib/providers/agy/hook-payload';
import { agyHookEvents } from '@/lib/providers/agy/hook-events';
import { isAgySubagentConversation } from '@/lib/providers/agy/session-store';
import { handleRemoteClaudeHook } from '@/lib/remote-hook';
import { registerAddress } from '@/lib/messaging-directory';
import {
  CODEX_HOOK_DEADLINE_MS,
  CODEX_PROCESS_UNREAD,
  withReplayedCodexHookGeneration,
  withValidatedCodexHookGeneration,
  withValidatedLegacyCodexHook,
} from '@/lib/providers/codex/launch-lifecycle';

const log = createLogger('hooks');

/**
 * One hook event, as the route receives it or as the spool replays it. A live
 * POST has no `replayedAt`; a replayed one carries the time the hook fired, so
 * an event older than the tab's latest is kept in history only (ADR-0020).
 */
export interface IHookDelivery {
  query: Partial<Record<string, string | string[]>>;
  body: unknown;
  replayedAt?: number;
  occurredAt?: number;
  /** A replayed remote event's transcript sync, shared across one drain (`batchRemoteReplays`). */
  remoteTranscriptSync?: (session: string, remotePath: string) => Promise<boolean>;
}

export interface IHookOutcome {
  status: number;
  error?: string;
  /** A JSON answer: the Claude stop route answers `{}` (F6; the script prints nothing, no stop is held). */
  body?: Record<string, unknown>;
}

const NO_CONTENT: IHookOutcome = { status: 204 };

const handleClaudeToolHook = ({ query, body, replayedAt }: IHookDelivery): IHookOutcome => {
  const session = queryString(query, 'session');
  if (!session) return NO_CONTENT;
  const activity = parseClaudeToolActivity(body);
  if (!activity) {
    log.debug({ session }, 'tool hook payload not recognised, ignoring');
    return NO_CONTENT;
  }
  getStatusManager().handleToolActivity('claude', session, activity, replayedAt);
  return NO_CONTENT;
};

/**
 * The Claude stop (F6, F10 steps 1-2): the script posts the hook's own JSON with `session=` in the query. The route
 * decides (within 1 s), applies the stop and answers `{}`: no stop is held (party ruling SIMPLIFY). A replay is judged
 * against its own turn, and one whose body was dropped applies as a plain stop.
 */
const handleClaudeStopHook = async ({ query, body, replayedAt, occurredAt }: IHookDelivery): Promise<IHookOutcome> => {
  const session = queryString(query, 'session');
  if (!session) return { status: 200, body: {} };
  const payload = bodyRecord(body);
  const statusManager = getStatusManager();
  await statusManager.decideClaudeStop(session, {
    hookEvent: typeof payload.hook_event_name === 'string' ? payload.hook_event_name : null,
    sessionId: typeof payload.session_id === 'string' ? payload.session_id : null,
    message: typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : null,
  }, replayedAt);
  const workEvent = translateClaudeHookEvent('stop', undefined, undefined);
  if (workEvent) statusManager.handleProviderEvent('claude', session, workEvent, replayedAt ?? occurredAt, { replayed: replayedAt !== undefined });
  return { status: 200, body: {} };
};

/** The generic events whose payload may carry the session's messaging address (ADR-0050, S1). */
const ADDRESS_EVENTS: ReadonlySet<string> = new Set(['session-start', 'prompt-submit', 'notification']);

/**
 * Store a Claude tab's messaging address after the grammar check (`registerAddress` refuses anything else). A
 * replayed event is skipped: its process may be gone, and the next live event registers again.
 */
const registerClaudeAddress = (event: string, session: string, payload: Record<string, unknown>): void => {
  if (!ADDRESS_EVENTS.has(event) || typeof payload.socket !== 'string') return;
  const tab = getStatusManager().tabForTmuxSession(session);
  if (!tab || tab.panelType !== 'claude-code') return;
  registerAddress({
    tabId: tab.tabId,
    workspaceId: tab.workspaceId,
    socketPath: payload.socket,
    agentSessionId: tab.agentSessionId,
    host: tab.host,
    permissionMode: typeof payload.permissionMode === 'string' ? payload.permissionMode : null,
  });
};

const handleClaudeHook = ({ body, replayedAt, occurredAt }: IHookDelivery): IHookOutcome => {
  const payload = bodyRecord(body);
  const { event, session, notificationType, source } = payload;
  if (typeof event === 'string' && event !== 'poll' && typeof session === 'string' && session) {
    const type = typeof notificationType === 'string' && notificationType ? notificationType : undefined;
    log.debug({ event, session, notificationType: type, source, replayedAt }, `received ${event}${type ? `(${type})` : ''}${typeof source === 'string' ? `(source=${source})` : ''}`);
    // ADR-0050 (D8): a message from another session fires prompt-submit too. It shows a running turn and is neither
    // submit evidence for a tab send nor a new turn for `purplemux done`, which is what `fromTool` already means.
    const translated = translateClaudeHookEvent(event, type, source);
    const workEvent = translated?.kind === 'prompt-submit' && payload.crossSession === true ? { ...translated, fromTool: true as const } : translated;
    if (workEvent) {
      getStatusManager().handleProviderEvent('claude', session, workEvent, replayedAt ?? occurredAt, { replayed: replayedAt !== undefined });
    } else {
      log.debug({ event, session, notificationType: type }, 'unknown claude hook event, ignoring');
    }
    if (replayedAt === undefined) registerClaudeAddress(event, session, payload);
  } else if (replayedAt === undefined) {
    log.debug({ body }, 'poll trigger');
    getStatusManager().poll().catch((err) => {
      log.error({ err }, 'Poll trigger failed');
    });
  }
  return NO_CONTENT;
};

/**
 * A Codex hook's metadata with its transcript judged on real paths by the agent side (S10 review r1 F7, S5b2-2d). One
 * outside ~/.codex/sessions is dropped; when the tab holds that same path (an earlier check that ended unread bound it,
 * #198 r3), the tab's path is cleared. One the agent side could not resolve stays: its words are inside, and each read
 * of it is judged again on the opened file, so it shows read-failed. Dropped, the tab would show no transcript.
 */
const withJudgedCodexTranscript = async (
  tmuxSession: string,
  meta: IAgentHookMetaPatch,
  deadline?: number,
): Promise<IAgentHookMetaPatch> => {
  if (typeof meta.jsonlPath !== 'string') return meta;
  const place = await codexTranscriptPlace(meta.jsonlPath, deadline);
  if (place === 'inside') return meta;
  if (place === 'unread') {
    log.warn({ tmuxSession, jsonlPath: meta.jsonlPath }, 'codex hook transcript could not be resolved: bound, judged at each read');
    return meta;
  }
  log.warn({ tmuxSession, jsonlPath: meta.jsonlPath }, 'codex hook transcript is outside ~/.codex/sessions: ignored');
  const held = getStatusManager().jsonlPathForTmuxSession(tmuxSession) === meta.jsonlPath;
  return { ...meta, jsonlPath: held ? null : undefined };
};

/**
 * The hook's wait for a root refresh (S5b2-2d part 7c-2). A live hook waits no longer than what is left of its one
 * deadline (later_codex_unread_proof), on the caller's side: the shared refresh keeps its own ROOT_REAL_TIMEOUT_MS. A
 * replay has no deadline and waits for the refresh's own limit.
 */
const rootRefreshWithin = (refresh: Promise<unknown>, deadline: number | null): Promise<unknown> => {
  if (deadline === null) return refresh;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const left = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - performance.now())); });
  return Promise.race([refresh, left]).finally(() => clearTimeout(timer));
};

const handleCodexHook = async ({ query, body, replayedAt, occurredAt }: IHookDelivery): Promise<IHookOutcome> => {
  // One deadline for the whole live request, the rollout read and the process proof included (later_codex_unread_proof).
  const deadline = performance.now() + CODEX_HOOK_DEADLINE_MS;
  const payload = bodyRecord(body);
  const tmuxSession = queryString(query, 'tmuxSession');
  if (!tmuxSession) {
    log.warn({ event: payload.hook_event_name }, 'codex hook missing tmuxSession');
    return { status: 400, error: 'missing tmuxSession' };
  }
  const generation = queryString(query, 'generation') || null;
  log.debug(
    { tmuxSession, event: payload.hook_event_name, source: payload.source, replayedAt },
    `codex ${payload.hook_event_name ?? 'unknown'}`,
  );
  const statusManager = getStatusManager();
  // A native subagent's hook shares its parent's pane and generation: it must never re-key the
  // parent tab's session or transcript, nor move its work state (tab-QizeO4, 2026-09-29). Its
  // PermissionRequest is dropped too (architect ruling 2026-09-29, option C): every way of showing
  // it on the tab could leave the tab stuck. What that leaves, stated exactly (ruling A of the
  // send-guard consult): only the inbox dispatcher reads the pane before a paste; `tab send` and the
  // watchdog nudges do not, as before this change. The orchestrator keeper's heartbeat used to stay
  // quiet while a subagent's prompt held the tab in needs-input and no longer does. None of this can
  // happen while Codex tabs launch with --yolo (dangerouslySkipPermissions, true on this host; the
  // Codex orchestrators record approval_policy "never"). A dialog-aware send guard is its own story.
  // A `codex exec` that the agent runs is dropped the same way under a tab bound to another session
  // (later_codex_nested_exec): it inherits the tab's generation and tmux session (subagent-hook.ts, rule 3).
  // S5b2-2d part 7c-2: a transcript that is not under ~/.codex/sessions by the words or the real path known asks the
  // agent side for the root's real path again, beside the rollout read and inside the same deadline, never after it.
  const rootRefresh = typeof payload.transcript_path === 'string' && !isCodexJsonlPath(payload.transcript_path)
    ? rootRefreshWithin(refreshCodexRootReal(), replayedAt === undefined ? deadline : null)
    : null;
  let subagent: boolean;
  try {
    [subagent] = await Promise.all([
      isCodexSubagentHook(payload, statusManager.agentSessionIdForTmuxSession(tmuxSession)),
      rootRefresh,
    ]);
  } catch (err) {
    if (!(err instanceof RolloutUnreadableError)) throw err;
    // Whose hook it is stays unknown (S5b2-2d 4b, consult ruling): applied, it could re-key the parent's tab; dropped, a
    // new root session could stay unbound. Nothing is applied yet, so a live hook answers 503 and its script spools it
    // for the next drain. A replay still in doubt is history only: a deferred one would hold the root's own stop.
    const event = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : 'codex-hook';
    if (replayedAt !== undefined) {
      statusManager.recordSkippedReplay(tmuxSession, event, replayedAt, `rollout-unreadable ${err.code}`);
      return NO_CONTENT;
    }
    log.warn({ tmuxSession, event, sessionId: payload.session_id, code: err.code }, 'codex hook not applied: its rollout could not be read');
    return { status: 503, error: 'codex rollout unreadable' };
  }
  if (subagent) {
    log.debug(
      { tmuxSession, event: payload.hook_event_name, sessionId: payload.session_id, replayedAt },
      'codex subagent hook ignored: it does not describe the tab',
    );
    return NO_CONTENT;
  }
  const { result, translation } = processCodexHookPayload(payload);
  const judgedMeta = async (until?: number) => translation.meta && await withJudgedCodexTranscript(tmuxSession, translation.meta, until);
  const applyHook = (meta: IAgentHookMetaPatch | null | undefined) => {
    const applied = meta
      ? statusManager.applyAgentHookMeta('codex', tmuxSession, meta, replayedAt ?? occurredAt)
      : null;
    if (!applied) return { applied: null };
    // Codex reports each tool call to no signal engine; the turn counts it for the effect counts (story 15).
    if (payload.hook_event_name === 'PostToolUse' && typeof payload.tool_name === 'string') {
      statusManager.handleToolCall('codex', tmuxSession, payload.tool_name, replayedAt ?? occurredAt ?? Date.now());
    }
    if (translation.sessionInfo && !applied.stale) {
      codexHookEvents.emit('session-info', tmuxSession, translation.sessionInfo);
      if (translation.clearSession) codexHookEvents.emit('session-clear', tmuxSession);
    }
    if (translation.event && shouldEmitCodexHookEvent(payload, applied.cliState)) {
      statusManager.handleProviderEvent('codex', tmuxSession, translation.event, replayedAt ?? occurredAt, { replayed: replayedAt !== undefined });
    }
    return { applied };
  };
  if (replayedAt !== undefined) {
    // A replay is checked for attribution only: the live process proof, the
    // tab's lock and the legacy model check are live conditions (ADR-0020).
    // A legacy hook carries no generation to attribute it by, so it is skipped.
    const eventName = typeof payload.hook_event_name === 'string' ? payload.hook_event_name : 'codex-hook';
    // Judged before the gate: after its checks a replay's work runs in one turn.
    const meta = generation ? await judgedMeta() : null;
    const replayed = generation
      ? await withReplayedCodexHookGeneration(tmuxSession, generation, () => applyHook(meta),
        (tabId) => statusManager.codexLaunchLifecycle(tabId))
      : { ok: false as const, reason: 'legacy-unattributable' };
    if (!replayed.ok) statusManager.recordSkippedReplay(tmuxSession, eventName, replayedAt, replayed.reason);
    return NO_CONTENT;
  }
  // Judged inside the tab's lock: a slow check there keeps the order in which the tab's hooks arrived (#198 r1 (2)). It
  // takes what is left of the request's one deadline (later_codex_unread_proof): a check that runs out is unread, which
  // keeps the transcript bound and judged at each read.
  const judgeAndApply = async () => applyHook(await judgedMeta(deadline));
  const guarded = generation
    ? await withValidatedCodexHookGeneration(tmuxSession, generation, judgeAndApply, deadline)
    : await withValidatedLegacyCodexHook(tmuxSession, {
        sessionId: translation.meta?.sessionId ?? null,
        jsonlPath: translation.meta?.jsonlPath,
      }, judgeAndApply);
  // The proof could not be read in time: nothing is applied or held. The script spools the hook on the 503, and the next
  // drain applies it through the replay gate. A final refusal would lose it, and a lost Stop loses the turn end.
  if (!guarded.ok && guarded.reason === CODEX_PROCESS_UNREAD) {
    const cause = 'cause' in guarded ? guarded.cause : undefined;
    log.warn({ tmuxSession, event: payload.hook_event_name, cause }, 'codex hook not applied: its process proof could not be read');
    return { status: 503, error: 'codex process proof unread' };
  }
  if (!guarded.ok || !guarded.value.applied) {
    log.debug({
      tmuxSession,
      event: payload.hook_event_name,
      reason: guarded.ok ? 'unknown-session' : guarded.reason,
    }, 'codex hook skipped');
    return NO_CONTENT;
  }
  if (!result.ok) {
    log.debug({ tmuxSession, event: payload.hook_event_name, reason: result.reason }, 'codex hook skipped');
  }
  return NO_CONTENT;
};

const handleGrokHook = ({ query, body, replayedAt, occurredAt }: IHookDelivery): IHookOutcome => {
  const payload = bodyRecord(body);
  const tmuxSession = queryString(query, 'tmuxSession');
  if (!tmuxSession) {
    log.warn({ event: payload.hookEventName }, 'grok hook missing tmuxSession');
    return { status: 400, error: 'missing tmuxSession' };
  }
  const event = grokHookEvent(payload.hookEventName);
  log.debug(
    { tmuxSession, event: payload.hookEventName, source: payload.source, replayedAt },
    `grok ${payload.hookEventName ?? 'unknown'}`,
  );

  const statusManager = getStatusManager();
  const { result, translation } = processGrokHookPayload(payload);
  const applied = translation.meta
    ? statusManager.applyAgentHookMeta('grok', tmuxSession, translation.meta, replayedAt ?? occurredAt)
    : null;
  if (!applied) {
    log.debug({ tmuxSession, event: payload.hookEventName, reason: 'unknown-session' }, 'grok hook skipped');
    return NO_CONTENT;
  }

  if (translation.sessionInfo && !applied.stale) {
    grokHookEvents.emit('session-info', tmuxSession, translation.sessionInfo);
  }

  // Tool activity feeds the signal engine, not the work-state machine, so it
  // runs alongside the (absent) state event rather than instead of it.
  if (event === 'post_tool_use') {
    const activity = parseGrokToolActivity(payload);
    if (activity) statusManager.handleToolActivity('grok', tmuxSession, activity, replayedAt);
    // A tool that completed cannot still be waiting on a permission prompt.
    // Recovers from a permission_prompt hook whose payload omitted
    // permissionMode (always-approve still auto-resolves wait_ms: 0).
    if (applied.cliState === 'needs-input') {
      statusManager.handleProviderEvent('grok', tmuxSession, { kind: 'prompt-submit' }, replayedAt);
    }
  }

  if (!result.ok) {
    log.debug({ tmuxSession, event: payload.hookEventName, reason: result.reason }, 'grok hook skipped');
  }
  if (translation.event && shouldEmitGrokHookEvent(payload, applied.cliState)) {
    statusManager.handleProviderEvent('grok', tmuxSession, translation.event, replayedAt ?? occurredAt, { replayed: replayedAt !== undefined });
  }
  return NO_CONTENT;
};

const handleAgyHook = async ({ query, body, replayedAt, occurredAt }: IHookDelivery): Promise<IHookOutcome> => {
  const payload = bodyRecord(body);
  const tmuxSession = queryString(query, 'tmuxSession');
  if (!tmuxSession) {
    log.warn({ event: payload.hookEventName }, 'agy hook missing tmuxSession');
    return { status: 400, error: 'missing tmuxSession' };
  }
  const event = agyHookEvent(payload.hookEventName);
  log.debug(
    { tmuxSession, event: payload.hookEventName, replayedAt },
    `agy ${payload.hookEventName ?? 'unknown'}`,
  );

  const statusManager = getStatusManager();
  const conversationId = typeof payload.conversationId === 'string' ? payload.conversationId : null;
  if (conversationId && await isAgySubagentConversation(conversationId)) {
    log.debug(
      { tmuxSession, event: payload.hookEventName, conversationId, replayedAt },
      'agy subagent hook ignored: it does not describe the tab',
    );
    return NO_CONTENT;
  }

  const { result, translation } = processAgyHookPayload(payload);
  const applied = translation.meta
    ? statusManager.applyAgentHookMeta('agy', tmuxSession, translation.meta, replayedAt ?? occurredAt)
    : null;
  if (!applied) {
    log.debug({ tmuxSession, event: payload.hookEventName, reason: 'unknown-session' }, 'agy hook skipped');
    return NO_CONTENT;
  }

  if (translation.sessionInfo && !applied.stale) {
    agyHookEvents.emit('session-info', tmuxSession, translation.sessionInfo);
  }

  if (event === 'post_tool_use') {
    const activity = parseAgyToolActivity(payload);
    if (activity) statusManager.handleToolActivity('agy', tmuxSession, activity, replayedAt);
    if (applied.cliState === 'needs-input') {
      statusManager.handleProviderEvent('agy', tmuxSession, { kind: 'prompt-submit' }, replayedAt);
    }
  }

  if (!result.ok) {
    log.debug({ tmuxSession, event: payload.hookEventName, reason: result.reason }, 'agy hook skipped');
  }
  if (translation.event && shouldEmitAgyHookEvent(payload, applied.cliState)) {
    statusManager.handleProviderEvent('agy', tmuxSession, translation.event, replayedAt ?? occurredAt, { replayed: replayedAt !== undefined });
  }
  return NO_CONTENT;
};

/**
 * The hook route's handler without the HTTP layer: the route calls it for a
 * live POST, the spool drain for a replayed one (ADR-0020), so both apply an
 * event the same way.
 */
export const dispatchHook = async (delivery: IHookDelivery): Promise<IHookOutcome> => {
  const occurredAt = Number(queryString(delivery.query, 'occurredAt'));
  if (delivery.replayedAt === undefined && Number.isSafeInteger(occurredAt) && occurredAt > 0 && occurredAt <= Date.now()) {
    delivery = { ...delivery, occurredAt };
  }
  if (queryString(delivery.query, 'remote') === 'claude') return handleRemoteClaudeHook(delivery);
  switch (localHookHandler(delivery.query)) {
    case 'codex': return handleCodexHook(delivery);
    case 'grok': return handleGrokHook(delivery);
    case 'agy': return handleAgyHook(delivery);
    case 'claude-tool': return handleClaudeToolHook(delivery);
    case 'claude-stop': return handleClaudeStopHook(delivery);
    default: return handleClaudeHook(delivery);
  }
};

// The routing table and the session it reads live in hook-session.ts, a leaf the spool drain reads too (#235 r1 (1)).
export { localHookHandler, localHookSession } from '@/lib/hook-session';
