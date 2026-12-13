import fs from 'fs/promises';
import path from 'path';
import { nanoid } from 'nanoid';
import { brandCodedError } from '@/lib/coded-error';
import { NOTE_BODY_MAX_BYTES, NOTE_SUBJECT_MAX } from '@/lib/human-actions';
import { EPIC_SLUG } from '@/lib/lease-policy';
import { noteFromWords } from '@/lib/inbox-templates';
import type { IInboxItem, TDeliveryState } from '@/types/inbox';
import type {
  INote, INoteAdmission, INoteParty, INotePointerStamp, INoteStamps, INoteTarget, INotesState, INoteView, TNoteErrorCode, TNoteReceivedVia,
  TNoteRole, TNoteViewState,
} from '@/types/note';
import { serverHome } from '@/lib/homes';

// Notes with acknowledgement (ADR-0013). Pure state transitions first, then the
// one file store. Routing and delivery live in notes-service.ts.

export class NoteError extends Error {
  constructor(readonly code: TNoteErrorCode, message: string) {
    super(message);
    // The brand the routes check (`isCodedError`): the class itself differs across bundles.
    brandCodedError(this, 'NoteError');
  }
}

export { NOTE_BODY_MAX_BYTES, NOTE_SUBJECT_MAX };
export const NOTE_COMMENT_MAX = 500;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** One reminder to the recipient this long after the notice reached its composer. */
export const NOTE_REMIND_MS = 30 * MIN;
/** One notice to the sender this long after the first routing, if still unacked; once per note. */
export const NOTE_SENDER_NOTICE_MS = 60 * MIN;
/**
 * G7: the sender's one notice comes this early when the line has not reached the recipient's composer, since an owner
 * decision cannot wait the 60 min (nor the inbox's 30 refusals, about 2.4 h). A line in a composer keeps the 60 min.
 */
export const NOTE_UNDELIVERED_NOTICE_MS = 15 * MIN;
/**
 * PMUX-NOTE-DELIVERY: an owner item's sender hears at 5 min that its line has not reached the recipient's composer.
 * Ordinary notes keep 15 min: the coordinator window holds an ordinary note back up to 10 min by design.
 */
export const OWNER_ITEM_UNDELIVERED_NOTICE_MS = 5 * MIN;
/** Owner items one sender may have armed at a time (routed, not yet in a composer, pointer not spent). */
export const OWNER_ITEMS_ARMED_PER_SENDER = 5;
/** A note unacked (or undeliverable) this long after creation expires. */
export const NOTE_EXPIRE_MS = 14 * DAY;
/** How long expiry waits for a sender tab whose liveness is unknown, so its one notice is not lost. */
export const NOTE_EXPIRE_NOTICE_GRACE_MS = DAY;
/** Acked and expired notes are pruned this long after their transition. */
export const NOTE_PRUNE_MS = 14 * DAY;

export const OPEN_STATES = new Set(['queued', 'delivered', 'undeliverable']);
/** Open: an open state, and not superseded (ADR-0050). A superseded note is `undeliverable` and final. */
export const isOpenNote = (note: Pick<INote, 'state' | 'supersededBy'>): boolean => OPEN_STATES.has(note.state) && !note.supersededBy;
/** Open notes one sender may have at a time (queued, delivered or undeliverable). */
export const NOTE_OPEN_PER_SENDER = 50;
const WORKSPACE_ID = /^ws-[A-Za-z0-9_-]{1,32}$/;
const NOTE_ROLES: readonly TNoteRole[] = ['owner-chat', 'scrum-master', 'orchestrator', 'advisor'];
const NOTE_ID = /^n-[A-Za-z0-9_-]{4,32}$/;

export const isNoteId = (value: unknown): value is string => typeof value === 'string' && NOTE_ID.test(value);
export const isEpicSlug = (value: unknown): value is string => typeof value === 'string' && EPIC_SLUG.test(value);

/**
 * Control and format characters (newlines, escapes, bidi overrides) are removed
 * and whitespace collapsed. The subject is shown by list and show, never typed;
 * this keeps it one readable line wherever it is printed.
 */
export const cleanSubject = (raw: unknown): string => {
  if (typeof raw !== 'string') throw new NoteError('note-invalid', 'subject must be text');
  const clean = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) throw new NoteError('note-invalid', 'subject is required');
  return [...clean].slice(0, NOTE_SUBJECT_MAX).join('');
};

export const checkBody = (raw: unknown): string => {
  if (typeof raw !== 'string' || !raw.trim()) throw new NoteError('note-invalid', 'body is required');
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes > NOTE_BODY_MAX_BYTES) {
    throw new NoteError('note-too-large', `body is ${bytes} bytes; the limit is ${NOTE_BODY_MAX_BYTES} (16 KiB)`);
  }
  return raw;
};

/** Exactly one of an epic slug, a workspace id or a role (mc-receipts R2); `roleWorkspace` goes with `orchestrator` alone. */
export const checkTarget = (toEpic: unknown, toWorkspace: unknown, toRole?: unknown, roleWorkspace?: unknown): INoteTarget => {
  const absent = (v: unknown) => v === undefined || v === null || v === '';
  const epic = absent(toEpic) ? null : toEpic;
  const workspaceId = absent(toWorkspace) ? null : toWorkspace;
  const role = absent(toRole) ? null : toRole;
  const named = [epic, workspaceId, role].filter((v) => v !== null).length;
  if (named !== 1) {
    throw new NoteError('note-target-missing', 'exactly one of toEpic, toWorkspace or toRole is required');
  }
  if (!absent(roleWorkspace) && role === null) throw new NoteError('note-target-missing', 'roleWorkspace goes with toRole orchestrator');
  if (role !== null) {
    if (typeof role !== 'string' || !(NOTE_ROLES as readonly string[]).includes(role)) {
      throw new NoteError('note-target-missing', `toRole must be ${NOTE_ROLES.join(', ')}, got ${JSON.stringify(role)}`);
    }
    if (role !== 'orchestrator') {
      if (!absent(roleWorkspace)) throw new NoteError('note-target-missing', `${role} is one holder for the fleet; roleWorkspace goes with orchestrator alone`);
      return { epic: null, workspaceId: null, role: role as TNoteRole };
    }
    if (typeof roleWorkspace !== 'string' || !WORKSPACE_ID.test(roleWorkspace)) {
      throw new NoteError('note-target-missing', `toRole orchestrator needs roleWorkspace, a workspace id, got ${JSON.stringify(roleWorkspace ?? null)}`);
    }
    return { epic: null, workspaceId: null, role: 'orchestrator', roleWorkspaceId: roleWorkspace };
  }
  // The lease grammar, so any holdable epic:<slug> is addressable.
  if (epic !== null && !isEpicSlug(epic)) throw new NoteError('note-target-missing', `toEpic must be an epic slug (${EPIC_SLUG.source}), got ${JSON.stringify(epic)}`);
  if (workspaceId !== null && (typeof workspaceId !== 'string' || !WORKSPACE_ID.test(workspaceId))) {
    throw new NoteError('note-target-missing', `toWorkspace must be a workspace id, got ${JSON.stringify(workspaceId)}`);
  }
  return { epic: epic as string | null, workspaceId: workspaceId as string | null };
};

export const newNoteId = (): string => `n-${nanoid(10)}`;

export const createNote = (
  input: { from: INoteParty; to: INoteTarget; subject: string; body: string; admission: INoteAdmission },
  now: number,
  id: string,
): INote => ({
  id,
  from: input.from,
  to: input.to,
  subject: input.subject,
  body: input.body,
  createdAt: now,
  state: 'queued',
  admission: input.admission,
  routingStatus: 'pending',
  routingReason: null,
  deliveredTo: null,
  routedAt: null,
  deliveredAt: null,
  inboxItemId: null,
  ackedAt: null,
  ackedBy: null,
  ackComment: null,
  remindedAt: null,
  reminderItemId: null,
  senderNotifiedAt: null,
  bounceNotifiedAt: null,
  expiredAt: null,
  transitionAt: now,
});

// ─── transitions (pure: each returns a new note) ──────────────────────────

/** The received stamp belongs to one route, as `deliveredAt` does: a note stored before it keeps no field. */
const noReceipt = (note: INote): Partial<INote> =>
  (note.receivedAt === undefined && note.receivedBy === undefined && note.receivedVia === undefined
    ? {} : { receivedAt: null, receivedBy: null, receivedVia: null });

/**
 * A new delivery restarts the recipient's reminder clock (the recipient may be a different tab).
 * The sender's clock and its one notice belong to the note: a re-route keeps both (review round 2).
 */
export const routed = (note: INote, to: { workspaceId: string; tabId: string }, inboxItemId: string, now: number): INote => ({
  ...note,
  state: 'delivered',
  routingStatus: 'routed',
  routingReason: null,
  deliveredTo: to,
  routedAt: note.routedAt ?? now,
  deliveredAt: null,
  ...noReceipt(note),
  inboxItemId,
  remindedAt: null,
  reminderItemId: null,
  bounceNotifiedAt: null,
  transitionAt: now,
});

export const undeliverable = (note: INote, now: number, reason: string): INote =>
  note.state === 'undeliverable' && note.routingStatus === 'undeliverable' && note.routingReason === reason
    ? note
    : { ...note, state: 'undeliverable', routingStatus: 'undeliverable', routingReason: reason, transitionAt: now };

export const policyBlocked = (note: INote, now: number, reason: string): INote =>
  note.state === 'undeliverable' && note.routingStatus === 'policyblocked' && note.routingReason === reason
    ? note
    : { ...note, state: 'undeliverable', routingStatus: 'policyblocked', routingReason: reason, transitionAt: now };

/** The recipient is gone (its notice dropped, its tab closed, or the epic changed hands): route again. */
export const requeued = (note: INote, now: number): INote => ({
  ...note,
  state: 'queued',
  routingStatus: 'pending',
  routingReason: null,
  deliveredTo: null,
  inboxItemId: null,
  deliveredAt: null,
  ...noReceipt(note),
  remindedAt: null,
  reminderItemId: null,
  bounceNotifiedAt: null,
  pointer: null,
  transitionAt: now,
});

export const reachedComposer = (note: INote, at: number): INote => ({ ...note, deliveredAt: at });
export const reminded = (note: INote, now: number, reminderItemId: string): INote => ({ ...note, remindedAt: now, reminderItemId });
export const senderNotified = (note: INote, now: number): INote => ({ ...note, senderNotifiedAt: now });
export const bounceNotified = (note: INote, now: number): INote => ({ ...note, bounceNotifiedAt: now });
export const expired = (note: INote, now: number): INote => ({ ...note, state: 'expired', expiredAt: now, transitionAt: now });

/** `<workspaceId>/<tabId>`: the key a pointer stamp names its route by. */
export const routeKey = (to: { workspaceId: string; tabId: string }): string => `${to.workspaceId}/${to.tabId}`;

/** The note already took its one pointer line on its current route (any outcome, `typing` included). */
export const pointerSpent = (note: INote): boolean =>
  !!note.pointer && !!note.deliveredTo && note.pointer.route === routeKey(note.deliveredTo);

export const pointerStamped = (note: INote, stamp: INotePointerStamp): INote => ({ ...note, pointer: stamp });

/** The minutes after the first routing at which the sender hears that the line has not reached a composer. */
export const undeliveredNoticeMs = (note: INote): number =>
  (note.ownerItem ? OWNER_ITEM_UNDELIVERED_NOTICE_MS : NOTE_UNDELIVERED_NOTICE_MS);

/**
 * mc-receipts (design §1): the first read of the note by its routed tab. Only the first writes; a later read, or a note
 * already received, comes back unchanged (the same object).
 */
export const received = (note: INote, by: { workspaceId: string; tabId: string }, via: TNoteReceivedVia, at: number): INote =>
  (note.receivedAt ? note : { ...note, receivedAt: at, receivedBy: by, receivedVia: via });

/** The recipient's first receipt: the first of the paste into its composer and its pull-read; null when neither. */
export const firstReceiptAt = (note: INote): number | null => {
  const times = [note.deliveredAt, note.receivedAt ?? null].filter((t): t is number => t !== null);
  return times.length ? Math.min(...times) : null;
};

/** The recipient pulled the note itself (show, list or ack). */
export const pulled = (note: INote): boolean => !!note.receivedAt;

/**
 * The recipient read the body (show) or applied the note (ack): its pointer line has nothing left to say. A `list`
 * receipt shows the subject only, so the note keeps its one pointer line (design §1).
 */
export const bodyRead = (note: INote): boolean => note.receivedVia === 'show' || note.receivedVia === 'ack';

/** The acking tab is the tab the note is routed to: only then is the ack also its receipt (review R2a r1, 2). */
const isRoutedTab = (note: INote, by: { workspaceId: string; tabId: string | null }): by is { workspaceId: string; tabId: string } =>
  !!by.tabId && !!note.deliveredTo && note.deliveredTo.workspaceId === by.workspaceId && note.deliveredTo.tabId === by.tabId;

/** The routed tab reading its own note: not the sender, the admin token or a token with no tab (design §1, notes). */
export const isRecipientRead = (note: INote, caller: { workspaceId: string | null; tabId: string | null; admin: boolean }): boolean =>
  !caller.admin && !!caller.workspaceId && !!caller.tabId && note.state === 'delivered' && note.deliveredTo !== null
  && note.deliveredTo.workspaceId === caller.workspaceId && note.deliveredTo.tabId === caller.tabId
  && !(note.from.workspaceId === caller.workspaceId && note.from.tabId === caller.tabId);

export const acked = (note: INote, by: { workspaceId: string; tabId: string | null }, comment: string | null, now: number): INote => ({
  // `ackedBy` records who applied it; only the routed tab's ack is also its receipt.
  ...(!note.receivedAt && isRoutedTab(note, by) ? received(note, by, 'ack', now) : note),
  state: 'acked',
  ackedAt: now,
  ackedBy: by,
  ackComment: comment,
  transitionAt: now,
});

export const cleanComment = (raw: unknown): string | null => {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new NoteError('note-invalid', 'comment must be text');
  const clean = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return clean ? [...clean].slice(0, NOTE_COMMENT_MAX).join('') : null;
};

/** Acked notes 14 d after the ack, and expired notes 14 d after expiry, are gone. */
export const prune = (state: INotesState, now: number): INotesState => {
  const keep = state.notes.filter((n) => !((n.state === 'acked' || n.state === 'expired') && now - n.transitionAt >= NOTE_PRUNE_MS));
  return keep.length === state.notes.length ? state : { notes: keep };
};

// ─── who may see and act on a note ────────────────────────────────────────

/** The recipient workspace: where it was routed, else the workspace it was addressed to. */
export const recipientWorkspace = (note: INote): string | null => note.deliveredTo?.workspaceId ?? note.to.workspaceId;

export const canShow = (note: INote, caller: { workspaceId: string | null; admin: boolean }): boolean =>
  caller.admin
  || (caller.workspaceId !== null && (caller.workspaceId === recipientWorkspace(note) || caller.workspaceId === note.from.workspaceId));

/** Only the recipient's workspace acks, and only a note that was routed to it. */
export const canAck = (note: INote, caller: { workspaceId: string | null }): boolean =>
  caller.workspaceId !== null && note.deliveredTo !== null && caller.workspaceId === note.deliveredTo.workspaceId;

/** The workspace that sent the note whose notice (or reminder) this inbox item carries, or null. */
export const noticeSenderWorkspace = (state: INotesState, itemId: string): string | null =>
  state.notes.find((n) => n.inboxItemId === itemId || n.reminderItemId === itemId)?.from.workspaceId ?? null;

export const presentedState = (note: INote, notice: Pick<IInboxItem, 'state'> | null): TNoteViewState => {
  if (note.state !== 'delivered' || note.deliveredAt !== null || notice?.state === 'delivered') return note.state;
  return notice?.state === 'held' ? 'held' : 'pending';
};

/** `notice` is the note's own inbox item (`inboxItemId`), or null when it is gone or unread. */
export const viewOf = (note: INote, notice: Pick<IInboxItem, 'state'> | null): INoteView => {
  const { body, ...rest } = note;
  const fromLabel = noteFromWords({
    workspaceId: note.from.workspaceId,
    tabId: note.from.tabId,
    human: note.admission?.mode === 'human',
    owner: note.admission?.mode === 'owner',
    service: note.admission?.mode === 'service' ? note.from.service : undefined,
  });
  const state = presentedState(note, notice);
  return {
    ...rest, state, delivery: noteDelivery(state), bodyBytes: Buffer.byteLength(body, 'utf8'), fromLabel,
    stamps: stampsOf(note, notice),
  };
};

/** mc-receipts (design §1): sent, delivered (the paste), received (the first pull or ack) and applied (the ack). */
export const stampsOf = (note: INote, notice: Pick<IInboxItem, 'state'> & { deliveredAt?: number | null } | null): INoteStamps => ({
  sentAt: note.createdAt,
  deliveredAt: note.deliveredAt ?? (notice?.state === 'delivered' ? notice.deliveredAt ?? null : null),
  receivedAt: note.receivedAt ?? null,
  receivedBy: note.receivedBy ?? null,
  receivedVia: note.receivedVia ?? null,
  appliedAt: note.ackedAt,
  appliedBy: note.ackedBy,
  receipt: note.ackComment,
});

/** ADR-0050: queued and pending read queued; delivered and acked read delivered; undeliverable reads refused. */
export const noteDelivery = (state: TNoteViewState): TDeliveryState => {
  if (state === 'queued' || state === 'pending') return 'queued';
  if (state === 'delivered' || state === 'acked') return 'delivered';
  if (state === 'undeliverable') return 'refused';
  return state;
};

// ─── the file store ───────────────────────────────────────────────────────

interface INotesFileCache {
  file: string;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  state: INotesState;
}

const g = globalThis as unknown as { __ptNotesLock?: Promise<void>; __ptNotesCache?: INotesFileCache | null };
if (!g.__ptNotesLock) g.__ptNotesLock = Promise.resolve();

export const notesFile = (): string => path.join(serverHome(), '.purplemux', 'notes.json');

const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
  let release: () => void;
  const next = new Promise<void>((r) => { release = r; });
  const prev = g.__ptNotesLock!;
  g.__ptNotesLock = next;
  await prev;
  try {
    return await fn();
  } finally {
    release!();
  }
};

const isNote = (value: unknown): value is INote => {
  if (!value || typeof value !== 'object') return false;
  const n = value as Record<string, unknown>;
  return isNoteId(n.id) && typeof n.state === 'string' && typeof n.body === 'string' && typeof n.subject === 'string'
    && !!n.from && typeof n.from === 'object' && !!n.to && typeof n.to === 'object';
};

const sameNotesStat = (cached: INotesFileCache, file: string, st: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): boolean =>
  cached.file === file
  && cached.dev === st.dev
  && cached.ino === st.ino
  && cached.size === st.size
  && cached.mtimeNs === st.mtimeNs
  && cached.ctimeNs === st.ctimeNs;

/** Absent file = no notes; a file that is not `{ notes: [...] }` is refused, not read as empty. */
export const readNotesState = async (): Promise<INotesState> => {
  const file = notesFile();
  let st;
  try {
    st = await fs.stat(file, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      g.__ptNotesCache = null;
      return { notes: [] };
    }
    throw err;
  }
  const cached = g.__ptNotesCache;
  if (cached && sameNotesStat(cached, file, st)) {
    return { notes: cached.state.notes.slice() };
  }
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      g.__ptNotesCache = null;
      return { notes: [] };
    }
    throw err;
  }
  let notes: unknown;
  try {
    notes = (JSON.parse(raw) as { notes?: unknown } | null)?.notes;
  } catch (err) {
    g.__ptNotesCache = null;
    throw err;
  }
  if (!Array.isArray(notes)) {
    g.__ptNotesCache = null;
    throw new Error(`${file} has no "notes" array; notes are refused until it is repaired or moved aside`);
  }
  // A malformed entry is refused, not skipped: the next write would erase it for good.
  const bad = notes.findIndex((n) => !isNote(n));
  if (bad !== -1) {
    g.__ptNotesCache = null;
    throw new Error(`${file} note ${bad} is malformed; notes are refused until it is repaired or moved aside`);
  }
  const state: INotesState = { notes: notes as INote[] };
  const after = await fs.stat(file, { bigint: true }).catch(() => null);
  g.__ptNotesCache = after && after.dev === st.dev && after.ino === st.ino && after.size === st.size
    && after.mtimeNs === st.mtimeNs && after.ctimeNs === st.ctimeNs
    ? { file, dev: after.dev, ino: after.ino, size: after.size, mtimeNs: after.mtimeNs, ctimeNs: after.ctimeNs, state }
    : null;
  return { notes: state.notes.slice() };
};

const writeNotesState = async (state: INotesState): Promise<void> => {
  const file = notesFile();
  const tmp = `${file}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(tmp, JSON.stringify(state), { mode: 0o600 });
    await fs.rename(tmp, file);
    const st = await fs.stat(file, { bigint: true }).catch(() => null);
    g.__ptNotesCache = st
      ? { file, dev: st.dev, ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, state: { notes: state.notes.slice() } }
      : null;
  } catch (err) {
    g.__ptNotesCache = null;
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
};

/** Read, transform, write under the one notes lock. */
export const mutateNotes = async <T>(fn: (state: INotesState) => Promise<{ state: INotesState; value: T }> | { state: INotesState; value: T }): Promise<T> =>
  withLock(async () => {
    const before = await readNotesState();
    const { state, value } = await fn(before);
    if (state !== before) await writeNotesState(state);
    return value;
  });

export const replaceNote = (state: INotesState, note: INote): INotesState => ({
  notes: state.notes.map((n) => (n.id === note.id ? note : n)),
});
