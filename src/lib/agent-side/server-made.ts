/**
 * The errors this server makes itself on an agent-side call: a deadline, the end of the runner connection, a full queue
 * (#153 r1 F4). A runner can put any code on the wire, so a caller reads a timeout, a loss or a full queue only from
 * these. A small module of its own, so a reader of agent-side results (`liveness-manager.ts`, #217 r1 (2)) can ask
 * without importing the runner.
 */
const serverMade = new WeakSet<object>();

/** Marks `error` as made by this server, and gives it back. */
export const markServerMade = <T extends object>(error: T): T => {
  serverMade.add(error);
  return error;
};

/** Whether this server made `error` itself (a deadline, a lost connection, a full queue), not the agent side. */
export const isServerMade = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && serverMade.has(error);
