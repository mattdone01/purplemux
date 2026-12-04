/**
 * The sign-in keeper's one narrow write (token scoping, S6c; ruling Q2 as amended for it alone): a service token with
 * the `sign-in-events` route posts the attention events of its own sign-in items, in the one workspace its token is
 * bound to, and nothing else. This module checks the batch's shape before the store sees it; the store then judges
 * each event as it judges any producer's (schema, revision, binding generation).
 *
 * The shape is the keeper's own (`aws_sso_keeper.py` MissionControl): each event id starts `evt-aws-sso-keeper-`,
 * its type opens, updates or cancels an item, and the item is one of the keeper's sign-in items (`aws-login-`,
 * `aws-sso-end-`, `aws-sso-unknown-`, `aws-network-`, `aws-check-`, `aws-config-`).
 */

export const SIGN_IN_EVENT_TYPES: ReadonlySet<string> = new Set(['attention.opened', 'attention.updated', 'attention.cancelled']);
export const SIGN_IN_EVENT_ID_PREFIX = 'evt-aws-sso-keeper-';
export const SIGN_IN_ITEM_RE = /^aws-(login|sso-end|sso-unknown|network|check|config)-[A-Za-z0-9._:-]{1,120}$/;
export const SIGN_IN_BATCH_MAX = 25;

export interface ISignInBatchVerdict {
  ok: boolean;
  /** Why the batch is refused, naming the event and what was measured. Empty when ok. */
  reason: string;
  /** `<type> <itemId>` per event, for the log line. */
  summary: string[];
}

const refuse = (reason: string): ISignInBatchVerdict => ({ ok: false, reason, summary: [] });

/** Each event of `raw` is one of the keeper's sign-in item events for `workspaceId`; else the first misfit, named. */
export const checkSignInBatch = (raw: unknown, workspaceId: string): ISignInBatchVerdict => {
  if (!Array.isArray(raw) || raw.length === 0) return refuse('events must be a non-empty array');
  if (raw.length > SIGN_IN_BATCH_MAX) return refuse(`a batch holds at most ${SIGN_IN_BATCH_MAX} events; measured ${raw.length}`);
  const summary: string[] = [];
  for (const [i, event] of raw.entries()) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return refuse(`event ${i} is not an object`);
    const e = event as Record<string, unknown>;
    const type = typeof e.type === 'string' ? e.type : '';
    if (!SIGN_IN_EVENT_TYPES.has(type)) {
      return refuse(`event ${i}: type ${JSON.stringify(e.type ?? null)} is not one of ${[...SIGN_IN_EVENT_TYPES].join(', ')}`);
    }
    if (typeof e.eventId !== 'string' || !e.eventId.startsWith(SIGN_IN_EVENT_ID_PREFIX)) {
      return refuse(`event ${i}: eventId does not start ${SIGN_IN_EVENT_ID_PREFIX}`);
    }
    if (e.workspaceId !== workspaceId) return refuse(`event ${i}: workspaceId is not ${workspaceId}`);
    const payload = e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? e.payload as Record<string, unknown> : null;
    const itemId = typeof payload?.itemId === 'string' ? payload.itemId : '';
    if (!SIGN_IN_ITEM_RE.test(itemId)) return refuse(`event ${i}: itemId ${JSON.stringify(payload?.itemId ?? null)} is not a sign-in item`);
    summary.push(`${type} ${itemId}`);
  }
  return { ok: true, reason: '', summary };
};
