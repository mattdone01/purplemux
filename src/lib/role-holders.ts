import { createLogger } from '@/lib/logger';
import { ADVISOR_ROLE_KEY, OWNER_CHAT_KEY, parseOwnerChat } from '@/lib/mission-owner-gate';
import { DEPLOYER_KEY, parseDeployer } from '@/lib/token-scope-config';

// Role addressing (mc-receipts R2, design §2 "Addressing a role"). A name is a label, never an address (M11): a
// workspace named "Scrum Master" is not the Scrum Master. Each role has one source, and no source reads a workspace
// name or a tab name; the names are read only to show the holder to a person.
//   owner-chat   = the fleet key mission.opener.owner-chat (G1)
//   scrum-master = the manager tab of the current portfolio selection (ADR-0045)
//   orchestrator = the enabled orchestrator tab of one workspace (by its id)
//   deployer     = the fleet key deploy.deployer (token scoping): the tab that deploys this server

const log = createLogger('role-holders');

export const ROLES = ['owner-chat', 'scrum-master', 'orchestrator', 'advisor', 'deployer'] as const;
export type TRole = (typeof ROLES)[number];

export const isRole = (value: unknown): value is TRole =>
  typeof value === 'string' && (ROLES as readonly string[]).includes(value);

/** Where a role's holder was read. Server words, shown as they are. */
export const ROLE_SOURCES: Record<TRole, string> = {
  'owner-chat': `fleet-config:${OWNER_CHAT_KEY}`,
  'scrum-master': 'portfolio-selection',
  orchestrator: 'workspace-orchestration',
  advisor: `fleet-config:${ADVISOR_ROLE_KEY}`,
  deployer: `fleet-config:${DEPLOYER_KEY}`,
};

/** Why nobody holds a role. A server enum; the words beside each are what a person reads. */
export const ROLE_UNHELD_REASONS = {
  'owner-chat-unset': `the fleet key ${OWNER_CHAT_KEY} is not set`,
  'owner-chat-invalid': `the fleet key ${OWNER_CHAT_KEY} is not <workspaceId>/<tabId>`,
  'advisor-unset': `the fleet key ${ADVISOR_ROLE_KEY} is not set`,
  'advisor-invalid': `the fleet key ${ADVISOR_ROLE_KEY} is not <workspaceId>/<tabId>`,
  'deployer-unset': `the fleet key ${DEPLOYER_KEY} is not set`,
  'deployer-invalid': `the fleet key ${DEPLOYER_KEY} is not <workspaceId>/<tabId>`,
  'no-portfolio-selection': 'no portfolio selection names a Scrum Master tab',
  'workspace-required': 'the orchestrator role needs a workspace id (-w WS)',
  'workspace-not-found': 'the workspace does not exist',
  'orchestration-off': 'the workspace has no enabled orchestrator',
  'source-unreadable': 'the source of the role could not be read',
} as const;
export type TRoleUnheldReason = keyof typeof ROLE_UNHELD_REASONS;

/** `live`: true, false, or null when the holder's workspace layout could not be read (not known). */
export interface IRoleHolder {
  workspaceId: string;
  workspaceName: string | null;
  tabId: string;
  tabName: string | null;
  live: boolean | null;
}

export type TRoleResolution =
  | { role: TRole; status: 'held'; holder: IRoleHolder; source: string }
  | { role: TRole; status: 'unheld'; reason: TRoleUnheldReason; detail: string; source: string; workspaceId: string | null };

export interface IRoleHolderDeps {
  /** The raw value of `mission.opener.owner-chat`, or null when unset. Throws when the fleet config is unreadable. */
  ownerChatValue: () => Promise<string | null>;
  /** The raw value of `deploy.deployer`, or null when unset. Absent: the role is unset. Throws when unreadable. */
  deployerValue?: () => Promise<string | null>;
  /** The raw value of `mission.role.advisor`, or null when unset. Optional so existing fakes keep compiling. */
  advisorValue?: () => Promise<string | null>;
  /** The current portfolio selection's manager tab, or null. */
  scrumMasterSeat: () => Promise<{ workspaceId: string; tabId: string } | null>;
  /** The workspace's enabled orchestrator tab (`orchestratorTabId` while `enabled`), or null; `exists` false: no workspace. */
  orchestration: (workspaceId: string) => Promise<{ exists: boolean; tabId: string | null }>;
  /** Display only. */
  workspaceName: (workspaceId: string) => Promise<string | null>;
  /** Display only. */
  tabName: (workspaceId: string, tabId: string) => Promise<string | null>;
  tabState: (workspaceId: string, tabId: string) => Promise<'live' | 'closed' | 'unknown'>;
}

export type TRoleUnheld = Extract<TRoleResolution, { status: 'unheld' }>;

const unheld = (role: TRole, reason: TRoleUnheldReason, workspaceId: string | null, extra?: string): TRoleUnheld => ({
  role, status: 'unheld', reason, source: ROLE_SOURCES[role], workspaceId,
  detail: extra ? `${ROLE_UNHELD_REASONS[reason]} (${extra})` : ROLE_UNHELD_REASONS[reason],
});

const quiet = async <T>(read: () => Promise<T>, fallback: T, what: string): Promise<T> => {
  try {
    return await read();
  } catch (err) {
    log.warn(`${what} unreadable: ${err instanceof Error ? err.message : String(err)}`);
    return fallback;
  }
};

/** The holder's names and liveness. A name or a liveness read that fails reads null: it never unseats the holder. */
export const describeHolder = async (deps: IRoleHolderDeps, workspaceId: string, tabId: string): Promise<IRoleHolder> => {
  const [workspaceName, tabName, state] = await Promise.all([
    quiet(() => deps.workspaceName(workspaceId), null, `workspace name ${workspaceId}`),
    quiet(() => deps.tabName(workspaceId, tabId), null, `tab name ${workspaceId}/${tabId}`),
    quiet(() => deps.tabState(workspaceId, tabId), 'unknown' as const, `tab state ${workspaceId}/${tabId}`),
  ]);
  return { workspaceId, workspaceName, tabId, tabName, live: state === 'unknown' ? null : state === 'live' };
};

/** The tab only (no names, no liveness): what routing needs. */
export const roleHolderTab = async (
  deps: Pick<IRoleHolderDeps, 'ownerChatValue' | 'deployerValue' | 'advisorValue' | 'scrumMasterSeat' | 'orchestration'>, role: TRole, workspaceId?: string | null,
): Promise<{ workspaceId: string; tabId: string } | TRoleUnheld> => {
  const ws = workspaceId ?? null;
  try {
    if (role === 'owner-chat') {
      const raw = await deps.ownerChatValue();
      if (raw === null) return unheld(role, 'owner-chat-unset', ws);
      const { ownerChat } = parseOwnerChat(raw);
      if (!ownerChat) return unheld(role, 'owner-chat-invalid', ws, JSON.stringify(raw));
      return ownerChat;
    }
    if (role === 'deployer') {
      const raw = deps.deployerValue ? await deps.deployerValue() : null;
      if (raw === null) return unheld(role, 'deployer-unset', ws);
      const { deployer } = parseDeployer(raw);
      if (!deployer) return unheld(role, 'deployer-invalid', ws, JSON.stringify(raw));
      return deployer;
    }
    if (role === 'advisor') {
      const raw = deps.advisorValue ? await deps.advisorValue() : null;
      if (raw === null) return unheld(role, 'advisor-unset', ws);
      const { ownerChat } = parseOwnerChat(raw);
      if (!ownerChat) return unheld(role, 'advisor-invalid', ws, JSON.stringify(raw));
      return ownerChat;
    }
    if (role === 'scrum-master') {
      const seat = await deps.scrumMasterSeat();
      return seat ?? unheld(role, 'no-portfolio-selection', ws);
    }
    if (!ws) return unheld(role, 'workspace-required', null);
    const o = await deps.orchestration(ws);
    if (!o.exists) return unheld(role, 'workspace-not-found', ws, ws);
    if (!o.tabId) return unheld(role, 'orchestration-off', ws, ws);
    return { workspaceId: ws, tabId: o.tabId };
  } catch (err) {
    return unheld(role, 'source-unreadable', ws, err instanceof Error ? err.message : String(err));
  }
};

/**
 * Who holds `role` now, and where that was read. `workspaceId` names the workspace for `orchestrator`; the other roles
 * are fleet-wide and ignore it. Never throws: a source that cannot be read answers `unheld: source-unreadable`.
 */
export const resolveRole = async (deps: IRoleHolderDeps, role: TRole, workspaceId?: string | null): Promise<TRoleResolution> => {
  const tab = await roleHolderTab(deps, role, workspaceId);
  if ('status' in tab) return tab;
  return { role, status: 'held', holder: await describeHolder(deps, tab.workspaceId, tab.tabId), source: ROLE_SOURCES[role] };
};

/** Liveness as a person reads it. */
export const liveWords = (live: boolean | null): string => (live === true ? 'live' : live === false ? 'not live' : 'liveness unknown');

/** The holder as `ws-…/tab-… (Workspace / Tab)`, names only when known. */
export const holderAddressWords = (h: IRoleHolder): string => {
  const names = [h.workspaceName, h.tabName].filter(Boolean).join(' / ');
  return `${h.workspaceId}/${h.tabId}${names ? ` (${names})` : ''}`;
};

/** One `purplemux role show` line, exactly as the CLI prints it (a test pins the two equal). */
export const roleShowLine = (r: TRoleResolution): string => (r.status === 'held'
  ? `${r.role}: ${holderAddressWords(r.holder)}, ${liveWords(r.holder.live)} — source ${r.source}`
  : `${r.role}: nobody (${r.reason}: ${r.detail}) — source ${r.source}`);

// ─── the name trap (design §2): `--to-workspace WS` whose name holds a role word ───────────────────────────

export const ROLE_NAME_MODE_KEY = 'note.role-name.mode';
export const ROLE_NAME_MODES = ['off', 'warn', 'block'] as const;
export type TRoleNameMode = (typeof ROLE_NAME_MODES)[number];
export const DEFAULT_ROLE_NAME_MODE: TRoleNameMode = 'warn';

export const parseRoleNameMode = (raw: string | null): TRoleNameMode => {
  const text = raw?.trim() ?? '';
  return (ROLE_NAME_MODES as readonly string[]).includes(text) ? text as TRoleNameMode : DEFAULT_ROLE_NAME_MODE;
};

/** The fleet config write check: the same parse, so a stored value always reads back as set. */
export const roleNameModeRefusal = (key: string, value: string): string | null => {
  if (key !== ROLE_NAME_MODE_KEY) return null;
  return (ROLE_NAME_MODES as readonly string[]).includes(value.trim())
    ? null
    : `${key} must be ${ROLE_NAME_MODES.join(', ')}, got ${JSON.stringify(value)}`;
};

/** Case, spaces, hyphens and underscores folded: "Scrum-Master", "scrum master" and "SCRUM_MASTER" all read "scrummaster". */
const fold = (text: string): string => text.toLowerCase().replace(/[\s_-]+/g, '');

/** The words of a workspace name that look like a role, in the order of ROLES. */
const ROLE_WORDS: Partial<Record<TRole, string>> = {
  'owner-chat': 'owner',
  'scrum-master': 'scrummaster',
  orchestrator: 'orchestrator',
  advisor: 'advisor',
};

/** The roles a workspace name claims by its words. */
export const rolesNamedBy = (name: string): TRole[] => {
  const folded = fold(name);
  return ROLES.filter((role) => { const word = ROLE_WORDS[role]; return !!word && folded.includes(word); });
};

/** The holder as one line: `ws-…/tab-… (Workspace name)`, or `nobody (<reason>)`. */
export const holderWords = (r: TRoleResolution): string => {
  if (r.status === 'unheld') return `nobody (${r.reason})`;
  const name = r.holder.workspaceName ?? r.holder.tabName;
  return `${r.holder.workspaceId}/${r.holder.tabId}${name ? ` (${name})` : ''}`;
};

export interface IRoleNameMismatch {
  role: TRole;
  workspaceId: string;
  workspaceName: string;
  holder: TRoleResolution;
  message: string;
}

/**
 * The first role the workspace's name claims and the workspace does not hold, or null. "Holds" means the role's holder
 * is a tab of that workspace. The message names what was measured (the name, the workspace id) beside what was
 * expected (the holder) and the address to use.
 */
export const roleNameMismatch = async (
  deps: IRoleHolderDeps, workspaceId: string, workspaceName: string | null,
): Promise<IRoleNameMismatch | null> => {
  if (!workspaceName) return null;
  for (const role of rolesNamedBy(workspaceName)) {
    const holder = await resolveRole(deps, role, workspaceId);
    if (holder.status === 'held' && holder.holder.workspaceId === workspaceId) continue;
    const use = role === 'orchestrator' ? `--to-role orchestrator -w ${workspaceId}` : `--to-role ${role}`;
    return {
      role, workspaceId, workspaceName, holder,
      message: `workspace ${JSON.stringify(workspaceName)} (${workspaceId}) does not hold ${role}; holder ${holderWords(holder)}: use ${use}`,
    };
  }
  return null;
};

// ─── the server's deps ──────────────────────────────────────────────────────

export const defaultRoleHolderDeps = async (): Promise<IRoleHolderDeps> => {
  const [fleetConfig, workspaceStore, { getPortfolioStore }, { findTab }, { readLiveTabs }] = await Promise.all([
    import('@/lib/fleet-config-store'),
    import('@/lib/workspace-store'),
    import('@/lib/portfolio-store'),
    import('@/lib/cli-utils'),
    import('@/lib/tab-lifecycle'),
  ]);
  return {
    ownerChatValue: async () => fleetConfig.valueOf(await fleetConfig.readFleetConfig(), OWNER_CHAT_KEY)?.value ?? null,
    deployerValue: async () => fleetConfig.valueOf(await fleetConfig.readFleetConfig(), DEPLOYER_KEY)?.value ?? null,
    advisorValue: async () => fleetConfig.valueOf(await fleetConfig.readFleetConfig(), ADVISOR_ROLE_KEY)?.value ?? null,
    scrumMasterSeat: async () => {
      const seat = getPortfolioStore().currentSelection()?.selection;
      return seat?.managerWorkspaceId && seat.managerTabId ? { workspaceId: seat.managerWorkspaceId, tabId: seat.managerTabId } : null;
    },
    orchestration: async (workspaceId) => {
      const ws = await workspaceStore.getWorkspaceById(workspaceId);
      if (!ws) return { exists: false, tabId: null };
      return { exists: true, tabId: (ws.orchestration?.enabled ? ws.orchestration.orchestratorTabId : null) ?? null };
    },
    workspaceName: async (workspaceId) => (await workspaceStore.getWorkspaceById(workspaceId))?.name ?? null,
    tabName: async (workspaceId, tabId) => (await findTab(workspaceId, tabId))?.tab.name ?? null,
    tabState: async (workspaceId, tabId) => {
      const live = await readLiveTabs();
      if (live.tabs.some((t) => t.workspaceId === workspaceId && t.tabId === tabId)) return 'live';
      return live.uncertainWorkspaceIds.has(workspaceId) ? 'unknown' : 'closed';
    },
  };
};
