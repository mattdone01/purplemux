// One revive at a time per tmux session (later_resume_revive_race). The boot resume, the revive route and the boot
// reconcile each read a tab's session as absent and then create it; they hold only a read lease on the workspace
// mapping, so two of them could both read "absent" and both create. Each now reads the presence and creates inside
// this gate, keyed by the session name: the second one reads the session the first one made.
//
// The gate is the innermost lock. Its work takes only leaf locks, which hold no other lock: the tab-token persist lock
// (a create writes the tab's token) and the standing-orders read lock (a create reads the orders for the tab's env).
// The work is a restart check, a tmux presence read and a create.

const g = globalThis as unknown as { __ptSessionCreateGates?: Map<string, Promise<void>> };
const gates = (): Map<string, Promise<void>> => (g.__ptSessionCreateGates ??= new Map());

/** Runs `work` alone among the gated works for `sessionName`, in arrival order; a throw releases the gate. */
export const withSessionCreateGate = async <T>(sessionName: string, work: () => Promise<T>): Promise<T> => {
  const held = gates();
  const before = held.get(sessionName) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = before.then(() => mine);
  held.set(sessionName, tail);
  await before;
  try {
    return await work();
  } finally {
    release();
    if (held.get(sessionName) === tail) held.delete(sessionName);
  }
};
