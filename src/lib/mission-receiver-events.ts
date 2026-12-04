// mc-receipts §4 (R2b): moments when a receiver may have lost a line it was typed — its compaction ended, its session
// restarted in the same tab, or its runs were rebound to a new orchestrator. The status manager and the Mission
// Control runtime report them here; the receipt watchdog listens and types one reminder (line 2) at once. In memory
// only: a listener is a callback, and the watchdog registers it again when it starts. A report with no listener is
// dropped, and the watchdog's own clock (`retype`, `repeat:*`) still reaches the answer.

export type TMissionReceiverEvent =
  | { kind: 'compact'; workspaceId: string; tabId: string; at: number }
  | { kind: 'restart'; workspaceId: string; tabId: string; at: number }
  | { kind: 'rebind'; workspaceId: string; runId: string; generation: number; at: number };

export type TMissionReceiverListener = (event: TMissionReceiverEvent) => void;

const g = globalThis as unknown as { __ptMissionReceiverListener?: TMissionReceiverListener | null };

/** Register the one listener (the watchdog); returns the unregister function. */
export const onMissionReceiverEvent = (listener: TMissionReceiverListener): (() => void) => {
  g.__ptMissionReceiverListener = listener;
  return () => {
    if (g.__ptMissionReceiverListener === listener) g.__ptMissionReceiverListener = null;
  };
};

/** Report one event; never throws, so a caller's own work never fails on it. */
export const reportMissionReceiverEvent = (event: TMissionReceiverEvent): void => {
  try {
    g.__ptMissionReceiverListener?.(event);
  } catch {
    // The listener logs its own faults; the reporter (a hook handler, a rebind) goes on.
  }
};
