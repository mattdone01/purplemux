import fs from 'fs/promises';
import path from 'path';
import { nanoid } from 'nanoid';
import { WINDOWED_INBOX_KINDS, WINDOW_DEFERRAL, WINDOW_EXEMPT_INBOX_KINDS } from '@/lib/coordinator-window';
import { humanRetryRefusal } from '@/lib/human-actions';
import { renderInboxLine, type IInboxFields } from '@/lib/inbox-templates';
import type { IInboxItem, IInboxState, THumanRetryRefusal, TInboxErrorCode, TInboxKind } from '@/types/inbox';
import type { TNoteQueueRefusal } from '@/types/note';
import { serverHome } from '@/lib/homes';

export class InboxError extends Error {
  constructor(readonly code: TInboxErrorCode, message: string, readonly reason: THumanRetryRefusal | null = null) {
    super(message);
  }
}

export const INBOX_MAX_REFUSALS = 30;
export const INBOX_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const BACKOFF_MS = [10_000, 30_000, 120_000, 300_000];
/** A recoverable hold is probed again this long after its last attempt, or earlier on a wake. */
export const HELD_REPROBE_MS = 300_000;

/** 10 s → 30 s → 2 min → 5 min, then 5 min: the wait after the nth refusal. */
export const backoffAfter = (refusals: number): number =>
  BACKOFF_MS[Math.min(Math.max(refusals, 1), BACKOFF_MS.length) - 1];

// ─── pure state transitions ──────────────────────────────────────────────

export interface IEnqueueRequest<K extends TInboxKind = TInboxKind> {
  kind: K;
  targetWorkspaceId: string;
  targetTabId: string;
  dedupeKey: string;
  fields: IInboxFields[K];
  /** Drop the item, never type it, once this time passes (IInboxItem.staleAt). */
  staleAt?: number;
}

const TARGET_WORKSPACE = /^ws-[A-Za-z0-9_-]{1,32}$/;
const TARGET_TAB = /^tab-[A-Za-z0-9_-]{1,32}$/;

export const enqueueInState = <K extends TInboxKind>(
  state: IInboxState,
  req: IEnqueueRequest<K>,
  now: number,
  newId: () => string,
): { state: IInboxState; item: IInboxItem; created: boolean } => {
  if (!TARGET_WORKSPACE.test(req.targetWorkspaceId) || !TARGET_TAB.test(req.targetTabId)) {
    throw new InboxError('inbox-field-invalid', 'inbox target must be a workspace id and a tab id');
  }
  if (typeof req.dedupeKey !== 'string' || !req.dedupeKey || req.dedupeKey.length > 200) {
    throw new InboxError('inbox-field-invalid', 'inbox dedupeKey must be 1-200 characters');
  }
  if (req.kind === 'message') throw new InboxError('inbox-field-invalid', 'a message is queued by enqueueMessageInState, which stores its body');
  const { line } = renderInboxLine(req.kind, req.fields);
  // Per target: one key may be queued once for each recipient (a broadcast).
  const existing = state.items.find((i) => i.state === 'queued' && i.dedupeKey === req.dedupeKey
    && i.targetWorkspaceId === req.targetWorkspaceId && i.targetTabId === req.targetTabId);
  if (existing) return { state, item: existing, created: false };
  const item: IInboxItem = {
    id: newId(),
    kind: req.kind,
    targetWorkspaceId: req.targetWorkspaceId,
    targetTabId: req.targetTabId,
    dedupeKey: req.dedupeKey,
    line,
    createdAt: now,
    notBefore: now,
    attempts: 0,
    lastAttemptAt: null,
    lastRefusal: null,
    state: 'queued',
    deliveredAt: null,
    heldReason: null,
    droppedReason: null,
    expiresAt: now + INBOX_MAX_AGE_MS,
    staleAt: typeof req.staleAt === 'number' && Number.isFinite(req.staleAt) ? req.staleAt : null,
    transitionAt: now,
  };
  return { state: { items: [...state.items, item] }, item, created: true };
};

const replace = (state: IInboxState, id: string, fn: (item: IInboxItem) => IInboxItem): IInboxState => ({
  items: state.items.map((i) => (i.id === id ? fn(i) : i)),
});

const hold = (item: IInboxItem, reason: string, now: number): IInboxItem =>
  ({ ...item, state: 'held', heldReason: reason, transitionAt: item.state === 'held' ? item.transitionAt : now });

const REFUSAL_BUDGET_HOLD = / \(\d+ refusals\)$/;
/**
 * A held `resume` was escalated to the orchestrator, which may resume the tab by hand, and it has
 * no paste-time preflight to catch that; a held `mission` row is closed, so its preflight would
 * only reject the item.
 */
const RECOVERABLE_KINDS: ReadonlySet<TInboxKind> = new Set<TInboxKind>(['note', 'watch', 'deploy']);

/**
 * Held only because its refusal budget ran out, and not yet 24 h old: every refusal names a
 * condition a later look may clear, so the dispatcher keeps probing it slowly. A paste that threw
 * or stranded is never recoverable — typing it again could double it.
 */
export const isRecoverableHold = (item: IInboxItem, now: number): boolean =>
  item.state === 'held' && RECOVERABLE_KINDS.has(item.kind) && REFUSAL_BUDGET_HOLD.test(item.heldReason ?? '') && now < item.expiresAt;

/** Queued, or a recoverable hold: the item may still be typed. */
export const awaitsDelivery = (item: IInboxItem, now: number): boolean =>
  item.state === 'queued' || isRecoverableHold(item, now);

/**
 * Per target tab, a `message` waits only behind messages and a notice only behind notices (ADR-0050): a note waits for
 * a ready tab, a message is typed into a busy one, so neither may hold the other back.
 */
const laneOf = (item: IInboxItem): string =>
  `${item.targetWorkspaceId}/${item.targetTabId}/${item.kind === 'message' ? 'message' : 'notice'}`;

/** A message claimed for its paste: never typed again, whatever happens to the attempt (ADR-0050). */
const isClaimedMessage = (item: IInboxItem): boolean => item.kind === 'message' && typeof item.message?.claimedAt === 'number';

/** Longer than any one message attempt (the typing, two Enters and the reads): a claim this old was never recorded. */
export const CLAIM_STALE_MS = 120_000;

/** A notice claimed for its typing (later_notice_claim): its line may be on the screen. */
export const isClaimedNotice = (item: IInboxItem): boolean => item.kind !== 'message' && typeof item.noticeClaimedAt === 'number';

/** When the item was claimed for its typing (a message's claim or a notice's), or null. */
const claimedAtOf = (item: IInboxItem): number | null => {
  const at = item.kind === 'message' ? item.message?.claimedAt : item.noticeClaimedAt;
  return typeof at === 'number' ? at : null;
};

/**
 * The notice as a retry queues it: no claim, so the line is typed again under a claim of its own, and the mark that the
 * line of the typing before may still be on the screen. In practice the CLI's `inbox retry` gets here: the human route
 * refuses the holds a typing ends in (`transport-uncertain`, `stranded-in-composer`; `humanRetryRefusal`).
 */
const unclaimNotice = (item: IInboxItem): IInboxItem => {
  if (!isClaimedNotice(item)) return item;
  const next: IInboxItem = { ...item, noticeMayShow: true };
  delete next.noticeClaimedAt;
  return next;
};

/**
 * The dispatcher's last step before it types a notice (later_notice_claim), after the preflight: true when the item is
 * still in the state the tick picked it in, has no claim, and is now claimed by this call. A withdraw then leaves it to
 * the outcome of its typing, so a notice typed while its withdrawal lands is recorded delivered, never dropped while the
 * tab shows it. No refusal follows a claim: the typing ends delivered or held.
 */
export const claimNoticeInState = (
  state: IInboxState, id: string, picked: IInboxItem['state'], now: number,
): { state: IInboxState; claimed: boolean } => {
  const item = state.items.find((i) => i.id === id);
  if (!item || item.kind === 'message' || item.state !== picked || isClaimedNotice(item)) return { state, claimed: false };
  return { state: replace(state, id, (i) => ({ ...i, noticeClaimedAt: now })), claimed: true };
};

/**
 * The item's line reached the tab, or may be on its screen: delivered, or a notice claimed for its typing, now or before
 * a retry removed the claim.
 */
export const lineMayShow = (item: IInboxItem): boolean =>
  item.state === 'delivered' || isClaimedNotice(item) || (item.kind !== 'message' && item.noticeMayShow === true);

/**
 * The boot pass for notices (later_notice_claim): a notice claimed when the server stopped may be on the screen, so it is
 * held `transport-uncertain`, never typed again, and keeps its claim. A withdraw then drops it as any hold.
 */
export const holdClaimedNoticesInState = (state: IInboxState, now: number): { state: IInboxState; held: IInboxItem[] } => {
  const held: IInboxItem[] = [];
  const items = state.items.map((item) => {
    if (!isClaimedNotice(item) || !awaitsDelivery(item, now)) return item;
    const next = hold(item, `${TRANSPORT_UNCERTAIN}server-stopped`, now);
    held.push(next);
    return next;
  });
  return { state: held.length ? { items } : state, held };
};

/** A `transport-uncertain` hold names a paste whose outcome is unknown; this one says why. */
export const TRANSPORT_UNCERTAIN = 'transport-uncertain:';

/**
 * A message body is kept only while the item may still be typed: queued, or held without a claim (a retry may queue
 * it again). Every final state and every claimed hold keeps an empty body (ADR-0050), so no reader, and no older
 * release after a rollback, can serve words that will never be typed. The same object comes back when nothing changed.
 */
export const blankSpentBodies = (state: IInboxState): IInboxState => {
  let changed = false;
  const items = state.items.map((item) => {
    if (item.kind !== 'message' || !item.message || item.message.body === '') return item;
    const typable = item.state === 'queued' || (item.state === 'held' && item.message.claimedAt === null);
    if (typable) return item;
    changed = true;
    return { ...item, message: { ...item.message, body: '' } };
  });
  return changed ? { items } : state;
};

/** The refusals `checkComposerReady` gives (composer-readiness.ts): each one says the composer was not ready. */
const COMPOSER_REFUSALS = ['composer-not-ready:', 'composer-not-empty', 'composer-unreadable', 'interactive-prompt-active',
  'native-prompt-active', 'status-unavailable'];

/** A raw `lastRefusal` as one fixed word (NR-1). The raw string can carry another workspace's pane state or an error. */
export const refusalWord = (raw: string | null): Exclude<TNoteQueueRefusal, 'held'> | null => {
  if (raw === null) return null;
  if (raw.startsWith(WINDOW_DEFERRAL)) return 'coordinator-window';
  if (COMPOSER_REFUSALS.some((p) => (p.endsWith(':') ? raw.startsWith(p) : raw === p))) return 'composer-not-ready';
  return 'other';
};

export interface IAheadOf {
  ahead: number;
  oldestAheadSince: number | null;
  headRefusal: TNoteQueueRefusal | null;
}

/**
 * What waits before item `id` at its tab (NR-1): the queued items and the recoverable holds the dispatcher types first,
 * in `dueItems` order (oldest first; a tie keeps the store order). A non-recoverable hold no longer blocks the tab
 * (ADR-0012, 2026-10-08), so it is not counted. Null when `id` itself is not waiting to be typed.
 */
export const aheadOf = (items: readonly IInboxItem[], id: string, now: number): IAheadOf | null => {
  const index = items.findIndex((i) => i.id === id);
  const mine = items[index];
  if (!mine || !awaitsDelivery(mine, now)) return null;
  const before = items.filter((i, k) => k !== index && laneOf(i) === laneOf(mine) && awaitsDelivery(i, now)
    && (i.createdAt < mine.createdAt || (i.createdAt === mine.createdAt && k < index)));
  const head = before.reduce<IInboxItem>((first, i) => (i.createdAt < first.createdAt ? i : first), before[0] ?? mine);
  return {
    ahead: before.length,
    oldestAheadSince: before.length ? head.createdAt : null,
    headRefusal: head.state === 'held' ? 'held' : refusalWord(head.lastRefusal),
  };
};

/**
 * One refusal: back off, or hold after the 30th refusal or past 24 h. A recoverable hold stays held. A claimed message
 * is held `transport-uncertain`: its paste may have run. A message past its TTL is left for the sweep to expire.
 */
export const refuseInState = (state: IInboxState, id: string, reason: string, now: number): IInboxState =>
  replace(state, id, (item) => {
    if (!awaitsDelivery(item, now)) return item;
    const attempts = item.attempts + 1;
    const refused = { ...item, attempts, lastAttemptAt: now, lastRefusal: reason, notBefore: now + backoffAfter(attempts) };
    // A claim names a typing that may have run (a message's ADR-0050 claim; a notice's, later_notice_claim).
    if (claimedAtOf(item) !== null) return hold(refused, `${TRANSPORT_UNCERTAIN}${reason}`, now);
    if (attempts >= INBOX_MAX_REFUSALS) return hold(refused, `${reason} (${attempts} refusals)`, now);
    if (item.kind !== 'message' && now >= item.expiresAt) return hold(refused, `${reason} (undelivered after 24 h)`, now);
    return refused;
  });

/**
 * F6 change 3: the coordinator window defers the item to `until` (ruling, change 2): `notBefore` moves, the reason is
 * kept as `lastRefusal`, and `attempts` is unchanged, so a deferral never spends the 30-refusal budget and never holds
 * a GO. The 24 h rule is unchanged.
 */
export const deferInState = (state: IInboxState, id: string, until: number, reason: string, now: number): IInboxState =>
  replace(state, id, (item) => {
    if (!awaitsDelivery(item, now)) return item;
    const deferred = { ...item, lastAttemptAt: now, lastRefusal: reason, notBefore: until };
    if (now >= item.expiresAt) return hold(deferred, `${reason} (undelivered after 24 h)`, now);
    return deferred;
  });

export const deliverInState = (state: IInboxState, id: string, now: number): IInboxState =>
  replace(state, id, (item) => (awaitsDelivery(item, now)
    ? { ...item, state: 'delivered', deliveredAt: now, lastAttemptAt: now, transitionAt: now }
    : item));

export const holdInState = (state: IInboxState, id: string, reason: string, now: number): IInboxState =>
  replace(state, id, (item) => (awaitsDelivery(item, now) ? hold({ ...item, lastAttemptAt: now }, reason, now) : item));

export const dropForTabInState = (
  state: IInboxState,
  workspaceId: string,
  tabId: string,
  reason: string,
  now: number,
): { state: IInboxState; dropped: IInboxItem[] } => {
  const dropped: IInboxItem[] = [];
  const items = state.items.map((item) => {
    if (item.targetWorkspaceId !== workspaceId || item.targetTabId !== tabId) return item;
    if (item.state !== 'queued' && item.state !== 'held') return item;
    const next: IInboxItem = { ...item, state: 'dropped', droppedReason: reason, transitionAt: now };
    dropped.push(next);
    return next;
  });
  return { state: { items }, dropped };
};

/**
 * Queued or held items past their `staleAt` are dropped (their line is no longer true); a queued message past its TTL
 * is dropped `expired` (a stale instruction typed hours later causes double work, ADR-0050); other queued items
 * past 24 h become held; terminal items 7 days after their last transition are pruned. The same state
 * object comes back when nothing changed, so a quiet tick writes nothing.
 */
export const sweepInState = (state: IInboxState, now: number, options: { prune?: boolean } = {}): IInboxState => {
  const shouldPrune = options.prune !== false;
  let changed = false;
  const items: IInboxItem[] = [];
  for (const item of state.items) {
    if (shouldPrune && item.state !== 'queued' && now - item.transitionAt >= INBOX_RETENTION_MS) {
      changed = true;
      continue;
    }
    if ((item.state === 'queued' || item.state === 'held') && typeof item.staleAt === 'number' && now >= item.staleAt) {
      changed = true;
      items.push({ ...item, state: 'dropped', droppedReason: 'stale', transitionAt: now });
      continue;
    }
    // A claim outlives its attempt only when the outcome write failed: the text may be on the screen (ADR-0050; a
    // notice's claim, later_notice_claim).
    const claimedAt = claimedAtOf(item);
    if (claimedAt !== null && awaitsDelivery(item, now) && now - claimedAt >= CLAIM_STALE_MS) {
      changed = true;
      items.push(hold(item, `${TRANSPORT_UNCERTAIN}outcome-unrecorded`, now));
      continue;
    }
    if (item.state === 'queued' && item.kind === 'message' && now >= item.expiresAt) {
      // A claimed message is never expired: it is held above once its claim is stale.
      if (isClaimedMessage(item)) {
        items.push(item);
        continue;
      }
      changed = true;
      items.push({ ...item, state: 'dropped', droppedReason: 'expired', transitionAt: now });
      continue;
    }
    if (item.state === 'queued' && now >= item.expiresAt) {
      changed = true;
      items.push(hold(item, `${item.lastRefusal ?? 'never ready'} (undelivered after 24 h)`, now));
      continue;
    }
    items.push(item);
  }
  return changed ? { items } : state;
};

/**
 * Withdraw one item still waiting to be typed — queued, or held for a manual retry — because its
 * owner no longer wants it typed (an API-error resume whose episode closed; a note routed to
 * another tab). A delivered or dropped item is untouched. So is a notice whose typing is in flight (claimed, and still
 * awaiting its outcome): it lands as its typing ends, delivered or held (later_notice_claim). A claimed notice held
 * after its typing (`transport-uncertain`, `stranded-in-composer`) is never typed again, and is dropped as before; it
 * keeps its claim, so {@link lineMayShow} still names it.
 */
export const withdrawInState = (state: IInboxState, id: string, reason: string, now: number): IInboxState => {
  const item = state.items.find((i) => i.id === id);
  if (!item || (item.state !== 'queued' && item.state !== 'held')) return state;
  if (isClaimedNotice(item) && awaitsDelivery(item, now)) return state;
  return replace(state, id, (i) => ({ ...i, state: 'dropped', droppedReason: reason, transitionAt: now }));
};

/** Withdraw a waiting (queued or held) item by id; true when it was still waiting. */
export const withdrawNotice = async (id: string, reason: string): Promise<boolean> =>
  mutateInbox((state) => {
    const next = withdrawInState(state, id, reason, Date.now());
    return { state: next, value: next !== state };
  });

/** Drop the queued and held items of every tab `isGone` confirms closed (the boot pass). */
export const dropGoneTargetsInState = (
  state: IInboxState,
  isGone: (workspaceId: string, tabId: string) => boolean,
  now: number,
): { state: IInboxState; dropped: IInboxItem[] } => {
  const dropped: IInboxItem[] = [];
  const items = state.items.map((item) => {
    if ((item.state !== 'queued' && item.state !== 'held') || !isGone(item.targetWorkspaceId, item.targetTabId)) return item;
    const next: IInboxItem = { ...item, state: 'dropped', droppedReason: 'target-tab-closed', transitionAt: now };
    dropped.push(next);
    return next;
  });
  return { state: dropped.length ? { items } : state, dropped };
};

/**
 * A held item goes back to the queue once per call, with a fresh budget. A notice in its typing (a recoverable hold the
 * dispatcher claimed, its outcome not recorded yet) is refused: queued again with no claim, it could be dropped or typed
 * twice while the tab shows it (later_notice_claim).
 */
export const retryInState = (state: IInboxState, id: string, now: number): { state: IInboxState; item: IInboxItem } => {
  const item = state.items.find((i) => i.id === id);
  if (!item) throw new InboxError('inbox-not-found', `inbox item ${id} not found`);
  if (item.state !== 'held') throw new InboxError('inbox-not-held', `inbox item ${id} is ${item.state}, not held`);
  if (isClaimedMessage(item)) throw new InboxError('inbox-not-held', `message ${id} was claimed for typing; it is never typed again`);
  if (isClaimedNotice(item) && awaitsDelivery(item, now)) {
    throw new InboxError('inbox-not-held', `notice ${id} was claimed for typing; its outcome is recorded within about 2 minutes`);
  }
  const newer = state.items.find((i) => i.id !== id && i.state === 'queued' && i.dedupeKey === item.dedupeKey
    && i.targetWorkspaceId === item.targetWorkspaceId && i.targetTabId === item.targetTabId);
  if (newer) throw new InboxError('inbox-not-held', `a newer notice with this key is already queued: ${newer.id}`);
  const next: IInboxItem = {
    ...unclaimNotice(item),
    state: 'queued',
    attempts: 0,
    notBefore: now,
    heldReason: null,
    expiresAt: now + (item.kind === 'message' ? item.expiresAt - item.createdAt : INBOX_MAX_AGE_MS),
    transitionAt: now,
  };
  return { state: replace(state, id, () => next), item: next };
};

// The predicate is defined beside the web form's bounds so the panel can import it without fs.
export { humanRetryRefusal };

/** `retryInState` for a human session: the same transition, refused for a hold `humanRetryRefusal` names. */
export const retryHumanInState = (state: IInboxState, id: string, now: number): { state: IInboxState; item: IInboxItem } => {
  const item = state.items.find((i) => i.id === id);
  const refusal = item?.state === 'held' ? humanRetryRefusal(item) : null;
  if (refusal) throw new InboxError('inbox-not-retryable', `inbox item ${id} is held ${item!.heldReason}; a retry is refused`, refusal);
  return retryInState(state, id, now);
};

/**
 * The next item per target tab and lane, oldest first, a recoverable hold included: due by its backoff (a
 * hold: `HELD_REPROBE_MS` after its last attempt), or woken early by `wake`.
 */
export const dueItems = (state: IInboxState, now: number, wake: (item: IInboxItem) => boolean): IInboxItem[] => {
  const byTab = new Map<string, IInboxItem>();
  const waiting = state.items.filter((i) => awaitsDelivery(i, now)).sort((a, b) => a.createdAt - b.createdAt);
  for (const item of waiting) {
    const key = laneOf(item);
    const head = byTab.get(key);
    // Per tab, strictly in order: a later notice never overtakes a waiting one, with one exception (F6 ruling,
    // change 6): a kind that skips a coordinator's window overtakes a head that waits only on that window.
    if (head === undefined) byTab.set(key, item);
    else if (waitsOnlyOnWindow(head) && WINDOW_EXEMPT_INBOX_KINDS.has(item.kind) && !WINDOW_EXEMPT_INBOX_KINDS.has(head.kind)) byTab.set(key, item);
  }
  const dueAt = (item: IInboxItem) => (item.state === 'held' ? (item.lastAttemptAt ?? item.transitionAt) + HELD_REPROBE_MS : item.notBefore);
  return [...byTab.values()].filter((item) => dueAt(item) <= now || wake(item));
};

/** Queued and last deferred by the coordinator window: nothing but the window holds it back. */
export const waitsOnlyOnWindow = (item: IInboxItem): boolean =>
  item.state === 'queued' && (item.lastRefusal ?? '').startsWith(WINDOW_DEFERRAL);

/**
 * Per target tab, when its oldest item of a windowed kind that waits only on the window, or not yet tried, was created
 * (F6 ruling, change 3: the digest and this item take the next window in age order).
 */
export const windowHeads = (state: IInboxState, now: number): Map<string, number> => {
  const heads = new Map<string, number>();
  for (const item of state.items) {
    if (!awaitsDelivery(item, now) || !(WINDOWED_INBOX_KINDS as readonly string[]).includes(item.kind)) continue;
    if (item.lastRefusal && !waitsOnlyOnWindow(item)) continue;
    const key = `${item.targetWorkspaceId}/${item.targetTabId}`;
    const known = heads.get(key);
    if (known === undefined || item.createdAt < known) heads.set(key, item.createdAt);
  }
  return heads;
};

// ─── I/O ─────────────────────────────────────────────────────────────────

type TInboxHeldListener = (item: IInboxItem) => void;

interface IInboxFileCache {
  file: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  state: IInboxState;
}

const g = globalThis as unknown as {
  __ptInboxLock?: Promise<void>;
  __ptInboxHeldListeners?: Set<TInboxHeldListener>;
  __ptInboxCache?: IInboxFileCache | null;
};
if (!g.__ptInboxLock) g.__ptInboxLock = Promise.resolve();
if (!g.__ptInboxHeldListeners) g.__ptInboxHeldListeners = new Set();

/**
 * Told once per item that becomes `held`, after the write, whatever held it (a
 * refusal budget, 24 h, an uncertain paste). The owning feature escalates.
 */
export const onInboxHeld = (listener: TInboxHeldListener): (() => void) => {
  g.__ptInboxHeldListeners!.add(listener);
  return () => { g.__ptInboxHeldListeners!.delete(listener); };
};

const notifyHeld = (before: IInboxState, after: IInboxState): void => {
  const wasHeld = new Set(before.items.filter((i) => i.state === 'held').map((i) => i.id));
  for (const item of after.items) {
    if (item.state !== 'held' || wasHeld.has(item.id)) continue;
    for (const listener of [...g.__ptInboxHeldListeners!]) {
      try {
        listener(item);
      } catch {
        // a listener's failure never undoes the write
      }
    }
  }
};

export const inboxFile = (): string => path.join(serverHome(), '.purplemux', 'inbox.json');

const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
  let release: () => void;
  const next = new Promise<void>((r) => { release = r; });
  const prev = g.__ptInboxLock!;
  g.__ptInboxLock = next;
  await prev;
  try {
    return await fn();
  } finally {
    release!();
  }
};

const isItem = (value: unknown): value is IInboxItem => {
  if (!value || typeof value !== 'object') return false;
  const i = value as Record<string, unknown>;
  return typeof i.id === 'string' && typeof i.kind === 'string' && typeof i.line === 'string'
    && typeof i.targetWorkspaceId === 'string' && typeof i.targetTabId === 'string' && typeof i.state === 'string';
};

const sameStat = (cached: IInboxFileCache, file: string, st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): boolean =>
  cached.file === file
  && cached.dev === st.dev
  && cached.ino === st.ino
  && cached.size === st.size
  && cached.mtimeNs === st.mtimeNs
  && cached.ctimeNs === st.ctimeNs;

/** Absent file = empty inbox; a file that is not `{ items: [...] }` is refused, not read as empty. */
export const readInboxState = async (): Promise<IInboxState> => {
  const file = inboxFile();
  let st;
  try {
    st = await fs.stat(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      g.__ptInboxCache = null;
      return { items: [] };
    }
    throw err;
  }
  const cached = g.__ptInboxCache;
  if (cached && sameStat(cached, file, st)) {
    return { items: cached.state.items.slice() };
  }
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      g.__ptInboxCache = null;
      return { items: [] };
    }
    throw err;
  }
  let items: unknown;
  try {
    items = (JSON.parse(raw) as { items?: unknown } | null)?.items;
  } catch (err) {
    g.__ptInboxCache = null;
    throw err;
  }
  if (!Array.isArray(items)) {
    g.__ptInboxCache = null;
    throw new Error(`${file} has no "items" array; the inbox is refused until it is repaired or moved aside`);
  }
  // A malformed entry is refused, not skipped: the next write would erase it for good.
  const bad = items.findIndex((item) => !isItem(item));
  if (bad !== -1) {
    g.__ptInboxCache = null;
    throw new Error(`${file} item ${bad} is malformed; the inbox is refused until it is repaired or moved aside`);
  }
  const state: IInboxState = { items: items as IInboxItem[] };
  const after = await fs.stat(file, { bigint: true }).catch(() => null);
  g.__ptInboxCache = after && after.dev === st.dev && after.ino === st.ino && after.size === st.size
    && after.mtimeNs === st.mtimeNs && after.ctimeNs === st.ctimeNs
    ? { file, dev: after.dev, ino: after.ino, size: after.size, mtimeNs: after.mtimeNs, ctimeNs: after.ctimeNs, state }
    : null;
  return { items: state.items.slice() };
};

const writeInboxState = async (state: IInboxState): Promise<void> => {
  const file = inboxFile();
  const tmp = `${file}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await fs.rename(tmp, file);
    const st = await fs.stat(file, { bigint: true }).catch(() => null);
    g.__ptInboxCache = st
      ? { file, dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, state: { items: state.items.slice() } }
      : null;
  } catch (err) {
    g.__ptInboxCache = null;
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
};

/** Read, transform, write under the one inbox lock. */
export const mutateInbox = async <T>(fn: (state: IInboxState) => { state: IInboxState; value: T }): Promise<T> =>
  withLock(async () => {
    const before = await readInboxState();
    const { state: next, value } = fn(before);
    const state = blankSpentBodies(next);
    if (state !== before) {
      await writeInboxState(state);
      notifyHeld(before, state);
    }
    return value;
  });

export const newInboxId = (): string => `i-${nanoid(10)}`;

/**
 * The ONLY entry point for a server-originated notice. The owning feature has
 * already decided the sender may notify this tab; the inbox renders the line
 * from the kind's fixed template and queues it. A `dedupeKey` still queued
 * returns the existing item.
 */
export const enqueueNotice = async <K extends TInboxKind>(req: IEnqueueRequest<K>): Promise<{ item: IInboxItem; created: boolean }> =>
  mutateInbox((state) => {
    const result = enqueueInState(state, req, Date.now(), newInboxId);
    return { state: result.state, value: { item: result.item, created: result.created } };
  });
