import { REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';
import type { IAgentSide } from '@/lib/agent-side/types';

export type * from '@/lib/agent-side/types';
export { AGENT_HOME_CWD } from '@/lib/agent-side/types';
export { AGENT_SIDE_DOWN_CODES, isAgentSideDown, REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';

// The one agent side this server uses (S5d consult ruling (A)). The server's own code never imports the local side, so
// no build of it holds a spawn site: in single-user mode agent-side/boot.ts loads the local side at run time, and in
// service-user mode the runner side serves. Until one is installed, every call refuses (ENOAGENTSIDE).

const holder = globalThis as unknown as { __pmuxAgentSide?: IAgentSide | null };

export const agentSide = (): IAgentSide => holder.__pmuxAgentSide ?? REFUSING_AGENT_SIDE;

/** Puts `side` in place; null puts the refusing side back. Only agent-side/boot.ts calls it (a site lock). */
export const setAgentSide = (side: IAgentSide | null): void => {
  holder.__pmuxAgentSide = side;
};
