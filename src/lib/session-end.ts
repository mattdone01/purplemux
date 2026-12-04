import type { ITab } from '@/types/terminal';

/**
 * What a pane does when the session of one of its tabs ended: that tab closes, and the pane moves on only when it shows
 * that tab. A pane that shows a browser tab keeps the terminal of the tab before it connected, so the ended session is
 * not always the shown one. Null when no tab of the pane has the session.
 */
export const sessionEndStep = (
  tabs: readonly Pick<ITab, 'id' | 'sessionName' | 'order'>[],
  activeTabId: string | null,
  sessionName: string,
): { closeTabId: string; showTabId: string | null } | null => {
  const sorted = [...tabs].sort((a, b) => a.order - b.order);
  const at = sorted.findIndex((tab) => tab.sessionName === sessionName);
  if (at < 0) return null;
  const closeTabId = sorted[at].id;
  const next = sorted[at + 1] ?? sorted[at - 1];
  return { closeTabId, showTabId: closeTabId === activeTabId && next ? next.id : null };
};
