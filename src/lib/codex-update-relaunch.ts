/** Codex quits after its update; the relaunch comes this long after the success text. */
export const CODEX_UPDATE_RELAUNCH_MS = 700;

/**
 * The relaunch after a codex update, for the tab whose screen showed the success and for no other: the caller relaunches
 * the tab that it shows. A tab that the person leaves before the time is up is not handled yet, so its own screen starts
 * the relaunch again when it comes back.
 */
export const createCodexUpdateRelaunch = () => {
  const handled = new Set<string | null>();
  let waiting: { tabId: string | null; timer: ReturnType<typeof setTimeout> } | null = null;
  const cancel = () => {
    if (!waiting) return;
    clearTimeout(waiting.timer);
    handled.delete(waiting.tabId);
    waiting = null;
  };
  return {
    /** The screen of `tabId` shows the success text; each tab is relaunched once for it. */
    succeeded: (tabId: string | null, relaunch: () => void) => {
      if (handled.has(tabId)) return;
      cancel();
      handled.add(tabId);
      waiting = { tabId, timer: setTimeout(() => { waiting = null; relaunch(); }, CODEX_UPDATE_RELAUNCH_MS) };
    },
    /** The panel shows `tabId` now. */
    show: (tabId: string | null) => {
      if (waiting && waiting.tabId !== tabId) cancel();
    },
    /** No update prompt can show: an agent runs, or the panel is not a codex one. A later update is a new one. */
    reset: () => {
      cancel();
      handled.clear();
    },
  };
};
