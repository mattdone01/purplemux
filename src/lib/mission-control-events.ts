import { alertOpenedAttention } from '@/lib/attention-alerts';
import { broadcastMissionUpdate } from '@/lib/mission-control-broadcast';
import { MissionControlError } from '@/lib/mission-control-errors';
import { observeMissionTarget, type TMissionTargetObservation } from '@/lib/mission-control-runtime';
import {
  getMissionControlStore, type IMissionEventAuthority, type IMissionItemOpener, type IMissionNeedsDecisionLineInput, type TMissionRoleGrantInput,
  type TMissionSoProposalInput,
} from '@/lib/mission-control-store';
import {
  NEEDS_DECISION_EVENT_PREFIX, ROLE_GRANT_EVENT_PREFIX, ROLE_GRANT_ITEM_PREFIX, SO_PROPOSAL_ITEM_PREFIX, parseMissionEventBatch,
} from '@/lib/mission-control-validation';
import { readQuestionMinVersion } from '@/lib/mission-question-config';
import { createLogger } from '@/lib/logger';
import {
  ownerItemRecord, readOwnerGateConfig, readPartyRecord, type IOwnerGateSender, type IPartyRecordVerdict,
} from '@/lib/mission-owner-gate';
import type { IMissionOwnerGateContext } from '@/lib/mission-control-store';
import { getWorkspaceById } from '@/lib/workspace-store';
import { readReceiptMode } from '@/lib/mission-receipt-config';
import { RECEIPT_MODE_KEY, RECEIPT_PLACEHOLDER, receiptOwedText } from '@/lib/mission-receipts';
import type { IMissionCallerTab, IMissionReceiptOwed } from '@/lib/mission-control-store';
import type { TMissionProducerEvent } from '@/types/mission-control';

const log = createLogger('mission-control-events');

/**
 * The owner gate's context of each attention event, with its party record read here (a file read is async; the store's
 * transaction is not). An empty map when the gate is off or not asked for.
 */
const ownerGateContexts = async (
  events: ReadonlyArray<{ eventId: string; type: string; payload: unknown }>,
  gate: { sender: IOwnerGateSender | null } | undefined,
): Promise<Map<string, IMissionOwnerGateContext>> => {
  const contexts = new Map<string, IMissionOwnerGateContext>();
  const attention = events.filter((event) => event.type === 'attention.opened' || event.type === 'attention.updated');
  if (!gate || attention.length === 0) return contexts;
  const config = await readOwnerGateConfig();
  if (config.mode === 'off') return contexts;
  const records = new Map<string, Promise<IPartyRecordVerdict>>();
  await Promise.all(attention.map(async (event) => {
    const record = ownerItemRecord((event.payload as { ownerItem?: unknown }).ownerItem);
    if (record && !records.has(record)) records.set(record, readPartyRecord(record, config.recordsRoot));
    contexts.set(event.eventId, {
      mode: config.mode as IMissionOwnerGateContext['mode'],
      ownerChat: config.ownerChat,
      sender: gate.sender,
      fallback: config.fallback,
      ...(record ? { record: await records.get(record)! } : {}),
    });
  }));
  return contexts;
};

/**
 * One batch of Mission Control producer events for one workspace: the validator (question format
 * included, ADR-0037), the server-resolved identities, the orchestrator authority a human review needs,
 * then the store. The events route and the server's own producers (ADR-0041) share it, so a server-made
 * item passes exactly the checks an agent's does.
 */
export const applyMissionEventBatch = async (
  workspaceId: string,
  rawEvents: unknown,
  opener: IMissionItemOpener | null,
  options: {
    serverPrefix?: string;
    soProposals?: ReadonlyMap<string, TMissionSoProposalInput>;
    ndLines?: ReadonlyMap<string, IMissionNeedsDecisionLineInput>;
    /** mc-receipts R7: a role-grant record rides only the role-grant server producer's own events. */
    roleGrants?: ReadonlyMap<string, TMissionRoleGrantInput>;
    /**
     * The owner gate (rule 5) for a tab's own events: the sender is the request's tab. Absent for a server producer's
     * events (a standing-order proposal, a curator-filed order): the server opens those under their own rules, and the
     * NEEDS-DECISION opener checks its sender itself.
     */
    ownerGate?: { sender: IOwnerGateSender | null };
    /**
     * mc-receipts: the request's tab, recorded on each ack, receipt and pin mark; set by the events route only. Its
     * presence puts the batch under `mission.receipt.mode`; a server producer is not gated.
     */
    caller?: IMissionCallerTab | null;
  } = {},
) => {
  const questionMinVersion = await readQuestionMinVersion();
  const { events, lint } = parseMissionEventBatch(rawEvents, { questionMinVersion, serverPrefix: options.serverPrefix });
  if (events.some((event) => event.workspaceId !== workspaceId)) {
    throw new MissionControlError(403, 'forbidden', 'Every event must match the authorized workspace');
  }
  const store = getMissionControlStore();
  const unreplayed = store.unreplayedEventIds(events);
  // An owner action opened with no review by a tab (vel-MC-ACT): the store stamps it external-action when that tab is
  // the configured orchestrator on the run's binding, so the opener's own live identity and the orchestrator are read.
  const unreviewedAction = (event: (typeof events)[number]): boolean => event.type === 'attention.opened'
    && event.payload.humanReview === undefined && (event.payload as { kind?: unknown }).kind === 'action' && opener !== null;
  const targets = new Map<string, TMissionTargetObservation>();
  await Promise.all(events.map(async (event) => {
    if (!unreplayed.has(event.eventId)) return;
    const tabId = event.type === 'run.started' || event.type === 'run.resumed'
      ? event.payload.tabId
      : (event.type === 'attention.opened' || event.type === 'attention.updated')
        ? event.payload.humanReview?.reviewerTabId ?? (unreviewedAction(event) ? opener?.tabId : undefined)
        : undefined;
    if (tabId) targets.set(event.eventId, await observeMissionTarget(event.workspaceId, tabId));
  }));
  const needsReviewAuthority = events.some((event) => unreplayed.has(event.eventId)
    && (event.type === 'attention.opened' || event.type === 'attention.updated')
    && (event.payload.humanReview !== undefined || unreviewedAction(event)));
  const configuredOrchestratorTabId = needsReviewAuthority
    ? (await getWorkspaceById(workspaceId))?.orchestration?.orchestratorTabId ?? null
    : null;
  // An agent that could not be read is not "not live" (#200 r1 (1)): the batch is refused whole, and can be sent again.
  // An unreviewed action needs its opener's identity only when the store could stamp it: the orchestrator's own launch.
  for (const event of events) {
    const target = targets.get(event.eventId);
    if (target?.state !== 'unknown') continue;
    if (unreviewedAction(event) && !(opener?.identity === 'launch' && opener.tabId === configuredOrchestratorTabId)) continue;
    throw new MissionControlError(503, 'target-unknown', `the target agent's state is unknown: ${target.reason}. Nothing was written; send the same events again`);
  }
  const gates = await ownerGateContexts(events.filter((event) => unreplayed.has(event.eventId)), options.ownerGate);
  const receiptMode = options.caller !== undefined ? await receiptModeOf(events.filter((event) => unreplayed.has(event.eventId))) : 'off';
  const authorities = new Map<string, IMissionEventAuthority>();
  for (const event of events) {
    if (!unreplayed.has(event.eventId)) continue;
    const target = targets.get(event.eventId);
    authorities.set(event.eventId, {
      resolvedIdentity: target?.state === 'live' ? target.identity : null,
      configuredOrchestratorTabId,
      opener: event.type === 'attention.opened' ? opener : null,
      ownerGate: gates.get(event.eventId) ?? null,
      caller: options.caller ?? null,
    });
  }
  // The alert rule needs each touched item's state before this batch (story 33: candidate -> open alerts
  // too). Read after the last await and straight before the apply, so nothing can commit in between.
  const previousStates = store.itemStates(events.flatMap((event) =>
    (event.type === 'attention.updated' && unreplayed.has(event.eventId) ? [event.payload.itemId] : [])));
  // A proposal record rides only its own server producer's events (ADR-0041 §1 amendment D7).
  const soProposals = options.serverPrefix && options.soProposals ? options.soProposals : undefined;
  // A NEEDS-DECISION line record rides only the server opener's own events (story PM-2).
  const ndLines = options.serverPrefix === NEEDS_DECISION_EVENT_PREFIX && options.ndLines ? options.ndLines : undefined;
  const roleGrants = options.serverPrefix === ROLE_GRANT_EVENT_PREFIX && options.roleGrants ? options.roleGrants : undefined;
  const { receiptOwed, ...applied } = store.applyEvents(events, authorities, { questionMinVersion, soProposals, ndLines, roleGrants });
  // Warn mode (mc-receipts §2): an answer first acknowledged with no receipt text is logged and told once.
  const receiptWarning = receiptMode === 'warn' ? receiptWarnings(receiptOwed ?? []) : [];
  for (const warning of receiptWarning) {
    log.warn({ workspaceId, answerId: warning.answerId, itemId: warning.itemId, rule: 'receipt-missing', sender: options.caller ?? null },
      `receipt-missing (warn): ${warning.message}`);
  }
  // Warn mode (rule 5): each refusal the gate would make in block mode is logged here and returned to the sender.
  for (const finding of applied.ownerGate ?? []) {
    log.warn({ workspaceId, itemId: finding.itemId, rule: finding.rule, sender: options.ownerGate?.sender ?? null }, `owner gate (warn, would refuse): ${finding.message}`);
  }
  // An item that first becomes owner-visible alerts once (ADR-0032 channels), a server-opened one too; a replayed event never does.
  void alertOpenedAttention({ events: applied.events, fresh: unreplayed, openerTabId: opener?.tabId ?? null, previousStates });
  // An ask the owner must approve or decide, a server-opened NEEDS-DECISION one too, is matched against the standing
  // orders in shadow (ADR-0038 §2); a replay never is. Imported here so the curator never sits in this module's graph.
  const fresh = events.filter((event) => unreplayed.has(event.eventId));
  if (fresh.length) {
    broadcastMissionUpdate({ cursor: applied.cursor, workspaceId });
    void import('@/lib/curator-service').then((curator) => curator.curatorOnMissionEvents(fresh)).catch(() => undefined);
  }
  // The SM withdraws a fleet standing-order proposal with attention.cancelled (ADR-0041 §1 amendment D7): settle it now,
  // not at the next 60 s pass. An answer that came first still decides.
  const withdrawn = fresh.flatMap((event) => (event.type === 'attention.cancelled' && event.payload.itemId.startsWith(SO_PROPOSAL_ITEM_PREFIX)
    ? [event.payload.itemId] : []));
  if (withdrawn.length) {
    void import('@/lib/so-proposal-service').then((m) => withdrawn.forEach((itemId) => m.settleProposalSoon(itemId))).catch(() => undefined);
  }
  // mc-receipts R7: a role grant cancelled with no answer is withdrawn now, not at the next 60 s pass.
  const grantsWithdrawn = fresh.flatMap((event) => (event.type === 'attention.cancelled' && event.payload.itemId.startsWith(ROLE_GRANT_ITEM_PREFIX)
    ? [event.payload.itemId] : []));
  if (grantsWithdrawn.length) {
    void import('@/lib/role-grant-service').then((m) => grantsWithdrawn.forEach((itemId) => m.settleRoleGrantSoon(itemId))).catch(() => undefined);
  }
  // G2 fault a: an item this batch opened as a candidate is told to its opener at once: the owner cannot see it yet.
  const opened = fresh.flatMap((event) => (event.type === 'attention.opened' ? [event.payload.itemId] : []));
  const ownerCannotSee = candidateNotes(store, opened);
  return {
    ...applied, humanInboxPolicy: store.humanInboxPolicy(workspaceId), lint,
    ...(ownerCannotSee.length ? { ownerCannotSee } : {}),
    ...(receiptWarning.length ? { receiptWarning } : {}),
  };
};

/** One answer acknowledged with no receipt, as the events route answers it in warn mode. */
export interface IMissionReceiptWarning extends IMissionReceiptOwed {
  rule: 'receipt-missing';
  message: string;
}

const receiptWarnings = (owed: readonly IMissionReceiptOwed[]): IMissionReceiptWarning[] =>
  owed.map((entry) => ({ ...entry, rule: 'receipt-missing' as const, message: receiptOwedText(entry.answerId) }));

/**
 * The receipt mode of a tab's batch. In block mode a fresh ack with no receipt text is refused, and nothing is written:
 * the refusal names what it measured beside what it expects.
 */
const receiptModeOf = async (fresh: readonly TMissionProducerEvent[]): Promise<'off' | 'warn' | 'block'> => {
  const acks = fresh.filter((event): event is Extract<TMissionProducerEvent, { type: 'answer.acknowledged' }> => event.type === 'answer.acknowledged');
  if (acks.length === 0) return 'off';
  const mode = await readReceiptMode();
  const bare = acks.filter((event) => event.payload.receipt === undefined);
  if (mode === 'block' && bare.length) {
    throw new MissionControlError(400, 'receipt-required',
      `${RECEIPT_MODE_KEY} is block: the ack of answer ${bare.map((event) => event.payload.answerId).join(', ')} carries no receipt `
      + `(measured: no receipt field; expected: one line of 1..500 characters). Ack again with --receipt "${RECEIPT_PLACEHOLDER}", `
      + 'replacing the placeholder with what you will do');
  }
  return mode;
};

/**
 * G2 r3 (G1's rule 5): in block mode a candidate's promotion passes the owner gate too, so the note says what that gate
 * asks. A fixed sentence: it names the mode it applies in, and the gate's own refusal names what was missing.
 */
export const CANDIDATE_GATE_NOTE = "When mission.opener.mode is block, that promotion must also pass the owner gate (rule 5): it must come from the owner's chat (mission.opener.owner-chat) and carry an owner item (an act with its proof, or a question with a party record that needs the owner), else it is refused owner-gate-refused.";

/** One note per candidate item: the opener reads that the owner cannot see it, and what makes it visible. */
export interface IMissionCandidateNote {
  itemId: string;
  state: 'candidate';
  reason: string | null;
  note: string;
}

const candidateNotes = (store: ReturnType<typeof getMissionControlStore>, itemIds: readonly string[]): IMissionCandidateNote[] => {
  if (!itemIds.length) return [];
  const states = store.itemStates(itemIds);
  return itemIds.filter((id) => states.get(id) === 'candidate').map((itemId) => ({
    itemId,
    state: 'candidate' as const,
    reason: store.attentionItem(itemId)?.candidateReason ?? null,
    note: `${itemId} is a candidate: the owner cannot see it yet. It reaches the owner's Needs you list once the workspace's orchestrator reviews it (attention.updated with a humanReview that names a human need). ${CANDIDATE_GATE_NOTE}`,
  }));
};
