import { PRISTINE_ENV } from '@/lib/pristine-env';
import { buildShellEnv } from '@/lib/shell-env';
import { AGENT_HOME_CWD } from '@/lib/agent-side/types';
import type { TAgentEnv, TAgentEnvBase } from '@/lib/agent-side/types';

// What a request's environment and cwd mean on the side that runs it. The local side runs this in the server's
// process, and the runner in its own: so 'own', 'shell' and the home are the runner's there, never the server's.

/**
 * The names of this process's own sizing that a child never takes from it: the threadpool that the runner's unit and the
 * bin set (thread-budgets.ts). A node child would start every thread of it at its first pool call (#219 r1 (4)). A
 * request's own changes can still set one.
 */
export const SIDE_ONLY_ENV = ['UV_THREADPOOL_SIZE'] as const;

/** The environment a child starts from: the base without this side's own sizing, then the changes (null removes a name). */
export const agentEnvOf = (base: TAgentEnvBase | undefined, changes: TAgentEnv | undefined): NodeJS.ProcessEnv => {
  const own = process.env;
  const env: Record<string, string | undefined> =
    base === 'shell' ? { ...buildShellEnv() }
      : typeof base === 'object' ? Object.fromEntries(base.only.filter((name) => Object.hasOwn(own, name)).map((name) => [name, own[name]]))
        : { ...own };
  for (const name of SIDE_ONLY_ENV) delete env[name];
  for (const [name, value] of Object.entries(changes ?? {})) {
    if (value === null) delete env[name];
    else env[name] = value;
  }
  return env as NodeJS.ProcessEnv;
};

/** This side's home: the cwd that AGENT_HOME_CWD names, and a terminal's default. */
export const agentHomeCwd = (): string => PRISTINE_ENV.HOME || '/';

export const agentCwdOf = (cwd: string | undefined): string | undefined => (cwd === AGENT_HOME_CWD ? agentHomeCwd() : cwd);
