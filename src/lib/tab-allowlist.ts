import type { ICaller } from '@/lib/caller';
import { FleetConfigError } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';

// G2 (the owner's changeover plan of 3 Dec, section 7): an allow-list on a tab. "Your chat is not a relay": a `tab send`
// or a note to a listed tab passes only when its sender and its first line are on the tab's list.
//
// The list and the gate mode are fleet config (ADR-0019), so each change has a version, a history row and an audit line:
//   tab-send.allow.<tabId>   the tab's list (unset: the tab has no list, and nothing is gated)
//   tab-send.allow-mode      off | warn | block (unset: warn)
//
// Classes (decision G2-D1, recorded in the PR):
//   - governed: `tab send` (direct, digest and queued paths) and a note's recipient line. Both carry text a seat chose.
//   - not governed: purplemux's own notices. The owner's Mission Control answers (`mission`), standing orders, a resume
//     after a usage limit, watch and deploy notices, alarms, a note's notices to its own sender, and turn-end lines to
//     the tab's own orchestrator. Their lines come from a fixed template, the owner or the tab's own lifecycle wrote
//     them, and the plan counts 10 of 628 wakes in this class. The owner's own typing (web, phone) is not a send.

const log = createLogger('tab-allowlist');

export const TAB_ALLOW_PREFIX = 'tab-send.allow.';
export const TAB_ALLOW_MODE_KEY = 'tab-send.allow-mode';
export const TAB_ALLOW_MODES = ['off', 'warn', 'block'] as const;
export type TAllowMode = (typeof TAB_ALLOW_MODES)[number];
export const DEFAULT_ALLOW_MODE: TAllowMode = 'warn';

/** The roles the server already knows (the brief: "a role the server already knows"). */
export const ALLOW_ROLES = ['owner', 'admin', 'orchestrator', 'scrum-master'] as const;
export type TAllowRole = (typeof ALLOW_ROLES)[number];

/** The value that sets a list with no entry: every governed send to the tab is refused. */
export const ALLOW_NONE = 'none';

export type TAllowClass = 'tab-send' | 'note';

export type TAllowSenderSpec =
  | { kind: 'tab'; workspaceId: string; tabId: string }
  | { kind: 'workspace'; workspaceId: string }
  | { kind: 'role'; role: TAllowRole };

export interface IAllowEntry {
  sender: TAllowSenderSpec;
  /** A prefix the first line starts with, or `*` for any line. */
  line: string;
}

export interface IAllowSender {
  workspaceId: string | null;
  tabId: string | null;
  roles: readonly TAllowRole[];
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const LINE_MAX = 40;
/** The longest line kind a refusal names. */
const KIND_MAX = 40;

export const tabAllowKey = (tabId: string): string => `${TAB_ALLOW_PREFIX}${tabId}`;

const isRole = (raw: string): raw is TAllowRole => (ALLOW_ROLES as readonly string[]).includes(raw);
const isMode = (raw: string): raw is TAllowMode => (TAB_ALLOW_MODES as readonly string[]).includes(raw);

const parseSender = (raw: string): TAllowSenderSpec | string => {
  if (isRole(raw)) return { kind: 'role', role: raw };
  const slash = raw.indexOf('/');
  if (slash < 0) return `sender ${JSON.stringify(raw)} is not WORKSPACE/TAB, WORKSPACE/* or a role (${ALLOW_ROLES.join(', ')})`;
  const workspaceId = raw.slice(0, slash);
  const tabId = raw.slice(slash + 1);
  if (!ID.test(workspaceId)) return `sender ${JSON.stringify(raw)} names no workspace id`;
  if (tabId === '*') return { kind: 'workspace', workspaceId };
  if (!ID.test(tabId)) return `sender ${JSON.stringify(raw)} names no tab id`;
  return { kind: 'tab', workspaceId, tabId };
};

/**
 * The list grammar: `none`, or `SENDER=LINE` entries split by commas. SENDER is `WORKSPACE/TAB`, `WORKSPACE/*` or a
 * role; LINE is a prefix of the first line (1..40 characters, no comma) or `*`. Example: `ws-a/tab-b=STOP:,owner=*`.
 */
export const parseAllowList = (raw: string): { ok: true; entries: IAllowEntry[] } | { ok: false; reason: string } => {
  const text = raw.trim();
  if (text === ALLOW_NONE) return { ok: true, entries: [] };
  const entries: IAllowEntry[] = [];
  for (const part of text.split(',')) {
    const item = part.trim();
    const eq = item.indexOf('=');
    if (eq < 0) return { ok: false, reason: `entry ${JSON.stringify(item)} is not SENDER=LINE` };
    const sender = parseSender(item.slice(0, eq).trim());
    if (typeof sender === 'string') return { ok: false, reason: sender };
    const line = item.slice(eq + 1).trim();
    if (!line || [...line].length > LINE_MAX) return { ok: false, reason: `entry ${JSON.stringify(item)} needs a LINE of 1..${LINE_MAX} characters, or *` };
    entries.push({ sender, line });
  }
  return { ok: true, entries };
};

/** The fleet-config writer's check (`config set`, `tab allow`): a refusal names the key and what was wrong. */
export const checkAllowConfigValue = (key: string, value: string): void => {
  if (key === TAB_ALLOW_MODE_KEY) {
    if (!isMode(value.trim())) throw new FleetConfigError('config-invalid', `${key} must be ${TAB_ALLOW_MODES.join(', ')}, got ${JSON.stringify(value)}`);
    return;
  }
  if (!ID.test(key.slice(TAB_ALLOW_PREFIX.length))) throw new FleetConfigError('config-invalid', `${key} names no tab: ${TAB_ALLOW_PREFIX}<tabId>`);
  const parsed = parseAllowList(value);
  if (!parsed.ok) throw new FleetConfigError('config-invalid', `${key}: ${parsed.reason}`);
};

/** A key this module owns: the mode, or one tab's list. */
export const isAllowConfigKey = (key: string): boolean => key === TAB_ALLOW_MODE_KEY || key.startsWith(TAB_ALLOW_PREFIX);

/** The list key of one tab, else null. */
export const allowKeyTabId = (key: string): string | null => {
  if (!key.startsWith(TAB_ALLOW_PREFIX)) return null;
  const tabId = key.slice(TAB_ALLOW_PREFIX.length);
  return ID.test(tabId) ? tabId : null;
};

/** The first word of the first line that is not blank: `STOP: pause` reads `STOP:`. Empty text reads `(empty)`. */
export const firstLineKind = (text: string): string => {
  const line = text.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
  const word = line.split(/\s+/)[0] ?? '';
  if (!word) return '(empty)';
  const chars = [...word];
  return chars.length > KIND_MAX ? `${chars.slice(0, KIND_MAX).join('')}…` : word;
};

const firstLine = (text: string): string => text.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';

const senderMatches = (spec: TAllowSenderSpec, sender: IAllowSender): boolean => {
  if (spec.kind === 'role') return sender.roles.includes(spec.role);
  if (spec.kind === 'workspace') return sender.workspaceId === spec.workspaceId;
  return sender.workspaceId === spec.workspaceId && sender.tabId === spec.tabId;
};

const lineMatches = (line: string, text: string): boolean => line === '*' || firstLine(text).startsWith(line);

/** The sender as a refusal names it: `WORKSPACE/TAB`, the roles it holds, or `unknown`. */
export const senderLabel = (sender: IAllowSender): string => {
  const place = sender.workspaceId ? `${sender.workspaceId}/${sender.tabId ?? '(no tab)'}` : null;
  const roles = sender.roles.length ? sender.roles.join('+') : null;
  if (place && roles) return `${place} (${roles})`;
  return place ?? roles ?? 'unknown';
};

export interface IAllowGateState {
  mode: TAllowMode;
  /** The list as set, or null when the tab has none. */
  raw: string | null;
  entries: IAllowEntry[] | null;
  /** Why the gate could not read its config: the gate then passes everything (decision G2-D3). */
  unreadable?: string;
}

export interface IAllowRefusal {
  error: string;
  code: 'allow-list-refused';
  class: TAllowClass;
  tabId: string;
  mode: TAllowMode;
  measured: { sender: string; lineKind: string };
  allowed: string;
}

export type TAllowVerdict =
  | { outcome: 'pass' }
  | { outcome: 'warn'; refusal: IAllowRefusal }
  | { outcome: 'refuse'; refusal: IAllowRefusal };

/** Judge one send: no list, mode off or a listed sender with a listed line passes; else warn or refuse by the mode. */
export const judgeAllowed = (
  gate: IAllowGateState,
  input: { cls: TAllowClass; tabId: string; sender: IAllowSender; text: string },
): TAllowVerdict => {
  if (gate.mode === 'off' || gate.entries === null) return { outcome: 'pass' };
  if (gate.entries.some((e) => senderMatches(e.sender, input.sender) && lineMatches(e.line, input.text))) return { outcome: 'pass' };
  const measured = { sender: senderLabel(input.sender), lineKind: firstLineKind(input.text) };
  const allowed = gate.raw ?? ALLOW_NONE;
  const refusal: IAllowRefusal = {
    error: `${input.tabId} takes only its allow-list: sender ${measured.sender}, first line ${JSON.stringify(measured.lineKind)}; allowed: ${allowed}`,
    code: 'allow-list-refused',
    class: input.cls,
    tabId: input.tabId,
    mode: gate.mode,
    measured,
    allowed,
  };
  return { outcome: gate.mode === 'block' ? 'refuse' : 'warn', refusal };
};

/** A reader of one fleet-config key: the value, or null when unset. Throws when the store is unreadable. */
export type TConfigRead = (key: string) => Promise<string | null>;

/**
 * The gate of one tab, read at call time. A mode value that is not a mode reads the default; an unreadable store, or a
 * list value that no longer parses (a hand edit), passes and says why: the gate never refuses on what it cannot read.
 */
export const readAllowGate = async (read: TConfigRead, tabId: string): Promise<IAllowGateState> => {
  let modeRaw: string | null;
  let raw: string | null;
  try {
    [modeRaw, raw] = await Promise.all([read(TAB_ALLOW_MODE_KEY), read(tabAllowKey(tabId))]);
  } catch (err) {
    return { mode: DEFAULT_ALLOW_MODE, raw: null, entries: null, unreadable: `fleet config unreadable: ${err instanceof Error ? err.message : String(err)}` };
  }
  const modeText = modeRaw?.trim() ?? '';
  const mode = isMode(modeText) ? modeText : DEFAULT_ALLOW_MODE;
  if (raw === null) return { mode, raw: null, entries: null };
  const parsed = parseAllowList(raw);
  if (!parsed.ok) return { mode, raw, entries: null, unreadable: `${tabAllowKey(tabId)}: ${parsed.reason}` };
  return { mode, raw, entries: parsed.entries };
};

/** What `tab status` shows of a tab's list. */
export interface IAllowStatus {
  mode: TAllowMode;
  list: string | null;
  entries: number | null;
  unreadable?: string;
}

export const allowStatusOf = (gate: IAllowGateState): IAllowStatus => ({
  mode: gate.mode,
  list: gate.raw,
  entries: gate.entries ? gate.entries.length : null,
  ...(gate.unreadable ? { unreadable: gate.unreadable } : {}),
});

export interface IAllowGateDeps {
  read: TConfigRead;
  isOrchestrator: (workspaceId: string, tabId: string) => Promise<boolean>;
  isScrumMaster: (workspaceId: string, tabId: string) => Promise<boolean>;
}

/** The roles a sender tab holds now. */
export const rolesOf = async (deps: Pick<IAllowGateDeps, 'isOrchestrator' | 'isScrumMaster'>, workspaceId: string | null, tabId: string | null): Promise<TAllowRole[]> => {
  if (!workspaceId || !tabId) return [];
  const roles: TAllowRole[] = [];
  if (await deps.isOrchestrator(workspaceId, tabId).catch(() => false)) roles.push('orchestrator');
  if (await deps.isScrumMaster(workspaceId, tabId).catch(() => false)) roles.push('scrum-master');
  return roles;
};

/**
 * Read, judge and log one governed send. The sender is read only when the tab has a list and the mode is not off, so
 * a send to an unlisted tab costs one config read. A warn logs the refusal it would make; the caller acts on `refuse`.
 */
export const gateSend = async (
  deps: Pick<IAllowGateDeps, 'read'>,
  input: { cls: TAllowClass; tabId: string; sender: IAllowSender | (() => Promise<IAllowSender>); text: string },
): Promise<TAllowVerdict> => {
  const gate = await readAllowGate(deps.read, input.tabId);
  if (gate.unreadable) log.warn({ tabId: input.tabId }, `allow-list not applied: ${gate.unreadable}`);
  if (gate.mode === 'off' || gate.entries === null) return { outcome: 'pass' };
  const sender = typeof input.sender === 'function' ? await input.sender() : input.sender;
  const verdict = judgeAllowed(gate, { ...input, sender });
  if (verdict.outcome !== 'pass') {
    log.warn({ ...verdict.refusal, outcome: verdict.outcome }, verdict.outcome === 'refuse' ? 'allow-list refused a send' : 'allow-list would refuse a send (warn mode)');
  }
  return verdict;
};

/**
 * The sender of a CLI call: the admin token holds the role admin; a tab, by its token or its session header, is its
 * workspace and tab with the roles it holds now (decision G2-D4: cooperative identity, as every CLI write reads it).
 */
export const senderOfCaller = async (
  deps: Pick<IAllowGateDeps, 'isOrchestrator' | 'isScrumMaster'>,
  caller: Pick<ICaller, 'admin' | 'workspaceId' | 'tabId'> | null,
): Promise<IAllowSender> => {
  if (!caller) return { workspaceId: null, tabId: null, roles: [] };
  if (caller.admin) return { workspaceId: null, tabId: null, roles: ['admin'] };
  return { workspaceId: caller.workspaceId, tabId: caller.tabId, roles: await rolesOf(deps, caller.workspaceId, caller.tabId) };
};

/** The sender fields of a note (`INote.from`). */
export interface INoteAllowSender {
  workspaceId: string | null;
  tabId: string | null;
  humanActor?: string;
}

/** The sender of a note: a human session is the owner, a note with no sender workspace the admin token, else its tab. */
export const senderOfNote = async (
  deps: Pick<IAllowGateDeps, 'isOrchestrator' | 'isScrumMaster'>,
  from: INoteAllowSender,
): Promise<IAllowSender> => {
  if (from.humanActor) return { workspaceId: null, tabId: null, roles: ['owner'] };
  if (!from.workspaceId) return { workspaceId: null, tabId: null, roles: ['admin'] };
  return { workspaceId: from.workspaceId, tabId: from.tabId, roles: await rolesOf(deps, from.workspaceId, from.tabId) };
};

/** The server's deps: fleet config, the workspace store and the portfolio selection, imported at call time. */
export const defaultAllowGateDeps = (): IAllowGateDeps => ({
  read: async (key) => {
    const { readFleetConfig, valueOf } = await import('@/lib/fleet-config-store');
    return valueOf(await readFleetConfig(), key)?.value ?? null;
  },
  isOrchestrator: async (workspaceId, tabId) => {
    const { leaseAuthority } = await import('@/lib/lease-http');
    return leaseAuthority.isWorkspaceOrchestrator(workspaceId, tabId);
  },
  isScrumMaster: async (workspaceId, tabId) => {
    const { currentScrumMasterSelection } = await import('@/lib/scrum-master-access');
    const selection = currentScrumMasterSelection()?.selection;
    return !!selection && selection.managerWorkspaceId === workspaceId && selection.managerTabId === tabId;
  },
});
