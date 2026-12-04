import os from 'os';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { buildShellEnv } from '@/lib/shell-env';
import { AGENT_HOME_CWD } from '@/lib/agent-side/types';
import type { IAgentSignalRequest, TAgentEnv, TAgentEnvBase } from '@/lib/agent-side/types';

// What a request's environment, cwd and signal mean on the side that runs it. The local side runs this in the server's
// process, and the runner in its own: so 'own', 'shell' and the home are the runner's there, never the server's.

/** The environment a child starts from: the base, then the changes (null removes a name). */
export const agentEnvOf = (base: TAgentEnvBase | undefined, changes: TAgentEnv | undefined): NodeJS.ProcessEnv => {
  const own = process.env;
  const env: Record<string, string | undefined> =
    base === 'shell' ? { ...buildShellEnv() }
      : typeof base === 'object' ? Object.fromEntries(base.only.filter((name) => Object.hasOwn(own, name)).map((name) => [name, own[name]]))
        : { ...own };
  for (const [name, value] of Object.entries(changes ?? {})) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
};

/** This side's home: the cwd that AGENT_HOME_CWD names, and a terminal's default. */
export const agentHomeCwd = (): string => PRISTINE_ENV.HOME || '/';

export const agentCwdOf = (cwd: string | undefined): string | undefined => (cwd === AGENT_HOME_CWD ? agentHomeCwd() : cwd);

const errnoError = (code: string, message: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: ${message}`), { code });

/** Sends the signal, or throws: EINVAL for a pid or a signal it refuses, else what `process.kill` throws. */
export const sendAgentSignal = (request: IAgentSignalRequest): void => {
  const { pid, signal, group } = request;
  if (!Number.isSafeInteger(pid) || pid <= 1) throw errnoError('EINVAL', `refused pid ${String(pid)}`);
  if (!Object.hasOwn(os.constants.signals, signal)) throw errnoError('EINVAL', `unknown signal ${String(signal)}`);
  process.kill(group ? -pid : pid, signal);
};
