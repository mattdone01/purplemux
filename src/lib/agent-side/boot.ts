import { setAgentSide } from '@/lib/agent-side';
import { loadLocalAgentSide } from '@/lib/agent-side/load-local';
import { startServiceUserRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import type { TRunnerLog } from '@/lib/agent-side/runner-side';
import type { IAgentSide } from '@/lib/agent-side/types';
import { agentUser } from '@/lib/homes';

// Puts the agent side in place (S5d consult ruling (A)). agent-side/install.ts runs bootAgentSide at import, and
// server.ts imports that module second, after pristine-env, so the side is there before any module runs a command.
// This module and nothing else in the server calls setAgentSide (a lock: tests/unit/lib/child-process-sites.test.ts).

type TEnv = Readonly<Record<string, string | undefined>>;

/**
 * Single-user mode (PMUX_AGENT_USER unset, today's behaviour): the local side, loaded at run time. Service-user mode:
 * nothing here; the server never loads the local side, and every call refuses (ENOAGENTSIDE) until
 * startServiceUserAgentSide puts the runner side in place.
 */
export const bootAgentSide = (env: TEnv = process.env, load: () => IAgentSide = loadLocalAgentSide): IAgentSide | null => {
  if (agentUser(env)) return null;
  const side = load();
  setAgentSide(side);
  return side;
};


let running: IRunnerServer | null = null;

/**
 * Service-user mode: listens on the runner socket and puts the runner side in place, once, for the server's life. The
 * runner side serves with no runner connected too: a call rejects ERUNNERDOWN, and a terminal ends as an attach that
 * ended, so its client retries (a recorded choice: installed at start, not when a runner connects, because a refusing
 * side would end each terminal as a missing session). With no usable gate (PMUX_AGENT_UID, the addon), nothing
 * listens and every call refuses. Single-user mode: nothing.
 */
export const startServiceUserAgentSide = (
  log: TRunnerLog,
  env: TEnv = process.env,
  start: (log: TRunnerLog, env: TEnv) => IRunnerServer | null = startServiceUserRunnerServer,
): IRunnerServer | null => {
  if (!agentUser(env) || running) return running;
  running = start(log, env);
  if (running) setAgentSide(running.side);
  return running;
};

/** Closes the runner socket at shutdown; every call after it refuses. */
export const stopServiceUserAgentSide = async (): Promise<void> => {
  const server = running;
  if (!server) return;
  running = null;
  setAgentSide(null);
  await server.close();
};
