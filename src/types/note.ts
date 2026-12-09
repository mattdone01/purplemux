import type { TCallerIdentity } from '@/types/identity';
import type { TCliState } from '@/types/timeline';
import type { INoteEventRecord } from '@/types/worker-event';
import type { TDeliveryState } from '@/types/inbox';

/** A role a note may be addressed to (mc-receipts R2): `role-holders.ts` reads its holder from its one source. */
export type TNoteRole = 'owner-chat' | 'scrum-master' | 'orchestrator' | 'advisor';

// Notes with acknowledgement (ADR-0013): a body the recipient pulls. Only the
// inbox's fixed one-line notice is ever typed into the recipient's tab.

export type TNoteState = 'queued' | 'delivered' | 'acked' | 'undeliverable' | 'expired';
export type TNoteRoutingStatus = 'pending' | 'routed' | 'undeliverable' | 'policyblocked';

export interface INoteAdmission {
  /**
   * Human admission is bound to one target by the authenticated same-origin control.
   * Owner admission is a verified tab holding an active owner grant (ADR-0029); it routes like `coordinator`.
   * Event admission is a verified worker tab whose typed event the server validated in its declared
   * scope (ADR-0043); it routes like `coordinator`.
   */
  mode: 'local' | 'coordinator' | 'human' | 'owner' | 'event' | 'service';
  sender: { workspaceId: string | null; tabId: string | null };
  /** The owner grant that admitted an `owner` note. */
  grantId?: string;
  /** The service token that admitted a `service` note (a `--to-role` send from a timer); it routes like `coordinator`. */
  service?: string;
  humanActor?: string;
  targetWorkspaceId?: string;
  authorizedAt: number;
}

export interface INoteParty {
  /** null for an admin-token sender. */
  workspaceId: string | null;
  tabId: string | null;
  verified: boolean;
  /** How the sender was named (story 36); absent on notes sent before it. */
  identity?: TCallerIdentity;
  /** Set only when the sender's tab held `epic:<slug>` at send time. */
  epic: string | null;
  /** Authenticated browser-session subject; never a CLI tab identity. */
  humanActor?: string;
  /** The service token's name, for a note a service token sent; shown as `svc:<name>`. */
  service?: string;
}

export interface INoteTarget {
  epic: string | null;
  workspaceId: string | null;
  /**
   * mc-receipts R2: a role, resolved again at each routing and paste (as an epic is). Absent on every note not sent
   * `--to-role`; then `epic` and `workspaceId` are null.
   */
  role?: TNoteRole;
  /** The workspace an `orchestrator` role is read in; absent for the fleet-wide roles. */
  roleWorkspaceId?: string;
}

/** How the recipient first received a note: a `note show`, a `note list` that returned it, or its ack. */
export type TNoteReceivedVia = 'show' | 'list' | 'ack';

export interface INote {
  /** `n-<nanoid>`. */
  id: string;
  /** Stable producer key for an idempotent portfolio action or escalation. */
  externalKey?: string;
  /** A typed worker event this note carries (ADR-0043). */
  event?: INoteEventRecord;
  from: INoteParty;
  to: INoteTarget;
  /** ≤ 120 characters, control characters removed. Shown by list/show, never typed. */
  subject: string;
  /** ≤ 16 KiB UTF-8. Shown by show only. */
  body: string;
  createdAt: number;
  state: TNoteState;
  /** Send-time authority. Absent on notes persisted before coordinator routing was introduced. */
  admission?: INoteAdmission;
  /** Routing is separate from composer receipt; `state: delivered` remains the legacy routed value. */
  routingStatus?: TNoteRoutingStatus;
  routingReason?: string | null;
  /** The tab the note was last routed to. */
  deliveredTo: { workspaceId: string; tabId: string } | null;
  /** When the note was FIRST routed (its inbox notice queued): the sender's clock. A re-route keeps it. */
  routedAt: number | null;
  /** When the notice reached the recipient's composer (the inbox item delivered). */
  deliveredAt: number | null;
  inboxItemId: string | null;
  /**
   * mc-receipts (design §1, addition 2): the first pull-read of the note by its routed tab (`note show`, or a `note
   * list` that returned it), or its ack. A line typed into the composer is `deliveredAt`, never this. A re-route clears
   * it with `deliveredAt`. Absent on notes stored before it.
   */
  receivedAt?: number | null;
  receivedBy?: { workspaceId: string; tabId: string } | null;
  receivedVia?: TNoteReceivedVia | null;
  ackedAt: number | null;
  ackedBy: { workspaceId: string; tabId: string | null } | null;
  ackComment: string | null;
  remindedAt: number | null;
  /** The inbox item of the reminder to the current recipient, so a re-route can withdraw it. Absent in notes stored before it existed. */
  reminderItemId?: string | null;
  senderNotifiedAt: number | null;
  /**
   * When the sender of the current bounce was told, or was found to have no tab to tell. Null while that is owed; a
   * route or a re-queue resets it. Absent on notes stored before bounce alerts: those owe none.
   */
  bounceNotifiedAt?: number | null;
  expiredAt: number | null;
  transitionAt: number;
  /**
   * An owner item (PMUX-NOTE-DELIVERY): set at send only by the verified current orchestrator of the sender's
   * workspace. The server then points at the note in its recipient orchestrator, busy included. Absent: an ordinary note.
   */
  ownerItem?: true;
  /**
   * The pointer stamp, per note and route: written before a pointer line is typed (by `note point` or the owner-item
   * pointer), so a note is typed at most once per route, a restart included. A re-queue clears it.
   */
  pointer?: INotePointerStamp | null;
  /** The sender's supersede key (ADR-0050): a newer note of the same sender, route and key refuses this one unacked. */
  supersedeKey?: string;
  /** A server-originated note (`sendSystemLocal`): purplemux's own class, which no tab allow-list governs (G2). */
  system?: true;
  /** The newer note that superseded this one: it is `undeliverable`, final, and no longer open. */
  supersededBy?: string;
}

/** What became of the one pointer line on a route. `typing` is the stamp written before typing. */
export type TNotePointerOutcome = 'typing' | 'submitted' | 'stranded' | 'unverified';

export interface INotePointerStamp {
  /** `<workspaceId>/<tabId>`: the route the line went to. */
  route: string;
  at: number;
  outcome: TNotePointerOutcome;
  /** Who typed it: the sender's `note point`, or the server's owner-item pointer. */
  by: 'point' | 'owner-item';
}

export interface INotesState {
  notes: INote[];
}

export interface INoteReceipt {
  routingStatus: TNoteRoutingStatus;
  routingReason: string | null;
  authorizedSender: INoteAdmission['sender'] | null;
  authorizedRecipient: { workspaceId: string; tabId: string } | null;
  notice: {
    id: string;
    state: 'queued' | 'delivered' | 'held' | 'dropped';
    lastRefusal: string | null;
    heldReason: string | null;
    deliveredAt: number | null;
  } | null;
  /** Kept after the inbox prunes its item. Null means routed, but not known to have reached a composer. */
  composerDeliveredAt: number | null;
  /** NR-1, `notes.send-queue-receipt` on: where the note's notice waits, while it waits. */
  queue?: INoteQueue;
  /** NR-1: present in place of `queue` when the inbox could not be read; the answer itself never fails on it. */
  queueUnavailable?: TNoteQueueUnavailable;
}

/**
 * The fixed words a refusal is shown as (NR-1): to every viewer in `queue.headRefusal`, and to a viewer outside the
 * recipient workspace in place of the raw `notice.lastRefusal` and `notice.heldReason`.
 */
export type TNoteQueueRefusal = 'coordinator-window' | 'composer-not-ready' | 'held' | 'other';

export type TNoteQueueUnavailable = 'inbox-unreadable' | 'view-unreadable';

/**
 * A snapshot of the recipient tab's inbox at `at` (NR-1, ADR-0013 amendment): server-made counts, times and fixed
 * words only. Nothing decides on it; the dispatcher may drain the queue a second later.
 */
export interface INoteQueue {
  at: number;
  targetWorkspaceId: string;
  targetTabId: string;
  targetCliState: TCliState | null;
  /** Queued items and recoverable holds the dispatcher types before this one, at the same tab. */
  ahead: number;
  oldestAheadSince: number | null;
  /** Only when the coordinator window governs the target and is closed: the earliest time, never a promise. */
  windowOpensAt: number | null;
  /** Why the head of the tab's queue (the first of `ahead`, or this notice) last waited; null when it never did. */
  headRefusal: TNoteQueueRefusal | null;
}

/**
 * The state a response reports. A stored `delivered` note is only routed: it reads `pending` while
 * its notice waits in the inbox, `held` while the notice is held, and `delivered` once the notice
 * reached the recipient's composer.
 */
export type TNoteViewState = TNoteState | 'pending' | 'held';

/** mc-receipts (design §1): the four stamps of a note, one shape for every reader. Null: not yet. */
export interface INoteStamps {
  sentAt: number;
  /** The line reached the recipient's composer (the paste). */
  deliveredAt: number | null;
  receivedAt: number | null;
  receivedBy: { workspaceId: string; tabId: string } | null;
  receivedVia: TNoteReceivedVia | null;
  /** The ack: the recipient applied the note. */
  appliedAt: number | null;
  appliedBy: { workspaceId: string; tabId: string | null } | null;
  /** The ack comment, the recipient's receipt text. */
  receipt: string | null;
}

/** A note without its body: what `note list` returns. */
export type INoteView = Omit<INote, 'body' | 'state'> & {
  state: TNoteViewState;
  /** The five delivery states of ADR-0050, read from `state`, which keeps its meaning. */
  delivery: TDeliveryState;
  bodyBytes: number;
  /** Server-made: the words after "from" in the note's inbox line, e.g. `owner (<ws>/<tab>)` (ADR-0029). */
  fromLabel: string;
  receipt?: INoteReceipt;
  stamps: INoteStamps;
};

export type TNoteErrorCode = 'note-not-found' | 'note-too-large' | 'note-target-missing' | 'forbidden' | 'note-invalid' | 'note-cap'
  // `note point` (G7): the target tab is gone, its session is dead, it cannot take a line now, or a bound holds.
  | 'tab-not-found' | 'session-not-running' | 'note-point-not-ready' | 'note-point-too-soon'
  // PMUX-NOTE-DELIVERY: the note already took its one pointer line on this route.
  | 'note-point-spent'
  // mc-receipts R2: `--to-workspace` names a workspace whose name claims a role it does not hold (block mode).
  | 'note-role-name';
