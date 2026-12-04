/**
 * The errors this server makes itself on an agent-side call: a deadline, the end of the runner connection, a full queue
 * (#153 r1 F4). A runner can put any code on the wire, so a caller reads a timeout, a loss or a full queue only from
 * these. A small module of its own, so a reader of agent-side results (`liveness-manager.ts`, `seat-host-io.ts`, #217
 * r1 (2)) can ask without importing the runner.
 *
 * The mark is a brand on the error, not a set in this module (#217 r2 (1)). server.ts and the Next routes each load a
 * copy of src/lib, and an error that one copy makes is read in the other: a set of one copy is empty in the other.
 * `Symbol.for` gives one symbol to every module graph of the process, as `coded-error.ts` relies on. The brand is an own
 * property that is not enumerable, so a copy of the error (a spread, a structured clone, JSON) does not carry it, and a
 * runner, which sends only JSON, cannot set it.
 */
const SERVER_MADE = Symbol.for('purplemux.agent-side.server-made');

/** Marks `error` as made by this server, and gives it back. */
export const markServerMade = <T extends object>(error: T): T => {
  Object.defineProperty(error, SERVER_MADE, { value: true });
  return error;
};

/** Whether this server made `error` itself (a deadline, a lost connection, a full queue), not the agent side. */
export const isServerMade = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && Object.hasOwn(error, SERVER_MADE)
  && (error as Record<symbol, unknown>)[SERVER_MADE] === true;

/**
 * An EAGAIN that the agent side answered for its own call (an `O_NONBLOCK` open of a file with a lease), not one this
 * server made (a full runner queue): it is the call's answer, and says nothing about whether the side answers.
 */
export const isSideEagain = (error: unknown): boolean =>
  (error as { code?: unknown } | null)?.code === 'EAGAIN' && !isServerMade(error);
