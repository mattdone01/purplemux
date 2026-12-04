import { createLogger } from '@/lib/logger';
import type { IMissionReceiverView } from '@/lib/mission-receipts';

// The receiver read (mc-receipts design §3): which workspaces a strict read of the store lists, each workspace's
// enabled orchestrator, and whether a tab's agent session is live. One read serves a whole snapshot or watchdog pass.
// A tab is live when its workspace's layout names it and the status manager holds a running agent session for it in
// that workspace. A store that cannot be read lists nothing as gone (`listed` null): absence after a failed read is not
// a delete (G3).

const log = createLogger('mission-receivers');

/** Status states in which no agent session runs. */
const NOT_RUNNING = new Set(['inactive', 'cancelled']);

export interface IReceiverSources {
  /** Strict: throws when the store cannot be read. */
  workspaces: () => Promise<Array<{ id: string; orchestration?: { enabled?: boolean; orchestratorTabId?: string | null } | null }>>;
  /** Every tab each layout names; throws when the workspace list cannot be read. */
  layoutTabs: () => Promise<Array<{ workspaceId: string; tabId: string }>>;
  status: (tabId: string) => { workspaceId?: string; agentSessionId?: string | null; cliState?: string } | undefined;
}

export const buildReceiverView = async (sources: IReceiverSources): Promise<IMissionReceiverView> => {
  let listed: Set<string> | null = null;
  const orchestrators = new Map<string, string | null>();
  try {
    for (const workspace of await sources.workspaces()) {
      orchestrators.set(workspace.id, workspace.orchestration?.enabled ? workspace.orchestration.orchestratorTabId ?? null : null);
    }
    listed = new Set(orchestrators.keys());
  } catch (err) {
    log.warn(`the workspace store could not be read (${err instanceof Error ? err.message : String(err)}): no workspace counts as gone`);
  }
  const inLayout = new Set<string>();
  try {
    for (const tab of await sources.layoutTabs()) inLayout.add(`${tab.workspaceId}/${tab.tabId}`);
  } catch (err) {
    log.warn(`the layouts could not be read (${err instanceof Error ? err.message : String(err)}): no tab counts as live`);
  }
  return {
    listed,
    orchestratorOf: (workspaceId) => orchestrators.get(workspaceId) ?? null,
    isLive: (workspaceId, tabId) => {
      if (!inLayout.has(`${workspaceId}/${tabId}`)) return false;
      const status = sources.status(tabId);
      return !!status && status.workspaceId === workspaceId && !!status.agentSessionId && !NOT_RUNNING.has(status.cliState ?? 'inactive');
    },
  };
};

/**
 * The workspace ids a strict read of the store lists, for the receipt and close rules (mc-receipts §8, R8 review C1).
 * A missing, unreadable or malformed workspaces.json THROWS, and each caller reads that as unknown (`listed` null):
 * absence after a read that found no file is not a delete. `readWorkspaceIdsStrict` reads a missing file as an empty
 * list, in which every workspace is gone, so no receipt or close rule uses it.
 */
export const readListedWorkspaceIds = async (): Promise<string[]> => {
  const { readWorkspacesStrict } = await import('@/lib/workspace-store');
  return (await readWorkspacesStrict()).workspaces.map((workspace) => workspace.id);
};

export const readReceiverView = async (): Promise<IMissionReceiverView> => {
  // One import at a time: a test's module mock replaces each one.
  const { readWorkspacesStrict } = await import('@/lib/workspace-store');
  const { readLiveTabs } = await import('@/lib/tab-lifecycle');
  const { getStatusManager } = await import('@/lib/status-manager');
  const statuses = getStatusManager().getAllForClient();
  return buildReceiverView({
    workspaces: async () => (await readWorkspacesStrict()).workspaces,
    layoutTabs: async () => (await readLiveTabs()).tabs,
    status: (tabId) => statuses[tabId],
  });
};
