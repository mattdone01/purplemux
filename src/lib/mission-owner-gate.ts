import fsp from 'fs/promises';
import path from 'path';
import { readFleetConfig, valueOf } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';

// Mission Control's owner gate (changeover plan of 3 Dec, rule 5). An item for the owner is accepted only from the
// owner's chat, and it is one of two kinds: an act the owner must do (its kind of act and its proof), or a question
// that carries the id of a party record whose last line ends "needs the owner". One open item per outside party.
// Every rule is bedded in at `warn` (the refusal is logged and returned, the item opens) before one value turns it to
// `block`. The gate reads its two values from the fleet config at call time; `mission.` keys are admin-only.

export const OWNER_GATE_MODE_KEY = 'mission.opener.mode';
export const OWNER_CHAT_KEY = 'mission.opener.owner-chat';

export const OWNER_GATE_MODES = ['off', 'warn', 'block'] as const;
export type TOwnerGateMode = (typeof OWNER_GATE_MODES)[number];
export const DEFAULT_OWNER_GATE_MODE: TOwnerGateMode = 'warn';

/** What an act item asks the owner to do. A step on Dev or QA is not here: SO-8 gives it to the seats. */
export const OWNER_ACT_KINDS = ['sign-in', 'credential', 'press', 'send-to-party', 'money-release', 'irreversible'] as const;
export type TOwnerActKind = (typeof OWNER_ACT_KINDS)[number];

export const OWNER_ITEM_KINDS = ['act', 'question'] as const;

export const OWNER_PROOF_MAX = 500;
export const OWNER_PARTY_MAX = 120;
export const OWNER_RECORD_MAX = 1024;
/** A party record the server reads is at most this large; a larger file is refused unread. */
export const PARTY_RECORD_MAX_BYTES = 1024 * 1024;
const RECORD_LINE_SHOWN = 160;

const log = createLogger('mission-owner-gate');

export interface IOwnerChatBinding {
  workspaceId: string;
  tabId: string;
}

export interface IOwnerGateConfig {
  mode: TOwnerGateMode;
  ownerChat: IOwnerChatBinding | null;
  /** Why a value was not used as set (invalid or unreadable); each is logged once. */
  problems: string[];
}

/** The `ownerItem` field of an item for the owner, beside the question, as `humanReview` is. */
export type TOwnerItemInput =
  | { kind: 'act'; act: TOwnerActKind; proof: string; party?: string }
  | { kind: 'question'; record: string; party?: string };

export type TOwnerGateRule = 'sender' | 'kind' | 'act' | 'proof' | 'record' | 'party';

/** One rule the item broke: what the gate measured beside what it expected. */
export interface IOwnerGateFinding {
  rule: TOwnerGateRule;
  itemId: string;
  eventId?: string;
  measured: string;
  expected: string;
  /** The open item of the same outside party (rule `party`). */
  openItemId?: string;
  message: string;
}

/** The sender of an item: the tab the request credential (or the hook) names; null when no tab is known. */
export interface IOwnerGateSender {
  workspaceId: string;
  tabId: string | null;
  identity?: string | null;
}

/** A party record's verdict, read before the store's transaction (a file read is async). */
export interface IPartyRecordVerdict {
  ok: boolean;
  /** What was read: the last line, clipped, or why nothing could be read. */
  measured: string;
}

// ─── the two config values ──────────────────────────────────────────────

export const parseOwnerGateMode = (raw: string | null): { mode: TOwnerGateMode; problem: string | null } => {
  if (raw === null) return { mode: DEFAULT_OWNER_GATE_MODE, problem: null };
  const text = raw.trim();
  if ((OWNER_GATE_MODES as readonly string[]).includes(text)) return { mode: text as TOwnerGateMode, problem: null };
  return {
    mode: DEFAULT_OWNER_GATE_MODE,
    problem: `${OWNER_GATE_MODE_KEY} is ${JSON.stringify(raw)}, not ${OWNER_GATE_MODES.join(', ')}; the gate runs at ${DEFAULT_OWNER_GATE_MODE}`,
  };
};

const BINDING_RE = /^(ws-[A-Za-z0-9_-]{1,64})\/(tab-[A-Za-z0-9_-]{1,64})$/;

export const parseOwnerChat = (raw: string | null): { ownerChat: IOwnerChatBinding | null; problem: string | null } => {
  if (raw === null) return { ownerChat: null, problem: null };
  const m = BINDING_RE.exec(raw.trim());
  if (m) return { ownerChat: { workspaceId: m[1], tabId: m[2] }, problem: null };
  return { ownerChat: null, problem: `${OWNER_CHAT_KEY} is ${JSON.stringify(raw)}, not <workspaceId>/<tabId>; no owner chat is bound` };
};

/** The fleet config write check of the two keys: the same parse, so a stored value always reads back as set. */
export const ownerGateValueRefusal = (key: string, value: string): string | null => {
  if (key === OWNER_GATE_MODE_KEY) {
    return (OWNER_GATE_MODES as readonly string[]).includes(value.trim())
      ? null
      : `${key} must be ${OWNER_GATE_MODES.join(', ')}, got ${JSON.stringify(value)}`;
  }
  if (key === OWNER_CHAT_KEY) {
    return BINDING_RE.test(value.trim()) ? null : `${key} must be <workspaceId>/<tabId> (ws-.../tab-...), got ${JSON.stringify(value)}`;
  }
  return null;
};

const g = globalThis as unknown as { __ptOwnerGateLogged?: Set<string> };
const logOnce = (line: string): void => {
  if (!g.__ptOwnerGateLogged) g.__ptOwnerGateLogged = new Set();
  if (g.__ptOwnerGateLogged.has(line)) return;
  g.__ptOwnerGateLogged.add(line);
  log.warn(line);
};

/** Never throws: an unreadable fleet config runs the gate at the default mode with no owner chat bound. */
export const readOwnerGateConfig = async (): Promise<IOwnerGateConfig> => {
  try {
    const state = await readFleetConfig();
    const mode = parseOwnerGateMode(valueOf(state, OWNER_GATE_MODE_KEY)?.value ?? null);
    const chat = parseOwnerChat(valueOf(state, OWNER_CHAT_KEY)?.value ?? null);
    const problems = [mode.problem, chat.problem].filter((p): p is string => p !== null);
    problems.forEach(logOnce);
    return { mode: mode.mode, ownerChat: chat.ownerChat, problems };
  } catch (err) {
    const problem = `the fleet config could not be read (${err instanceof Error ? err.message : String(err)}); the owner gate runs at ${DEFAULT_OWNER_GATE_MODE} with no owner chat bound`;
    logOnce(problem);
    return { mode: DEFAULT_OWNER_GATE_MODE, ownerChat: null, problems: [problem] };
  }
};

// ─── the rules ──────────────────────────────────────────────────────────

const describeSender = (sender: IOwnerGateSender | null): string => {
  if (!sender || !sender.tabId) return `no tab (the request carried no tab credential) in ${sender?.workspaceId ?? 'an unknown workspace'}`;
  return `${sender.tabId} in ${sender.workspaceId}${sender.identity ? ` (${sender.identity} identity)` : ''}`;
};

export const senderFinding = (
  config: Pick<IOwnerGateConfig, 'ownerChat'>, sender: IOwnerGateSender | null, itemId: string,
): IOwnerGateFinding | null => {
  const chat = config.ownerChat;
  if (chat && sender?.tabId === chat.tabId && sender.workspaceId === chat.workspaceId) return null;
  const measured = `sender ${describeSender(sender)}`;
  const expected = chat
    ? `the owner's chat ${chat.tabId} in ${chat.workspaceId} (${OWNER_CHAT_KEY})`
    : `the owner's chat, and none is bound: set ${OWNER_CHAT_KEY} to <workspaceId>/<tabId>`;
  return { rule: 'sender', itemId, measured, expected, message: `REFUSED item ${itemId}: sender is not the owner's chat (${measured}; expected ${expected})` };
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);
const trimmed = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

const finding = (rule: TOwnerGateRule, itemId: string, measured: string, expected: string, what: string): IOwnerGateFinding => ({
  rule, itemId, measured, expected, message: `REFUSED item ${itemId}: ${what} (${measured}; expected ${expected})`,
});

/**
 * The item's kind, act, proof and record, as the payload states them. Returns the parsed owner item when every field
 * holds, and one finding per field that does not. A missing `ownerItem` is the "not classed" item of the plan.
 */
export const ownerItemFindings = (raw: unknown, itemId: string): { ownerItem: TOwnerItemInput | null; findings: IOwnerGateFinding[] } => {
  const kinds = OWNER_ITEM_KINDS.join(' or ');
  if (raw === undefined || raw === null) {
    return { ownerItem: null, findings: [finding('kind', itemId, 'no ownerItem', `ownerItem.kind ${kinds}`, 'the item is not classed')] };
  }
  if (!isRecord(raw)) {
    return { ownerItem: null, findings: [finding('kind', itemId, `ownerItem ${typeof raw}`, `an object with kind ${kinds}`, 'the item is not classed')] };
  }
  const kind = own(raw, 'kind');
  const partyRaw = own(raw, 'party');
  const party = partyRaw === undefined ? null : trimmed(partyRaw);
  const findings: IOwnerGateFinding[] = [];
  if (partyRaw !== undefined && (party === null || party.length > OWNER_PARTY_MAX)) {
    findings.push(finding('party', itemId, `party ${JSON.stringify(partyRaw)}`, `a name of 1..${OWNER_PARTY_MAX} characters`, 'the outside party is not named'));
  }
  const partyField = party ? { party } : {};
  if (kind === 'act') {
    const act = own(raw, 'act');
    const proof = trimmed(own(raw, 'proof'));
    if (typeof act !== 'string' || !(OWNER_ACT_KINDS as readonly string[]).includes(act)) {
      findings.push(finding('act', itemId, act === undefined ? 'no act' : `act ${JSON.stringify(act)}`, `act ${OWNER_ACT_KINDS.join(', ')}`, 'the act has no kind'));
    }
    if (!proof || proof.length > OWNER_PROOF_MAX) {
      findings.push(finding('proof', itemId, proof ? `proof of ${proof.length} characters` : 'no proof',
        `proof of 1..${OWNER_PROOF_MAX} characters (a ticket step, a link or a log line that shows the act is done)`, 'the act has no proof'));
    }
    if (act === 'send-to-party' && !party) {
      findings.push(finding('party', itemId, 'no party', 'party: the outside party the send goes to', 'a send to a party names no party'));
    }
    return findings.length ? { ownerItem: null, findings } : { ownerItem: { kind: 'act', act: act as TOwnerActKind, proof: proof!, ...partyField }, findings };
  }
  if (kind === 'question') {
    const record = trimmed(own(raw, 'record'));
    if (!record || record.length > OWNER_RECORD_MAX) {
      findings.push(finding('record', itemId, record ? `record of ${record.length} characters` : 'no record',
        'record: the id (absolute .md path) of a party record whose last line ends "needs the owner"', 'the question has no party record'));
    }
    return findings.length ? { ownerItem: null, findings } : { ownerItem: { kind: 'question', record: record!, ...partyField }, findings };
  }
  return {
    ownerItem: null,
    findings: [finding('kind', itemId, kind === undefined ? 'no kind' : `kind ${JSON.stringify(kind)}`, `kind ${kinds}`, 'the item is not classed')],
  };
};

/** The party record's finding, from its verdict read before the transaction. */
export const recordFinding = (itemId: string, record: string, verdict: IPartyRecordVerdict | undefined): IOwnerGateFinding | null => {
  if (verdict?.ok) return null;
  return finding('record', itemId, `record ${record}: ${verdict?.measured ?? 'not read'}`,
    'a readable party record whose last line ends "needs the owner"', 'the party record does not end "needs the owner"');
};

/** One open item per outside party: `openItemId` is the open item of the same party, when there is one. */
export const partyFinding = (itemId: string, party: string, open: { itemId: string; state: string } | null): IOwnerGateFinding | null => {
  if (!open) return null;
  return {
    ...finding('party', itemId, `item ${open.itemId} (${open.state}) is open for party ${party}`, `no other open item for party ${party}`,
      `an item for this outside party is already open: ${open.itemId}`),
    openItemId: open.itemId,
  };
};

/** The key one outside party is counted under: case folded, inner space collapsed. */
export const partyKey = (party: string): string => party.trim().replace(/\s+/g, ' ').toLowerCase();

/** The finding list as one refusal sentence. */
export const ownerGateMessage = (findings: readonly IOwnerGateFinding[]): string => findings.map((f) => f.message).join('; ');

// ─── the party record ───────────────────────────────────────────────────

const NEEDS_THE_OWNER = /\bneeds the owner(?:\s*[:.]\s*.*)?$/i;

/** The last non-empty line of the text ends "needs the owner", or "needs the owner: <the yes or no question>". */
export const recordEndsNeedsOwner = (text: string): { ok: boolean; lastLine: string } => {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lastLine = lines.at(-1) ?? '';
  return { ok: NEEDS_THE_OWNER.test(lastLine.replace(/[*_`]+/g, '').trim()), lastLine };
};

const shown = (line: string): string => (line.length > RECORD_LINE_SHOWN ? `${line.slice(0, RECORD_LINE_SHOWN - 1)}…` : line);

/**
 * Read a party record: an absolute path to a `.md` file on this host, at most 1 MiB. Never throws: a refused or failed
 * read is a verdict that says why.
 */
export const readPartyRecord = async (
  record: string,
  io: { stat: (p: string) => Promise<{ isFile: () => boolean; size: number }>; readFile: (p: string) => Promise<string> } = {
    stat: (p) => fsp.stat(p),
    readFile: (p) => fsp.readFile(p, 'utf8'),
  },
): Promise<IPartyRecordVerdict> => {
  if (!path.isAbsolute(record) || path.normalize(record) !== record) return { ok: false, measured: 'not an absolute, normalized path' };
  if (path.extname(record).toLowerCase() !== '.md') return { ok: false, measured: 'not a .md file' };
  try {
    const stat = await io.stat(record);
    if (!stat.isFile()) return { ok: false, measured: 'not a regular file' };
    if (stat.size > PARTY_RECORD_MAX_BYTES) return { ok: false, measured: `${stat.size} bytes, over ${PARTY_RECORD_MAX_BYTES}` };
    const { ok, lastLine } = recordEndsNeedsOwner(await io.readFile(record));
    return { ok, measured: lastLine ? `last line "${shown(lastLine)}"` : 'the record is empty' };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return { ok: false, measured: `cannot be read (${typeof code === 'string' ? code : err instanceof Error ? err.message : String(err)})` };
  }
};

/** The outside party an `ownerItem` names, when it names a usable one; counted even when another field is refused. */
export const ownerItemParty = (raw: unknown): string | null => {
  if (!isRecord(raw)) return null;
  const party = trimmed(own(raw, 'party'));
  return party && party.length <= OWNER_PARTY_MAX ? party : null;
};

/** The record of an `ownerItem` payload, when it names one; the parse leaves the full check to `ownerItemFindings`. */
export const ownerItemRecord = (raw: unknown): string | null => {
  if (!isRecord(raw) || own(raw, 'kind') !== 'question') return null;
  return trimmed(own(raw, 'record'));
};
