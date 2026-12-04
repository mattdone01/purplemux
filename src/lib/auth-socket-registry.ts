/**
 * Open WebSockets (and raw upgraded sockets) of each sign-in, keyed by the root jti of its renewal chain, so that a
 * logout, a revoke, a rotation or an expiry closes them at once instead of leaving them open until the client leaves.
 */

export interface IClosableSocket {
  close: () => void;
}

export const SESSION_ENDED_CLOSE_CODE = 1008;
const RECHECK_INTERVAL_MS = 60_000;

interface IRegistryState {
  byRoot: Map<string, Set<IClosableSocket>>;
  timer?: NodeJS.Timeout;
}

const g = globalThis as unknown as { __ptAuthSockets?: IRegistryState };
if (!g.__ptAuthSockets) g.__ptAuthSockets = { byRoot: new Map() };
const state = g.__ptAuthSockets;

/** Registers a socket of the sign-in `rootJti`; the returned function removes it (call it when the socket closes). */
export const registerSessionSocket = (rootJti: string, socket: IClosableSocket): (() => void) => {
  let set = state.byRoot.get(rootJti);
  if (!set) {
    set = new Set();
    state.byRoot.set(rootJti, set);
  }
  set.add(socket);
  return () => {
    const current = state.byRoot.get(rootJti);
    if (!current) return;
    current.delete(socket);
    if (current.size === 0) state.byRoot.delete(rootJti);
  };
};

const closeSet = (set: Set<IClosableSocket>): number => {
  let closed = 0;
  for (const socket of [...set]) {
    try {
      socket.close();
    } catch {
      // A socket that already failed is gone either way.
    }
    closed++;
  }
  return closed;
};

/** Closes every open socket of one sign-in. Returns how many it closed. */
export const closeSessionSockets = (rootJti: string): number => {
  const set = state.byRoot.get(rootJti);
  if (!set) return 0;
  state.byRoot.delete(rootJti);
  return closeSet(set);
};

export const closeAllSessionSockets = (): number => {
  let closed = 0;
  for (const [root, set] of [...state.byRoot]) {
    state.byRoot.delete(root);
    closed += closeSet(set);
  }
  return closed;
};

/** Closes the sockets of every sign-in that `isLive` no longer accepts (the backstop for an expiry or a missed revoke). */
export const recheckSessionSockets = (isLive: (rootJti: string) => boolean): number => {
  let closed = 0;
  for (const root of [...state.byRoot.keys()]) {
    let live = false;
    try {
      live = isLive(root);
    } catch {
      live = false;
    }
    if (!live) closed += closeSessionSockets(root);
  }
  return closed;
};

export const openSessionSocketCount = (): number => {
  let count = 0;
  for (const set of state.byRoot.values()) count += set.size;
  return count;
};

export const startSessionSocketRecheck = (isLive: (rootJti: string) => boolean): void => {
  if (state.timer) return;
  state.timer = setInterval(() => recheckSessionSockets(isLive), RECHECK_INTERVAL_MS);
  state.timer.unref();
};

export const stopSessionSocketRecheck = (): void => {
  if (state.timer) clearInterval(state.timer);
  delete state.timer;
};

/** Tests only. */
export const resetSessionSocketsForTests = (): void => {
  stopSessionSocketRecheck();
  state.byRoot.clear();
};
