import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { AGENT_TAIL_MAX_BYTES, type IAgentFiles } from '@/lib/agent-side/types';
import { isPathConfinementError } from '@/lib/confine';
import { agentTreeReadRuleFor } from '@/lib/path-validation';
import { readFleetConfig, valueOf } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';

// Mission Control's owner gate (changeover plan of 3 Dec, rule 5). An item for the owner is accepted only from the
// owner's chat, and it is one of two kinds: an act the owner must do (its kind of act and its proof), or a question
// that carries the id of a party record, under the records root, whose last line is the marker "Status: needs the
// owner". One open item per outside party. Every rule is bedded in at `warn` (the refusal is logged and returned, the
// item opens) before one value turns it to `block`. The gate reads its values from the fleet config at call time;
// `mission.` keys are admin-only.

export const OWNER_GATE_MODE_KEY = 'mission.opener.mode';
export const OWNER_CHAT_KEY = 'mission.opener.owner-chat';
export const RECORDS_ROOT_KEY = 'mission.opener.records-root';
export const ADVISOR_ROLE_KEY = 'mission.role.advisor';

/** The identity of a sender the gate accepts as the owner's chat: only a `launch` credential proves the tab (ADR-0010). */
export const OWNER_CHAT_IDENTITY = 'launch';
/** The end-line route's sender: the server read the stop from that tab's own transcript; no request names it. */
export const TRANSCRIPT_IDENTITY = 'transcript';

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
  /** The one directory party records live under (`mission.opener.records-root`); null when unset. */
  recordsRoot: string | null;
  /** Why a value was not used as set (invalid or unreadable); each is logged once. */
  problems: string[];
  /**
   * Set when the fleet config could not be read: the values are the last ones read, or the defaults when none was.
   * Every finding made under it says so.
   */
  fallback: string | null;
}

/** The `ownerItem` field of an item for the owner, beside the question, as `humanReview` is. */
export type TOwnerItemInput =
  | { kind: 'act'; act: TOwnerActKind; proof: string; party?: string }
  | { kind: 'question'; record: string; party?: string };

export type TOwnerGateRule = 'sender' | 'identity' | 'kind' | 'act' | 'proof' | 'record' | 'party';

/** One rule the item broke: what the gate measured beside what it expected. */
export interface IOwnerGateFinding {
  rule: TOwnerGateRule;
  itemId: string;
  eventId?: string;
  measured: string;
  expected: string;
  /** The open item of the same outside party (rule `party`), and its workspace. */
  openItemId?: string;
  openWorkspaceId?: string;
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

export const parseRecordsRoot = (raw: string | null): { recordsRoot: string | null; problem: string | null } => {
  if (raw === null) return { recordsRoot: null, problem: null };
  const text = raw.trim();
  if (isRootPath(text)) return { recordsRoot: text, problem: null };
  return { recordsRoot: null, problem: `${RECORDS_ROOT_KEY} is ${JSON.stringify(raw)}, not an absolute, normalized directory; no party record is accepted` };
};

const isRootPath = (text: string): boolean => path.isAbsolute(text) && path.normalize(text) === text && text !== path.sep && !text.endsWith(path.sep);

/** The fleet config write check of the gate's keys: the same parse, so a stored value always reads back as set. */
export const ownerGateValueRefusal = (key: string, value: string): string | null => {
  if (key === RECORDS_ROOT_KEY) {
    return isRootPath(value.trim()) ? null : `${key} must be an absolute, normalized directory other than /, got ${JSON.stringify(value)}`;
  }
  if (key === OWNER_GATE_MODE_KEY) {
    return (OWNER_GATE_MODES as readonly string[]).includes(value.trim())
      ? null
      : `${key} must be ${OWNER_GATE_MODES.join(', ')}, got ${JSON.stringify(value)}`;
  }
  if (key === OWNER_CHAT_KEY || key === ADVISOR_ROLE_KEY) {
    return BINDING_RE.test(value.trim()) ? null : `${key} must be <workspaceId>/<tabId> (ws-.../tab-...), got ${JSON.stringify(value)}`;
  }
  return null;
};

const g = globalThis as unknown as {
  __ptOwnerGateLogged?: Set<string>;
  __ptOwnerGateFallbackLogged?: string;
  __ptOwnerGateLastRead?: Pick<IOwnerGateConfig, 'mode' | 'ownerChat' | 'recordsRoot'>;
};
const logOnce = (line: string): void => {
  if (!g.__ptOwnerGateLogged) g.__ptOwnerGateLogged = new Set();
  if (g.__ptOwnerGateLogged.has(line)) return;
  g.__ptOwnerGateLogged.add(line);
  log.warn(line);
};

/**
 * Never throws. An unreadable fleet config keeps the values of the last successful read (so a `block` stays `block`);
 * with no earlier read, the gate runs at warn with no owner chat and no records root. Either way `fallback` says so,
 * in the log and in every finding.
 */
export const readOwnerGateConfig = async (): Promise<IOwnerGateConfig> => {
  try {
    const state = await readFleetConfig();
    const mode = parseOwnerGateMode(valueOf(state, OWNER_GATE_MODE_KEY)?.value ?? null);
    const chat = parseOwnerChat(valueOf(state, OWNER_CHAT_KEY)?.value ?? null);
    const root = parseRecordsRoot(valueOf(state, RECORDS_ROOT_KEY)?.value ?? null);
    const problems = [mode.problem, chat.problem, root.problem].filter((p): p is string => p !== null);
    problems.forEach(logOnce);
    g.__ptOwnerGateLastRead = { mode: mode.mode, ownerChat: chat.ownerChat, recordsRoot: root.recordsRoot };
    delete g.__ptOwnerGateFallbackLogged;
    return { ...g.__ptOwnerGateLastRead, problems, fallback: null };
  } catch (err) {
    const why = `the fleet config could not be read (${err instanceof Error ? err.message : String(err)})`;
    const last = g.__ptOwnerGateLastRead;
    const fallback = last
      ? `${why}; the owner gate keeps its last read values: mode ${last.mode}`
      : `${why} and was never read since the server started; the owner gate runs at ${DEFAULT_OWNER_GATE_MODE} with no owner chat bound`;
    // Once per fallback episode (until a read succeeds) and per distinct line, so a config that stays unreadable does
    // not flood the log (review r2, 3); every finding still carries the fallback text.
    if (g.__ptOwnerGateFallbackLogged !== fallback) {
      g.__ptOwnerGateFallbackLogged = fallback;
      log.warn(fallback);
    }
    return { ...(last ?? { mode: DEFAULT_OWNER_GATE_MODE, ownerChat: null, recordsRoot: null }), problems: [fallback], fallback };
  }
};

/** Each finding made under a fallback config says so in its message. */
export const withFallback = (findings: IOwnerGateFinding[], fallback: string | null | undefined): IOwnerGateFinding[] =>
  (fallback ? findings.map((f) => ({ ...f, message: `${f.message} [${fallback}]` })) : findings);

// ─── the rules ──────────────────────────────────────────────────────────

const describeSender = (sender: IOwnerGateSender | null): string => {
  if (!sender || !sender.tabId) return `no tab (the request carried no tab credential) in ${sender?.workspaceId ?? 'an unknown workspace'}`;
  return `${sender.tabId} in ${sender.workspaceId}${sender.identity ? ` (${sender.identity} identity)` : ''}`;
};

/**
 * The owner's chat, proved: the right tab in the right workspace, named by an identity the route accepts. The events
 * route accepts `launch` only (a `hook` or `session` identity is the caller's word, and a workspace token can name any
 * session in `X-Pmux-Session`); the end-line route passes `transcript`, the stop the server read itself.
 */
export const senderFinding = (
  config: Pick<IOwnerGateConfig, 'ownerChat'>, sender: IOwnerGateSender | null, itemId: string,
  accepted: string = OWNER_CHAT_IDENTITY,
): IOwnerGateFinding | null => {
  const chat = config.ownerChat;
  if (chat && sender?.tabId === chat.tabId && sender.workspaceId === chat.workspaceId) {
    if (sender.identity === accepted) return null;
    const measured = `sender ${chat.tabId} in ${chat.workspaceId} with a ${sender.identity ?? 'missing'} identity`;
    const expected = `a ${accepted} identity (only a ${accepted} credential proves the owner's chat)`;
    return { rule: 'identity', itemId, measured, expected, message: `REFUSED item ${itemId}: the owner's chat is not proved (${measured}; expected ${expected})` };
  }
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
        `record: the id (absolute .md path under ${RECORDS_ROOT_KEY}) of a party record whose last line is ${RECORD_MARKER_TEXT}`, 'the question has no party record'));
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
    `a party record under ${RECORDS_ROOT_KEY} whose last non-empty line is ${RECORD_MARKER_TEXT}`, 'the party record does not end with the marker');
};

/** One open item per outside party, fleet-wide: the finding names the open item and its workspace. */
export const partyFinding = (
  itemId: string, party: string, open: { itemId: string; state: string; workspaceId: string } | null,
): IOwnerGateFinding | null => {
  if (!open) return null;
  return {
    ...finding('party', itemId, `item ${open.itemId} in ${open.workspaceId} (${open.state}) is open for party ${party}`,
      `no other open item for party ${party}`, `an item for this outside party is already open: ${open.itemId} in ${open.workspaceId}`),
    openItemId: open.itemId,
    openWorkspaceId: open.workspaceId,
  };
};

/** The key one outside party is counted under: case folded, inner space collapsed. */
export const partyKey = (party: string): string => party.trim().replace(/\s+/g, ' ').toLowerCase();

/** The finding list as one refusal sentence. */
export const ownerGateMessage = (findings: readonly IOwnerGateFinding[]): string => findings.map((f) => f.message).join('; ');

// ─── the party record ───────────────────────────────────────────────────

/** The fixed marker a party record ends on: its last non-empty line, whole, case ignored (review r1, finding 3). */
export const RECORD_MARKER = /^(status|outcome):\s*needs the owner\.?$/i;
export const RECORD_MARKER_TEXT = '"Status: needs the owner" (or "Outcome: needs the owner")';

/** The last non-empty line of the text is the marker. A sentence that merely contains the words never is. */
export const recordEndsNeedsOwner = (text: string): { ok: boolean; lastLine: string } => {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lastLine = lines.at(-1) ?? '';
  return { ok: RECORD_MARKER.test(lastLine), lastLine };
};

const shown = (line: string): string => (line.length > RECORD_LINE_SHOWN ? `${line.slice(0, RECORD_LINE_SHOWN - 1)}…` : line);

/**
 * The reads of a party record: an agent writes it (the /party skill), so the agent side reads it (S5b2-2d). `stat` with
 * no follow names a link or a folder; each `tail` opens without following a link in the last part, judges the OPENED
 * file's real path against the records root's, and reads only the file it pinned.
 */
export type IPartyRecordIo = Pick<IAgentFiles, 'stat' | 'tail'>;

const inside = (root: string, file: string): boolean => file.startsWith(`${root}${path.sep}`);

/** The record's bytes, at most PARTY_RECORD_MAX_BYTES, all from the one file the first tail pinned; null past the bound. */
/** The record changed between two of its tails: the parts are not one version of the file (#185 r1 (1)). */
class RecordChangedError extends Error {}

const readRecordBytes = async (record: string, recordsRoot: string, io: IPartyRecordIo): Promise<Buffer | null> => {
  const rule = await agentTreeReadRuleFor(recordsRoot, io);
  const first = await io.tail(record, { offset: 0, maxBytes: AGENT_TAIL_MAX_BYTES, rule });
  if (first.size > PARTY_RECORD_MAX_BYTES) return null;
  const parts = [first.data];
  let { end } = first;
  while (end < first.size) {
    const next = await io.tail(record, { offset: end, maxBytes: AGENT_TAIL_MAX_BYTES, rule, expect: first.pin });
    // The same file (the pin) can still be truncated or written in place between tails: then its size or its mtime
    // moves, or a tail before the first size reads nothing. The record is judged on one version or not at all.
    if (next.size !== first.size || next.mtimeMs !== first.mtimeMs || next.data.length === 0) throw new RecordChangedError();
    parts.push(next.data);
    end = next.end;
  }
  return Buffer.concat(parts);
};

/**
 * Read a party record (review r1, finding 3): an absolute `.md` path under the records root, not a symbolic link,
 * whose real path stays under the root's real path, at most 1 MiB. A path outside the root is refused before any read,
 * and its refusal shows no file content. Never throws: a refused or failed read is a verdict that says why. The agent
 * side reads it (S5b2-2d); a read it refuses or cannot make is never taken for a record.
 */
export const readPartyRecord = async (record: string, recordsRoot: string | null, io: IPartyRecordIo = agentSide().files): Promise<IPartyRecordVerdict> => {
  if (!recordsRoot) return { ok: false, measured: `no records root is set (${RECORDS_ROOT_KEY})` };
  if (!path.isAbsolute(record) || path.normalize(record) !== record) return { ok: false, measured: 'not an absolute, normalized path' };
  if (!inside(recordsRoot, record)) return { ok: false, measured: `outside the records root ${recordsRoot}` };
  if (path.extname(record).toLowerCase() !== '.md') return { ok: false, measured: 'not a .md file' };
  try {
    const stat = await io.stat(record, { follow: false });
    if (stat.kind === 'symlink') return { ok: false, measured: 'a symbolic link, not a record' };
    if (stat.kind !== 'file') return { ok: false, measured: 'not a regular file' };
    if (stat.size > PARTY_RECORD_MAX_BYTES) return { ok: false, measured: `${stat.size} bytes, over ${PARTY_RECORD_MAX_BYTES}` };
    let bytes: Buffer | null;
    try {
      bytes = await readRecordBytes(record, recordsRoot, io);
    } catch (err) {
      // The tail's rule refused the opened file: a linked folder that leads out of the root, or a record swapped for a
      // link after the stat.
      if (isPathConfinementError(err)) return { ok: false, measured: `outside the records root ${recordsRoot} once its links are resolved` };
      if (err instanceof RecordChangedError) return { ok: false, measured: 'changed while read' };
      throw err;
    }
    if (bytes === null) return { ok: false, measured: `over ${PARTY_RECORD_MAX_BYTES} bytes once read` };
    const { ok, lastLine } = recordEndsNeedsOwner(bytes.toString('utf8'));
    if (!lastLine) return { ok: false, measured: 'the record is empty' };
    return { ok, measured: ok ? `last line "${shown(lastLine)}"` : `last line "${shown(lastLine)}" is not the marker` };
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
