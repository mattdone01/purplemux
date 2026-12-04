import { agentSide } from '@/lib/agent-side';
import type { IAgentSide } from '@/lib/agent-side/types';
import { agentUser } from '@/lib/homes';

// The agent side's part of GET /api/health (S5f consult ruling, item 7). In service-user mode a server with no live
// runner is not healthy: the deploy's 90 s health gate needs a 200, so it rolls back. Single-user mode never reads the
// agent side, and health stays as it was.

export type TAgentSideHealth = { ok: true } | { ok: false; code: 'ENOAGENTSIDE' | 'ERUNNERDOWN' };

type TEnv = Readonly<Record<string, string | undefined>>;

/**
 * Reads `isLive()` on the side in the globalThis holder, so the route and the server read the same object whatever
 * module copy each one holds. A field read, never a call through the side.
 */
export const agentSideHealth = (env: TEnv = process.env, side: () => IAgentSide = agentSide): TAgentSideHealth => {
  if (!agentUser(env)) return { ok: true };
  const current = side();
  if (current.isLive()) return { ok: true };
  return { ok: false, code: current.kind === 'none' ? 'ENOAGENTSIDE' : 'ERUNNERDOWN' };
};
