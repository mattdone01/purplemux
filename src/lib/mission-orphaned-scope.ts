import type { TCliScope } from '@/lib/workspace-token';
import type { TRoleResolution } from '@/lib/role-holders';
import type { IMissionSnapshot, TMissionOrphanedScope } from '@/types/mission-control';

// mc-receipts R8c: whose orphaned answers the CLI snapshot (`mission snapshot -w WS`) counts. The route reads one live
// workspace, which holds no orphaned answer, so its totals were always 0 (measured 4 Dec 09:06Z: 205 answers in 6
// deleted workspaces by sqlite, 0 served). The tab that holds owner-chat (the R7 grant), which closes those answers
// with close-deleted, reads the fleet's totals; every other caller keeps the totals of the workspace it read. Pure.

type TOrphanedTotals = Pick<IMissionSnapshot, 'orphanedTotal' | 'orphanedByWorkspace'>;

export interface IOrphanedScopeDeps {
  ownerChat: () => Promise<TRoleResolution>;
  fleetTotals: () => Promise<TOrphanedTotals>;
}

/**
 * True when the caller is the tab that holds owner-chat now: the launch-bound tab token of that tab in that workspace.
 * A hook-taken token is the caller's word, not proof, as for the other fleet-wide reads (cli-utils.ts, tabs/index.ts).
 */
export const holdsOwnerChat = (scope: TCliScope, holder: TRoleResolution): boolean =>
  scope.type === 'workspace' && scope.tabVerified === true && holder.status === 'held'
  && holder.holder.tabId === scope.tabId && holder.holder.workspaceId === scope.workspaceId;

/**
 * The orphaned totals to serve, with their scope. A role that cannot be read keeps the workspace's totals: the scope
 * field says which answer was served, so no reader takes the workspace's count for the fleet's.
 */
export const servedOrphanedTotals = async (
  scope: TCliScope,
  workspaceTotals: TOrphanedTotals,
  deps: IOrphanedScopeDeps,
): Promise<TOrphanedTotals & { orphanedScope: TMissionOrphanedScope }> => {
  const workspace = {
    orphanedTotal: workspaceTotals.orphanedTotal ?? 0,
    orphanedByWorkspace: workspaceTotals.orphanedByWorkspace ?? [],
    orphanedScope: 'workspace' as const,
  };
  // Only a tab token can name the holder's tab: any other caller costs no role read.
  if (scope.type !== 'workspace' || !scope.tabId) return workspace;
  let holder: TRoleResolution;
  try {
    holder = await deps.ownerChat();
  } catch {
    return workspace;
  }
  if (!holdsOwnerChat(scope, holder)) return workspace;
  // A fleet read that fails serves the workspace's totals, as a role read that fails does, never a 500 (R8c r1 N2).
  try {
    return { ...(await deps.fleetTotals()), orphanedScope: 'fleet' };
  } catch {
    return workspace;
  }
};
