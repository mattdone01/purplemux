import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentSide } from '@/lib/agent-side/types';

export { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
export type * from '@/lib/agent-side/types';
export { AGENT_HOME_CWD } from '@/lib/agent-side/types';

// The one agent side this server uses. It is the local side until service-user mode installs a runner (S5c), which
// calls setAgentSide when a runner connects.

const holder = globalThis as unknown as { __pmuxAgentSide?: IAgentSide | null };

export const agentSide = (): IAgentSide => holder.__pmuxAgentSide ?? LOCAL_AGENT_SIDE;

/** Puts `side` in place (null: the local side again). */
export const setAgentSide = (side: IAgentSide | null): void => {
  holder.__pmuxAgentSide = side;
};
