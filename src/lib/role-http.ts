import { lookupAddress, type IAddressLookupDeps } from '@/lib/address-lookup';
import type { ICaller } from '@/lib/caller';
import { ROLES, isRole, resolveRole, type IRoleHolderDeps, type TRole, type TRoleResolution } from '@/lib/role-holders';

// `purplemux role show` and `purplemux tab address --role` (mc-receipts R2, design §2). Pure answers over injected
// deps; the routes under /api/cli/roles are thin.

export interface IRoleAnswer {
  status: number;
  body: Record<string, unknown>;
}

const WORKSPACE_ID = /^ws-[A-Za-z0-9_-]{1,64}$/;

const invalid = (error: string): IRoleAnswer => ({ status: 400, body: { error, code: 'role-invalid' } });

/** The query's role (absent: every role) and the workspace an `orchestrator` is read in (absent: the caller's). */
const parse = (caller: ICaller, query: { role?: unknown; workspaceId?: unknown }, roleRequired: boolean):
  { roles: TRole[]; workspaceId: string | null } | IRoleAnswer => {
  const raw = typeof query.role === 'string' && query.role !== '' ? query.role : null;
  if (raw === null && roleRequired) return invalid(`role is required: one of ${ROLES.join(', ')}`);
  if (raw !== null && !isRole(raw)) return invalid(`role must be one of ${ROLES.join(', ')}, got ${JSON.stringify(raw)}`);
  const ws = typeof query.workspaceId === 'string' && query.workspaceId !== '' ? query.workspaceId : null;
  if (ws !== null && !WORKSPACE_ID.test(ws)) return invalid(`workspaceId must be a workspace id, got ${JSON.stringify(ws)}`);
  return { roles: raw ? [raw] : [...ROLES], workspaceId: ws ?? (caller.admin ? null : caller.workspaceId) };
};

/** `GET /api/cli/roles[?role=&workspaceId=]`: who holds each role and where that was read. Any CLI caller reads it. */
export const answerRoleShow = async (deps: IRoleHolderDeps, caller: ICaller, query: { role?: unknown; workspaceId?: unknown }): Promise<IRoleAnswer> => {
  const parsed = parse(caller, query, false);
  if ('status' in parsed) return parsed;
  const roles: TRoleResolution[] = [];
  for (const role of parsed.roles) roles.push(await resolveRole(deps, role, parsed.workspaceId));
  return { status: 200, body: { roles } };
};

/** One `tab address` lookup of a tab (ADR-0050, `lookupAddress`), with every wall it applies. */
export type TAddressLookup = (target: { workspaceId: string; tabId: string }) => Promise<IRoleAnswer>;

/**
 * `GET /api/cli/roles/address?role=&workspaceId=`: the SendMessage address of the role's holder now, through the same
 * lookup and walls as `tab address`. Nobody holds the role: 409 `role-unheld`, with the reason and the note route,
 * which waits for a holder. Every answer names the role, its source and the holder it resolved.
 */
export const answerRoleAddress = async (
  deps: IRoleHolderDeps, lookup: TAddressLookup, caller: ICaller, query: { role?: unknown; workspaceId?: unknown },
): Promise<IRoleAnswer> => {
  const parsed = parse(caller, query, true);
  if ('status' in parsed) return parsed;
  const role = parsed.roles[0];
  const r = await resolveRole(deps, role, parsed.workspaceId);
  if (r.status === 'unheld') {
    return {
      status: 409,
      body: {
        error: `nobody holds ${role}: ${r.detail}`, code: 'role-unheld', role, reason: r.reason, source: r.source,
        hint: `use \`purplemux note send --to-role ${role}${role === 'orchestrator' && r.workspaceId ? ` -w ${r.workspaceId}` : ''}\`; a note waits for a holder`,
      },
    };
  }
  const answer = await lookup({ workspaceId: r.holder.workspaceId, tabId: r.holder.tabId });
  return { status: answer.status, body: { ...answer.body, role, source: r.source, holder: r.holder } };
};

/** The route's answer: the role's holder through the real `lookupAddress`, so every `tab address` wall (G2 included) holds. */
export const answerRoleAddressLookup = (
  roleDeps: IRoleHolderDeps, lookupDeps: IAddressLookupDeps, caller: ICaller, query: { role?: unknown; workspaceId?: unknown },
): Promise<IRoleAnswer> => answerRoleAddress(roleDeps, (target) => lookupAddress(lookupDeps, caller, target), caller, query);
