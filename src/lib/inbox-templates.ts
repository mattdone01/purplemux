import type { TInboxKind } from '@/types/inbox';
import { SERVICE_NAME_RE } from '@/lib/service-name';
import { DEPLOY_NO_RESTART_VERDICTS, type TDeployNoRestartVerdict } from '@/types/deploy';

// One fixed template per notice kind (ADR-0012). `deliverPrompt` submits the
// line as a user turn, so the line carries NO caller-supplied text: only
// server-made ids, server-resolved workspace and tab ids, server-computed
// times and counts, and — for a watch, which goes only to the tab that
// registered it — that tab's own validated target. An epic slug is not typed:
// any tab may hold `epic:<words>`, so it is read with `note show`.
// A field that fails its grammar is refused, never cleaned up: cleaning is how
// a subject would leak through one character class at a time.

export class InboxFieldError extends Error {
  readonly code = 'inbox-field-invalid' as const;
}

const GRAMMAR = {
  noteId: /^n-[A-Za-z0-9_-]{4,32}$/,
  watchId: /^w-[A-Za-z0-9_-]{4,32}$/,
  deployId: /^d-[A-Za-z0-9_-]{4,32}$/,
  resumeId: /^r-[A-Za-z0-9_-]{4,32}$/,
  messageId: /^i-[A-Za-z0-9_-]{1,32}$/,
  sha: /^[0-9a-f]{7,40}$/,
  // A GitHub login (a bot's carries `[bot]`).
  login: /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/,
  // Server-made only: a UUID (answer ids) or a deterministic `<prefix>-<32 hex>`.
  // Producer-chosen Mission Control item ids ("question-1") are text, not ids.
  missionId: /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z]{1,16}-[0-9a-f]{32})$/,
  workspaceId: /^ws-[A-Za-z0-9_-]{1,32}$/,
  tabId: /^tab-[A-Za-z0-9_-]{1,32}$/,
  // owner/repo#123, owner/repo@ref, a lease name (lease-policy grammar), or aws-sso:<profile> (ADR-0041).
  watchTarget: /^(?:[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}(?:#\d{1,7}|@[A-Za-z0-9_./-]{1,100})|[a-z][a-z0-9-]{1,31}:[a-z0-9._/@#:+-]{1,200}|aws-sso:[A-Za-z0-9._-]{1,64})$/,
} as const;

type TGrammar = keyof typeof GRAMMAR;

const field = (name: string, value: unknown, grammar: TGrammar): string => {
  if (typeof value !== 'string' || !GRAMMAR[grammar].test(value)) {
    throw new InboxFieldError(`inbox field ${name} does not match its grammar (${grammar})`);
  }
  return value;
};

const time = (name: string, value: unknown): string => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 8.64e15) {
    throw new InboxFieldError(`inbox field ${name} must be an epoch-ms integer`);
  }
  return new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
};

const count = (name: string, value: unknown): string => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 1_000_000) {
    throw new InboxFieldError(`inbox field ${name} must be a whole number`);
  }
  return String(value);
};

/** Which note notice this is (ADR-0013). A server enum, never caller text. */
// No `acked` event (F6): an ack types nothing into the sender, who reads the state with `purplemux note list`.
// `undelivered` (G7) goes to the sender at 15 min (an owner item: 5 min) when the line has not reached the recipient's
// composer; the line states its own minutes (`afterMinutes`).
// `bounced` goes to the sender at once when the note has no live recipient.
export type TNoteEvent = 'delivered' | 'reminder' | 'unacked' | 'undelivered' | 'expired' | 'bounced';
const NOTE_EVENTS: readonly TNoteEvent[] = ['delivered', 'reminder', 'unacked', 'undelivered', 'expired', 'bounced'];

/** Why a note has no live recipient: the server's routing reasons, and the words a bounced line types for each. */
export const NOTE_BOUNCE_REASONS = {
  'target-epic-unowned': 'nobody live holds its epic',
  'target-coordinator-unavailable': 'its target workspace has no live orchestrator',
  // mc-receipts R2: a note sent --to-role.
  'target-role-unheld': 'nobody holds the role',
  'target-role-holder-not-live': 'the tab that holds the role is not live',
} as const;
export type TNoteBounceReason = keyof typeof NOTE_BOUNCE_REASONS;

export const isNoteBounceReason = (value: unknown): value is TNoteBounceReason =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(NOTE_BOUNCE_REASONS, value);

/**
 * The words after "from" in a note line, and the note view's `fromLabel` (ADR-0013, ADR-0029): one
 * owner of the vocabulary. The inputs are server-made: the stored sender ids and the admission mode.
 * It checks no grammar; the inbox template checks its fields before it calls this.
 */
export const noteFromWords = (from: {
  workspaceId: string | null;
  tabId: string | null;
  human: boolean;
  owner: boolean;
  service?: string;
}): string => {
  if (from.human) return 'human';
  if (from.service) return `svc:${from.service}`;
  if (from.workspaceId === null) return 'admin';
  const party = `${from.workspaceId}/${from.tabId === null ? 'workspace' : from.tabId}`;
  return from.owner ? `owner (${party})` : party;
};

/**
 * `fromWorkspaceId: null` is an admin-token or human sender; `fromHuman` disambiguates them.
 * `fromOwner` marks a note sent under an owner grant (ADR-0029); it needs a sender workspace.
 * `fromService` names the service token of a note it sent (no sender workspace); the line says `svc:<name>`.
 * `fromTabId: null` is a workspace token with no tab.
 * `event` defaults to `delivered`; `reminder` goes to the recipient, `unacked`, `undelivered`, `expired` and `bounced`
 * to the sender. `reason` is required on `bounced` alone. `afterMinutes` is the `undelivered` notice's own delay (15
 * when absent). `ownerItem` marks a pointer line for a note its sender flagged as an owner item. `listHint` (NR-2') ends a
 * `delivered` or `reminder` line with the list command in place of the note's own show and ack commands.
 */
export interface INoteFields { noteId: string; fromWorkspaceId: string | null; fromTabId: string | null;
  fromHuman?: boolean; fromOwner?: boolean; fromService?: string; sentAt: number; event?: TNoteEvent; reason?: TNoteBounceReason;
  afterMinutes?: number; ownerItem?: boolean; listHint?: boolean }

/** NR-2' (design ruling E): the fixed tail of a recipient note line while `notes.list-hint.<wsId>` is on. */
export const LIST_HINT_TAIL = 'run purplemux note list --open --to-me, then ack each';
/** What a watch notice reports (ADR-0015). Every value is a server enum or a grammar-checked id. */
export type TWatchNotice = 'merged' | 'closed' | 'head-moved' | 'checks-settled' | 'moved' | 'free' | 'signed-in' | 'failing' | 'expired';
const WATCH_NOTICES: readonly TWatchNotice[] = ['merged', 'closed', 'head-moved', 'checks-settled', 'moved', 'free', 'signed-in', 'failing', 'expired'];
const WATCH_FAILURES = ['http-404', 'http-403', 'rate-limited', 'timeout', 'auth', 'gh-missing', 'sso-config', 'other'] as const;
const WATCH_UNTILS = ['merged', 'closed', 'head-moved', 'checks-settled', 'moved', 'free', 'signed-in'] as const;

/**
 * `sha` is the head (or ref) now, `fromSha` the baseline; `green`/`red` count settled checks;
 * `code` is a failing notice's server-classified token; `until` the condition an expired watch waited for;
 * `expiresAt` the SSO token's own expiry on a `signed-in` notice (ADR-0041).
 */
export interface IWatchFields {
  watchId: string;
  target: string;
  notice: TWatchNotice;
  sha?: string;
  fromSha?: string;
  /** A closed notice: the GitHub login that closed the PR, when GitHub names one (G3). */
  closer?: string;
  green?: number;
  red?: number;
  /** Successful checks only; neutral and skipped checks do not prove a CI dependency cleared. */
  successful?: number;
  code?: (typeof WATCH_FAILURES)[number];
  until?: (typeof WATCH_UNTILS)[number];
  expiresAt?: number;
}
/**
 * Story 13: the restart notice. `withdrawn` (later_deploy_withdraw_notice): the closing line to a tab that got the
 * notice, when the deploy ended with no restart; its verdict is a server enum, never the deploy's own text.
 */
export type IDeployFields =
  | { event?: 'restart'; deployId: string; restartAt: number; inMinutes: number }
  | { event: 'withdrawn'; deployId: string; restartAt: number; verdict: TDeployNoRestartVerdict };
/**
 * Mission Control (story 12). `answer` (the default): an answer is waiting; the ack command is pulled with
 * `mission answers`. `bootstrap`: a reconcile request; its steps are pulled with `mission bootstrap`.
 * `bootstrapKey` is server-made (`boot-<32 hex>`), never the caller's bootstrap id.
 */
export type IMissionFields =
  | { event?: 'answer'; answerId: string; workspaceId: string; readyAt: number }
  | { event: 'bootstrap'; bootstrapKey: string; workspaceId: string }
  /** ADR-0051 §4: the owner replied on an item's thread; the comment id is server-made, the item id is not typed. */
  | { event: 'comment'; commentId: string; workspaceId: string; repliedAt: number }
  // mc-receipts (design §2 lines 2-5, §3, §8): the receipt watchdog's lines. Server-made fields only.
  /** Line 2, to the receiver: `count` owner answers not read or acknowledged, the oldest named. */
  | { event: 'reminder'; answerId: string; workspaceId: string; count: number; oldestAt: number }
  /** Line 3, to the Scrum Master: one answer not received after `minutes` min, for a server-enum reason. */
  | { event: 'unreceived'; answerId: string; workspaceId: string; answeredAt: number; minutes: number; reason: TMissionUnreceivedReason }
  /** Line 4, to the receiver once per AEDT day: `count` answers received and not done over 24 h. */
  | { event: 'nudge'; answerId: string; workspaceId: string; count: number; oldestReceivedAt: number }
  /** Line 5, to the tab that read: it read the answer and sent no receipt. */
  | { event: 'receipt-due'; answerId: string; readAt: number }
  /** §8.2, to the owner-chat holder once per workspace: a workspace gone with open owner answers and no delete record. */
  | { event: 'orphaned'; answerId: string; workspaceId: string; count: number; noReceipt: number }
  /** §8.2, to the owner-chat holder at a delete that closed an open question or an answer with no receipt. */
  | { event: 'workspace-deleted'; recordId: string; workspaceId: string; openQuestions: number; answersNoReceipt: number }
  /** §3 first start, to the Scrum Master: the counts written `baseline`, which take their next steps on their clocks. */
  | { event: 'baseline'; recordId: string; notReceived: number; overdue: number };

/** Why an answer is not received (design §2 line 3): a server enum, never caller text. */
export const MISSION_UNRECEIVED_REASONS = ['no-live-receiver', 'screen-held', 'receiver-busy', 'not-read'] as const;
export type TMissionUnreceivedReason = (typeof MISSION_UNRECEIVED_REASONS)[number];

const answers = (n: string): string => `${n} owner answer${n === '1' ? '' : 's'}`;
export interface IResumeFields { resumeId: string }
/**
 * The header of a queued `tab send` (ADR-0050): server-made fields only. The body is typed below it, unchanged, and only
 * inside the sender's own workspace (the ADR-0012 amendment); it is never part of this line.
 */
export interface IMessageFields { messageId: string; fromWorkspaceId: string; fromTabId: string | null; queuedAt: number }

export interface IInboxFields {
  note: INoteFields;
  watch: IWatchFields;
  deploy: IDeployFields;
  mission: IMissionFields;
  resume: IResumeFields;
  message: IMessageFields;
}

/** The checked id and the sender words every note line starts with (ADR-0013). */
const noteHead = (f: INoteFields): { id: string; from: string; owner: boolean } => {
  const id = field('noteId', f.noteId, 'noteId');
  if (f.fromHuman !== undefined && typeof f.fromHuman !== 'boolean') {
    throw new InboxFieldError('inbox field fromHuman must be boolean');
  }
  if (f.fromOwner !== undefined && typeof f.fromOwner !== 'boolean') {
    throw new InboxFieldError('inbox field fromOwner must be boolean');
  }
  if (f.fromService !== undefined && (typeof f.fromService !== 'string' || !SERVICE_NAME_RE.test(f.fromService))) {
    throw new InboxFieldError('inbox field fromService must be a service name');
  }
  const human = f.fromHuman === true;
  const owner = !human && f.fromOwner === true;
  if (owner && f.fromWorkspaceId === null) throw new InboxFieldError('inbox field fromOwner needs fromWorkspaceId');
  const checked = human || f.fromWorkspaceId === null
    ? { workspaceId: f.fromWorkspaceId, tabId: f.fromTabId }
    : {
      workspaceId: field('fromWorkspaceId', f.fromWorkspaceId, 'workspaceId'),
      tabId: f.fromTabId === null ? null : field('fromTabId', f.fromTabId, 'tabId'),
    };
  const service = !human && f.fromWorkspaceId === null ? f.fromService : undefined;
  return { id, from: noteFromWords({ ...checked, human, owner, service }), owner };
};

type TRenderer<K extends TInboxKind> = (fields: IInboxFields[K]) => { recordId: string; line: string };


/** The receipt watchdog's lines (mc-receipts design §2 lines 2-5, §3, §8); null for any other mission event. */
const missionReceiptLine = (f: IMissionFields): { recordId: string; line: string } | null => {
  switch (f.event) {
    case 'reminder': {
      const id = field('answerId', f.answerId, 'missionId');
      const ws = field('workspaceId', f.workspaceId, 'workspaceId');
      return { recordId: id, line: `[purplemux mission ${id}] reminder: ${answers(count('count', f.count))} not read or acknowledged, oldest answered at ${time('oldestAt', f.oldestAt)} — purplemux mission answers -w ${ws}; ack each now with --receipt` };
    }
    case 'unreceived': {
      const id = field('answerId', f.answerId, 'missionId');
      const ws = field('workspaceId', f.workspaceId, 'workspaceId');
      if (!(MISSION_UNRECEIVED_REASONS as readonly unknown[]).includes(f.reason)) throw new InboxFieldError('inbox field reason is not an unreceived reason');
      return { recordId: id, line: `[purplemux mission ${id}] the owner's answer of ${time('answeredAt', f.answeredAt)} in ${ws} is not received after ${count('minutes', f.minutes)} min (${f.reason}) — purplemux mission receipts -w ${ws}` };
    }
    case 'nudge': {
      const id = field('answerId', f.answerId, 'missionId');
      const ws = field('workspaceId', f.workspaceId, 'workspaceId');
      return { recordId: id, line: `[purplemux mission ${id}] ${answers(count('count', f.count))} received and not done over 24 h, oldest received at ${time('oldestReceivedAt', f.oldestReceivedAt)} — purplemux mission answers -w ${ws} --unresolved; resolve each when done, or pin it` };
    }
    case 'receipt-due': {
      const id = field('answerId', f.answerId, 'missionId');
      return { recordId: id, line: `[purplemux mission ${id}] you read the owner's answer at ${time('readAt', f.readAt)} and sent no receipt — ack it with --receipt "<what you will do>"` };
    }
    case 'orphaned': {
      const id = field('answerId', f.answerId, 'missionId');
      const ws = field('workspaceId', f.workspaceId, 'workspaceId');
      return { recordId: id, line: `[purplemux mission ${id}] workspace ${ws} is gone and holds ${count('count', f.count)} open owner answer${f.count === 1 ? '' : 's'} (${count('noReceipt', f.noReceipt)} with no receipt) — purplemux mission close-deleted --workspace ${ws} --list` };
    }
    case 'workspace-deleted': {
      const id = field('recordId', f.recordId, 'missionId');
      const ws = field('workspaceId', f.workspaceId, 'workspaceId');
      const open = count('openQuestions', f.openQuestions);
      return { recordId: id, line: `[purplemux mission ${id}] workspace ${ws} deleted: ${open} open question${f.openQuestions === 1 ? '' : 's'} and ${answers(count('answersNoReceipt', f.answersNoReceipt))} with no receipt were closed — purplemux mission close-deleted --workspace ${ws} --list` };
    }
    case 'baseline': {
      const id = field('recordId', f.recordId, 'missionId');
      return { recordId: id, line: `[purplemux mission ${id}] receipt watchdog first start: ${answers(count('notReceived', f.notReceived))} not received and ${count('overdue', f.overdue)} received, not done over 24 h; their reminders and nudges run from now — purplemux mission receipts --fleet` };
    }
    default:
      return null;
  }
};

const TEMPLATES: { [K in TInboxKind]: TRenderer<K> } = {
  note: (f) => {
    const { id, from } = noteHead(f);
    const event = f.event ?? 'delivered';
    if (!NOTE_EVENTS.includes(event)) throw new InboxFieldError('inbox field event is not a note event');
    const at = time('sentAt', f.sentAt);
    const read = `purplemux note show ${id}`;
    const bounced = () => {
      if (!isNoteBounceReason(f.reason)) throw new InboxFieldError('inbox field reason is not a bounce reason');
      return `[purplemux note ${id}] you sent it at ${at}; it bounced (${f.reason}): ${NOTE_BOUNCE_REASONS[f.reason]}`
        + ` — it waits for a recipient until it expires; ${read}`;
    };
    if (f.listHint !== undefined && typeof f.listHint !== 'boolean') throw new InboxFieldError('inbox field listHint must be boolean');
    if (event === 'bounced') return { recordId: id, line: bounced() };
    // NR-2': one wake reads every waiting note, which is how a coordinator clears a burst the window spreads out.
    const recipientTail = f.listHint ? LIST_HINT_TAIL : `${read}, then purplemux note ack ${id}`;
    const line = {
      delivered: `[purplemux note ${id}] from ${from} at ${at} — ${recipientTail}`,
      reminder: `[purplemux note ${id}] from ${from} at ${at} is still unacked — ${recipientTail}`,
      unacked: `[purplemux note ${id}] you sent it at ${at}; it is still unacked after 60 min — ${read}`,
      undelivered: `[purplemux note ${id}] you sent it at ${at}; it has not reached its recipient's composer after`
        + ` ${f.afterMinutes === undefined ? 15 : count('afterMinutes', f.afterMinutes)} min — ${read}`,
      expired: `[purplemux note ${id}] you sent it at ${at}; it expired unacked — ${read}`,
    }[event];
    return { recordId: id, line };
  },
  watch: (f) => {
    const id = field('watchId', f.watchId, 'watchId');
    const target = field('target', f.target, 'watchTarget');
    if (!WATCH_NOTICES.includes(f.notice)) throw new InboxFieldError('inbox field notice is not a watch notice');
    const sha = (name: 'sha' | 'fromSha') => field(name, f[name], 'sha').slice(0, 8);
    const oneOf = <T extends string>(name: string, value: unknown, allowed: readonly T[]): T => {
      if (!allowed.includes(value as T)) throw new InboxFieldError(`inbox field ${name} is not one of its values`);
      return value as T;
    };
    const cleared = ' — watch cleared';
    const text = {
      merged: () => `${target} is MERGED (${sha('sha')})${cleared}`,
      closed: () => `${target} is CLOSED without a merge${f.closer === undefined ? '' : ` by ${field('closer', f.closer, 'login')}`} (${sha('sha')})${cleared}`,
      'head-moved': () => `${target} head moved ${sha('fromSha')} -> ${sha('sha')}${cleared}`,
      'checks-settled': () => `${target} checks settled at ${sha('sha')}: ${count('green', f.green)} green, ${count('red', f.red)} red${cleared}`,
      moved: () => `${target} moved ${sha('fromSha')} -> ${sha('sha')}${cleared}`,
      free: () => `${target} is free${cleared}`,
      'signed-in': () => `${target} is signed in: its SSO token is valid until ${time('expiresAt', f.expiresAt)}; retry the step that needed it${cleared}`,
      failing: () => `${target} is failing: ${oneOf('code', f.code, WATCH_FAILURES)} — purplemux watch list shows the error; still trying until it expires`,
      expired: () => `${target} expired without ${oneOf('until', f.until, WATCH_UNTILS)}${cleared}`,
    }[f.notice]();
    return { recordId: id, line: `[purplemux watch ${id}] ${text}` };
  },
  deploy: (f) => {
    const id = field('deployId', f.deployId, 'deployId');
    const at = time('restartAt', f.restartAt);
    if (f.event === 'withdrawn') {
      if (!(DEPLOY_NO_RESTART_VERDICTS as readonly unknown[]).includes(f.verdict)) {
        throw new InboxFieldError('inbox field verdict is not a deploy verdict');
      }
      return { recordId: id, line: `[purplemux deploy ${id}] deploy withdrawn, no restart (verdict: ${f.verdict}) — the restart announced for ~${at} will not happen; purplemux keeps running; details: purplemux deploy status ${id}` };
    }
    if (f.event !== undefined && f.event !== 'restart') throw new InboxFieldError('inbox field event is not a deploy event');
    // Story 13: when, how soon, and what to do. The reason is pulled with `deploy status`.
    const minutes = count('inMinutes', f.inMinutes);
    return { recordId: id, line: `[purplemux deploy ${id}] purplemux restarts at ~${at} (in ${minutes} min) — details: purplemux deploy status ${id}; reach a checkpoint; tabs survive, in-flight hook events do not` };
  },
  mission: (f) => {
    if (f.event === 'bootstrap') {
      const key = field('bootstrapKey', f.bootstrapKey, 'missionId');
      return { recordId: key, line: `[purplemux mission ${key}] Mission Control asks this orchestrator to reconcile — read: purplemux mission bootstrap -w ${field('workspaceId', f.workspaceId, 'workspaceId')}` };
    }
    if (f.event === 'comment') {
      const commentId = field('commentId', f.commentId, 'missionId');
      const ws = field('workspaceId', f.workspaceId, 'workspaceId');
      return { recordId: commentId, line: `[purplemux mission ${commentId}] the owner replied on a Mission Control item at ${time('repliedAt', f.repliedAt)} — read the item and its whole thread: purplemux mission thread ${commentId} -w ${ws}` };
    }
    const receipts = missionReceiptLine(f);
    if (receipts) return receipts;
    if (f.event !== undefined && f.event !== 'answer') throw new InboxFieldError('inbox field event is not a mission event');
    const id = field('answerId', f.answerId, 'missionId');
    return { recordId: id, line: `[purplemux mission ${id}] an answer is ready at ${time('readyAt', f.readyAt)} — purplemux mission answers -w ${field('workspaceId', f.workspaceId, 'workspaceId')}; ack it now with --receipt "<what you will do>", then act; resolve it when done` };
  },
  // ADR-0018 amendment (story 26): the text is fixed; only the id varies.
  resume: (f) => {
    const id = field('resumeId', f.resumeId, 'resumeId');
    return { recordId: id, line: `[purplemux resume ${id}] the last turn ended on an API error — continue from where it was cut off` };
  },
  message: (f) => {
    const id = field('messageId', f.messageId, 'messageId');
    const ws = field('fromWorkspaceId', f.fromWorkspaceId, 'workspaceId');
    const tab = f.fromTabId === null ? 'workspace' : field('fromTabId', f.fromTabId, 'tabId');
    return { recordId: id, line: `[purplemux message ${id} from ${ws}/${tab}, queued ${time('queuedAt', f.queuedAt)}]` };
  },
};

export const renderInboxLine = <K extends TInboxKind>(kind: K, fields: IInboxFields[K]): { recordId: string; line: string } => {
  const render = TEMPLATES[kind] as TRenderer<K> | undefined;
  if (!render || !Object.hasOwn(TEMPLATES, kind)) throw new InboxFieldError(`unknown inbox kind ${String(kind)}`);
  if (typeof fields !== 'object' || fields === null) throw new InboxFieldError('inbox fields must be an object');
  return render(fields);
};

/**
 * The one line a pointer types (G7): the note grammar, server fields only, and "owner decision" only for a note
 * sent under an owner grant, since a coordinator's admission says nothing about who decided. An owner item says that
 * its sender flagged it (PMUX-NOTE-DELIVERY): the server verified the sender, not who decided.
 */
export const renderNotePointerLine = (f: INoteFields): string => {
  const { id, from, owner } = noteHead(f);
  if (f.ownerItem !== undefined && typeof f.ownerItem !== 'boolean') throw new InboxFieldError('inbox field ownerItem must be boolean');
  const at = time('sentAt', f.sentAt);
  const what = owner ? ' carries an owner decision' : f.ownerItem ? ', flagged owner item, needs action now' : ' needs action now';
  return `[purplemux note ${id}] from ${from} at ${at}${what}: run purplemux note show ${id} now, then purplemux note ack ${id}`;
};

/**
 * G2 fault b: the one line a coordinator's window types for notes that queued behind it, in place of one note per
 * window. A count and the pull command only: the notes' own fields stay behind `note show`.
 */
export const renderNoteBacklogLine = (count: number): string => {
  if (!Number.isSafeInteger(count) || count < 1) throw new InboxFieldError('a note backlog counts at least one note');
  return `[purplemux notes] ${count} note${count === 1 ? '' : 's'} wait${count === 1 ? 's' : ''} for you behind the coordinator window: run purplemux note list --open --to-me, then note show ID and note ack ID for each`;
};

/**
 * G2 (review r2, item 1): the one line a sender gets when the allow-list refuses its queued message at the paste. The
 * sender last read `queued`; the line names the message, the target and the refusal (what was measured, what is
 * allowed). The refusal text is the server's own, never the message body.
 */
export const renderMessageRefusedLine = (input: { messageId: string; targetWorkspaceId: string; targetTabId: string; refusal: string }): string =>
  `[purplemux message ${input.messageId} refused] your queued tab send to ${input.targetWorkspaceId}/${input.targetTabId} was not typed: `
  + `${input.refusal}. Do not resend it unchanged: send a listed line, or raise it with the tab's owner (inbox show ${input.messageId})`;

export const INBOX_KINDS = Object.keys(TEMPLATES) as TInboxKind[];
