import { workspaceIdFromSessionName } from '@/lib/workspace-home';
import type { IReapResult } from '@/lib/tab-reaper';
import { unansweredSide } from '@/lib/unanswered-side';

// The tmux sessions a workspace's name still marks (G3, fault d). A workspace delete closes the tabs its layout
// lists; a session no tab of that layout held is closed here too, by name, through the tab reaper. Measured 3 Dec:
// a UI layout fetch that came after the delete of Beta and of Dev-check made a new default tab and session for each
// (getLayout now refuses a workspace the store does not list; this sweep is the backstop for one that raced it).

const TAB_ID = /^tab-[A-Za-z0-9_-]{1,64}$/;

/** The tab id a workspace session name ends with (`pt-<ws>-<pane>-tab-<id>`), or null. */
export const tabIdFromSessionName = (name: string): string | null => {
  const at = name.lastIndexOf('-tab-');
  if (at < 0) return null;
  const tabId = name.slice(at + 1);
  return TAB_ID.test(tabId) ? tabId : null;
};

/** The sessions of `names` whose name marks this workspace: an exact workspace id, never a prefix. */
export const sessionsOfWorkspace = (names: readonly string[], workspaceId: string): string[] =>
  names.filter((name) => workspaceIdFromSessionName(name) === workspaceId);

export interface IWorkspaceSessionDeps {
  /** null: the list is unknown (tmux.ts listSessions). */
  listSessions: () => Promise<string[] | null>;
  killSession: (name: string, opts: { tabId?: string }) => Promise<IReapResult | null>;
}

export interface IWorkspaceSessionClose {
  /** null: the session list was unknown, so no session could be named or closed. */
  session: string | null;
  tabId: string | null;
  outcome: 'closed' | 'failed';
  error?: string;
}

/**
 * Close every local session the workspace's name marks, except those already closed (`skip`). A session whose name
 * ends with a tab id is closed with that id, so the reaper also ends the processes that carry its PMUX_TAB_ID. A
 * failure is reported per session, never thrown: the delete has already closed the layout's tabs.
 */
export const closeWorkspaceSessions = async (
  workspaceId: string,
  skip: ReadonlySet<string>,
  deps: IWorkspaceSessionDeps,
): Promise<IWorkspaceSessionClose[]> => {
  const closes: IWorkspaceSessionClose[] = [];
  const listed = await deps.listSessions();
  if (listed === null) {
    // Nothing is closed on a guess; the delete has closed the layout's tabs, and the failure is reported.
    return [{ session: null, tabId: null, outcome: 'failed', error: `the session list is unknown (${unansweredSide()} did not answer); no session of this workspace was closed` }];
  }
  for (const session of sessionsOfWorkspace(listed, workspaceId)) {
    if (skip.has(session)) continue;
    const tabId = tabIdFromSessionName(session);
    try {
      await deps.killSession(session, tabId ? { tabId } : {});
      closes.push({ session, tabId, outcome: 'closed' });
    } catch (err) {
      closes.push({ session, tabId, outcome: 'failed', error: err instanceof Error ? err.message : String(err) });
    }
  }
  return closes;
};
