import type { IAgentSignalRequest, TAgentSignal } from '@/lib/agent-side/types';

// The one rule for a signal the server asks the agent side to send (S5b2 review r1 (3), the #140/#141 ruling). The
// set is closed: the tab reaper's SIGTERM, SIGKILL and SIGCONT, and the pane group kill's. Every side refuses the same
// way, before any kill: an Error with code EINVAL. The local side checks here; the runner's wire check (S5c) imports
// this module too.

/** The signals the server may ask for. */
export const AGENT_SIGNALS: readonly TAgentSignal[] = ['SIGTERM', 'SIGKILL', 'SIGCONT'];

/** Whether the server may ask for `value`. */
export const isAgentSignal = (value: unknown): value is TAgentSignal =>
  typeof value === 'string' && (AGENT_SIGNALS as readonly string[]).includes(value);

const einval = (message: string): NodeJS.ErrnoException => Object.assign(new Error(`EINVAL: ${message}`), { code: 'EINVAL' });

/**
 * Throws EINVAL unless `request` names one real process (an integer above 1: 0 is the own group, 1 is init, a negative
 * pid is a group) and a signal of the set. A group is asked for with `group`, never with a negative pid.
 */
export const assertAgentSignal = (request: IAgentSignalRequest): void => {
  const { pid, signal } = request;
  if (!Number.isSafeInteger(pid) || pid <= 1) throw einval(`agent-side signal refuses pid ${String(pid)}`);
  if (!isAgentSignal(signal)) throw einval(`agent-side signal ${String(signal).slice(0, 20)} is not one the agent side sends`);
};
