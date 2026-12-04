import type { ICaller } from '@/lib/caller';
import type { IOwnerAnswerWrite } from '@/lib/fleet-config-http';
import { FleetConfigError } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';
import type {
  IMissionItemOpener, IMissionOpenRunBinding, IMissionRoleGrantOutcome, IMissionRoleGrantRecord, MissionControlStore, TMissionRoleGrantInput,
} from '@/lib/mission-control-store';
import { ROLE_GRANT_EVENT_PREFIX } from '@/lib/mission-control-validation';
import {
  DECLINED_RESOLUTION, EDITED_REASON, NO, NO_YES_RESOLUTION, YES, buildRoleGrantQuestion, contextCarriesPayload, grantedResolution,
  isHumanSessionActor, notOwnerSessionReason, refusedResolution, roleGrantItemId, roleGrantRefusal, type IRoleGrantPayload,
  type TRoleGrantRefusalCode, type TRoleGrantState,
} from '@/lib/role-grant';
import { describeHolder, holderAddressWords, liveWords, resolveRole, roleShowLine, type IRoleHolderDeps } from '@/lib/role-holders';

// The runtime of a role grant (mc-receipts R7). A launch-verified tab opens the item; the owner answers it in the
// owner's own web or phone session; on that Yes the server writes the fleet key as itself (setter
// `owner-answer:<answerId>`) and resolves the item with the `role show` read-back. One step settles a record, from the answer route, the events route
// (a cancel) and the 60 s pass; one host lock and a conditional record update make it write the key once.

const log = createLogger('role-grant');

export type TRoleGrantErrorCode = 'role-grant-invalid' | 'role-grant-refused' | 'forbidden';

export class RoleGrantError extends Error {
  constructor(readonly code: TRoleGrantErrorCode, readonly status: number, message: string) {
    super(message);
    this.name = 'RoleGrantError';
  }
}

export const isRoleGrantError = (err: unknown): err is RoleGrantError => err instanceof RoleGrantError;

const forbidden = (message: string) => new RoleGrantError('forbidden', 403, message);
const invalid = (message: string) => new RoleGrantError('role-grant-invalid', 400, message);
const refused = (message: string) => new RoleGrantError('role-grant-refused', 409, message);

export interface IRoleGrantDeps {
  now: () => number;
  store: () => Pick<MissionControlStore, 'roleGrant' | 'openRoleGrants' | 'attentionItem' | 'answerById' | 'settleRoleGrant' | 'listOpenRunBindings'>;
  roles: IRoleHolderDeps;
  orchestratorTabId: (workspaceId: string) => Promise<string | null>;
  apply: (workspaceId: string, events: unknown[], opener: IMissionItemOpener | null,
    options: { serverPrefix: string; roleGrants: ReadonlyMap<string, TMissionRoleGrantInput> }) => Promise<unknown>;
  /** The fleet config write on the owner's answer (`writeByOwnerAnswer`). */
  write: (input: IOwnerAnswerWrite) => Promise<{ changed: boolean; version: number | null }>;
  audit: (entry: Record<string, unknown>) => Promise<unknown>;
}

export interface IRoleGrantOpened {
  itemId: string;
  workspaceId: string;
  runId: string;
  key: string;
  value: string | null;
  /** The `role show` line when the item opened. */
  current: string;
}

const g = globalThis as unknown as { __ptRoleGrantLock?: Promise<void> };

/** One open or settle at a time on the host: the open-grant check and the open are one step, and so are a check and its write. */
const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
  let release: () => void;
  const next = new Promise<void>((r) => { release = r; });
  const prev = g.__ptRoleGrantLock ?? Promise.resolve();
  g.__ptRoleGrantLock = next;
  await prev;
  try {
    return await fn();
  } finally {
    release!();
  }
};

/**
 * `role grant` opens one item. The opener must be a launch-verified tab, never the admin token (which sets the key
 * itself). G1's owner-chat route: while the role is held by a tab that is live, or whose liveness is not known, only
 * that tab opens a grant. The bootstrap: while nobody holds the role, or its holder is not live, any launch-verified
 * tab opens one, because only the owner's Yes writes the key and the item quotes the exact key and value.
 */
export const openRoleGrant = async (deps: IRoleGrantDeps, caller: ICaller, input: { key: unknown; value: unknown }): Promise<IRoleGrantOpened> => {
  if (caller.admin) {
    throw forbidden('the admin token sets the key itself (config set); a role grant is opened by a launch-verified tab, for the owner\'s answer');
  }
  if (!caller.verified || caller.identity !== 'launch' || !caller.tabId || !caller.workspaceId) {
    throw forbidden(`a role grant is opened by a launch-verified tab; this caller's identity is ${caller.identity}${caller.verified ? '' : ', not verified'}`);
  }
  const workspaceId = caller.workspaceId;
  const tabId = caller.tabId;
  const refusal = roleGrantRefusal(input.key, input.value);
  if (refusal) throw invalid(refusal);
  const payload: IRoleGrantPayload = { key: input.key as string, value: input.value as string | null };
  return withLock(async () => {
    const role = await resolveRole(deps.roles, 'owner-chat');
    if (role.status === 'unheld' && role.reason === 'source-unreadable') {
      throw refused(`who holds owner-chat could not be read (${role.detail}); nothing was opened`);
    }
    if (role.status === 'held' && role.holder.live !== false && (role.holder.workspaceId !== workspaceId || role.holder.tabId !== tabId)) {
      throw forbidden(`owner-chat is held by ${holderAddressWords(role.holder)}, ${liveWords(role.holder.live)}; only that tab opens a role grant `
        + `while it holds the role, and this caller is ${workspaceId}/${tabId}`);
    }
    const stored = await deps.roles.ownerChatValue();
    if (payload.value === null && stored === null) throw refused(`${payload.key} is not set, so there is nothing to unset`);
    if (payload.value !== null && stored === payload.value) throw refused(`${payload.key} already holds ${payload.value}`);
    const store = deps.store();
    const open = store.openRoleGrants().find((record) => record.key === payload.key);
    if (open) throw refused(`role grant ${open.itemId} for ${payload.key} is still open: wait for the owner's answer, or cancel the item`);
    const orchestratorTabId = await deps.orchestratorTabId(workspaceId);
    const run: IMissionOpenRunBinding | undefined = orchestratorTabId
      ? store.listOpenRunBindings(workspaceId).find((r) => r.binding.tabId === orchestratorTabId) : undefined;
    if (!orchestratorTabId || !run) {
      throw refused(`${workspaceId} has no open Mission Control run bound to its orchestrator: start or resume the run, then open the grant again`);
    }
    const next = payload.value === null ? null : await nextHolderWords(deps.roles, payload.value);
    const current = roleShowLine(role);
    const at = deps.now();
    const itemId = roleGrantItemId(payload, at);
    const eventId = `${ROLE_GRANT_EVENT_PREFIX}open:${itemId}`;
    const event = {
      eventId,
      schemaVersion: 1,
      type: 'attention.opened',
      workspaceId,
      runId: run.runId,
      expectedRevision: 0,
      producerAt: at,
      bindingGeneration: run.binding.generation,
      payload: {
        itemId,
        ...buildRoleGrantQuestion({ ...payload, openerWorkspaceId: workspaceId, openerTabId: tabId, current, next }),
        humanReview: {
          humanNeed: 'decision',
          humanReason: 'Only your answer may write this fleet key: no agent may use the admin token, and you type no command.',
          handling: `Opened by ${workspaceId}/${tabId}; the purplemux server writes the key on your Yes and shows the read-back here.`,
          reviewerTabId: orchestratorTabId,
        },
      },
    };
    const record: TMissionRoleGrantInput = { openerTabId: tabId, key: payload.key, value: payload.value };
    // No opener: the item is the server's, as a standing-order proposal is.
    await deps.apply(workspaceId, [event], null, { serverPrefix: ROLE_GRANT_EVENT_PREFIX, roleGrants: new Map([[eventId, record]]) });
    await deps.audit({ event: 'role-grant-opened', itemId, workspaceId, tabId, key: payload.key, value: payload.value });
    return { itemId, workspaceId, runId: run.runId, key: payload.key, value: payload.value, current };
  });
};

/** The tab a value names, as the owner reads it: `ws-…/tab-… (names), live`. */
const nextHolderWords = async (roles: IRoleHolderDeps, value: string): Promise<string> => {
  const [workspaceId, tabId] = value.split('/');
  const holder = await describeHolder(roles, workspaceId, tabId);
  return `${holderAddressWords(holder)}, ${liveWords(holder.live)}`;
};

export type TRoleGrantOutcome = Exclude<TRoleGrantState, 'open'> | 'none';

/** Close the record once; only the step that closed it writes the audit row. */
const close = async (deps: IRoleGrantDeps, record: IMissionRoleGrantRecord, outcome: Omit<IMissionRoleGrantOutcome, 'decidedAt'>,
  now: number): Promise<TRoleGrantOutcome> => {
  if (!deps.store().settleRoleGrant(record.itemId, { ...outcome, decidedAt: now })) return 'none';
  try {
    await deps.audit({
      event: `role-grant-${outcome.state}`, itemId: record.itemId, workspaceId: record.workspaceId, tabId: record.openerTabId, key: record.key,
      value: record.value, answerId: outcome.answerId, answerActor: outcome.answerActor, reasonCode: outcome.reasonCode, version: outcome.version,
    });
  } catch (err) {
    // The record holds the outcome: a lost audit row is never a lost decision.
    log.warn({ itemId: record.itemId }, `role-grant audit row failed (${err instanceof Error ? err.message : String(err)})`);
  }
  return outcome.state;
};

/**
 * Settle one open grant. Checks, in order: the answer came from the owner's own session (`user`), the stored question
 * is the one the item opened with and quotes the record's payload, and the key and value still pass. Then a Yes writes
 * the key and resolves the item with the read-back; anything else writes nothing. A transient failure throws and leaves
 * the record open for the next pass.
 */
export const settleRoleGrant = (deps: IRoleGrantDeps, itemId: string): Promise<TRoleGrantOutcome> => withLock(async () => {
  const store = deps.store();
  const record = store.roleGrant(itemId);
  if (!record || record.state !== 'open') return 'none';
  const item = store.attentionItem(itemId);
  if (!item) return 'none';
  const now = deps.now();
  if (!item.answerId) {
    if (item.state !== 'cancelled' && item.state !== 'resolved') return 'none';
    return close(deps, record, { state: 'withdrawn', answerId: null, answerActor: null, reasonCode: null, version: null, resolution: null }, now);
  }
  const answer = store.answerById(item.answerId);
  if (!answer) return 'none';
  const base = { answerId: answer.id, answerActor: answer.actor, version: null };
  const refuse = (reasonCode: TRoleGrantRefusalCode, reason: string) =>
    close(deps, record, { ...base, state: 'refused', reasonCode, resolution: refusedResolution(reason) }, now);
  if (!isHumanSessionActor(answer.actor)) return refuse('not-owner-session', notOwnerSessionReason(answer.actor));
  const payload: IRoleGrantPayload = { key: record.key, value: record.value };
  if (record.questionSha256Now !== record.questionSha256 || !contextCarriesPayload(item.context, payload)) return refuse('payload-edited', EDITED_REASON);
  const badValue = roleGrantRefusal(record.key, record.value);
  if (badValue) return refuse('value-invalid', badValue);
  if (answer.optionIds.length !== 1 || answer.optionIds[0] !== YES) {
    const resolution = answer.optionIds.includes(NO) ? DECLINED_RESOLUTION : NO_YES_RESOLUTION;
    return close(deps, record, { ...base, state: 'declined', reasonCode: null, resolution }, now);
  }
  let written: { changed: boolean; version: number | null };
  try {
    written = await deps.write({ key: record.key, value: record.value, answerId: answer.id, itemId });
  } catch (err) {
    if (err instanceof FleetConfigError && err.code === 'config-invalid') return refuse('write-refused', err.message);
    throw err;
  }
  const version = written.changed ? written.version : null;
  const readBack = roleShowLine(await resolveRole(deps.roles, 'owner-chat'));
  return close(deps, record, { ...base, version, state: 'granted', reasonCode: null, resolution: grantedResolution(payload, version, readBack) }, now);
});

/** The 60 s pass in the ADR-0031 §6 tick: every open grant, so a restart after the owner's answer cannot lose a Yes. */
export const runRoleGrantPass = async (deps: IRoleGrantDeps): Promise<Array<{ itemId: string; outcome: TRoleGrantOutcome }>> => {
  const settled: Array<{ itemId: string; outcome: TRoleGrantOutcome }> = [];
  for (const record of deps.store().openRoleGrants()) {
    try {
      const outcome = await settleRoleGrant(deps, record.itemId);
      if (outcome !== 'none') settled.push({ itemId: record.itemId, outcome });
    } catch (err) {
      log.warn({ itemId: record.itemId }, `role grant not settled this pass (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return settled;
};

export const roleGrantDeps = async (): Promise<IRoleGrantDeps> => {
  const [{ getMissionControlStore }, { applyMissionEventBatch }, { getWorkspaceById }, { defaultRoleHolderDeps }, { writeByOwnerAnswer }, { appendCoordinationAudit }] =
    await Promise.all([
      import('@/lib/mission-control-store'),
      import('@/lib/mission-control-events'),
      import('@/lib/workspace-store'),
      import('@/lib/role-holders'),
      import('@/lib/fleet-config-http'),
      import('@/lib/coordination-audit'),
    ]);
  return {
    now: () => Date.now(),
    store: getMissionControlStore,
    roles: await defaultRoleHolderDeps(),
    orchestratorTabId: async (workspaceId) => (await getWorkspaceById(workspaceId))?.orchestration?.orchestratorTabId ?? null,
    apply: (workspaceId, events, opener, options) => applyMissionEventBatch(workspaceId, events, opener, options),
    write: (input) => writeByOwnerAnswer(input),
    audit: appendCoordinationAudit,
  };
};

/** The answer route's and the events route's step for one item; never throws into the caller. */
export const settleRoleGrantSoon = (itemId: string): void => {
  void roleGrantDeps().then((deps) => settleRoleGrant(deps, itemId))
    .catch((err: unknown) => log.warn({ itemId }, `role-grant step failed; the 60 s pass retries (${err instanceof Error ? err.message : String(err)})`));
};
