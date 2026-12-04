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

/**
 * The signals the server may ask the agent side to send: a closed set (#140/#141 coordination ruling, review-S5b2-r1
 * finding 3). agent-side/signal.ts (#141) owns it once that lands; this copy then gives way to its import.
 */
export const AGENT_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGKILL', 'SIGCONT'];

/** Whether the server may ask for `value`. */
export const isAgentSignal = (value: unknown): value is NodeJS.Signals =>
  typeof value === 'string' && (AGENT_SIGNALS as readonly string[]).includes(value);

/** Sends the signal, or throws: EINVAL for a pid or a signal it refuses, else what `process.kill` throws. */
export const sendAgentSignal = (request: IAgentSignalRequest): void => {
  const { pid, signal, group } = request;
  if (!Number.isSafeInteger(pid) || pid <= 1) throw errnoError('EINVAL', `refused pid ${String(pid)}`);
  if (!isAgentSignal(signal)) throw errnoError('EINVAL', `signal ${String(signal).slice(0, 20)} is not one the agent side sends`);
  process.kill(group ? -pid : pid, signal);
};
