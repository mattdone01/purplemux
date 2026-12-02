import type { NextApiRequest, NextApiResponse } from 'next';
import { canAccessWorkspace, isOwnWorkspace } from '@/lib/cli-utils';
import { MissionControlError } from '@/lib/mission-control-errors';
import { resolveCliScope, type TCliScope } from '@/lib/workspace-token';

/**
 * The CLI routes of the answers thread (ADR-0051 §4-§6). A read needs workspace read access (a grant counts); a write
 * needs the caller's own workspace token, as every producer write does (ADR-0014).
 */

export interface IMissionCliCaller {
  scope: TCliScope;
  workspaceId: string;
  /** `<workspaceId>/<tabId>`, or `<workspaceId>/workspace` for a token that names no tab. */
  actor: string;
}

export const requireMissionCliRead = async (req: NextApiRequest, res: NextApiResponse): Promise<IMissionCliCaller> => {
  const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
  if (!workspaceId) throw new MissionControlError(400, 'invalid-request', 'workspaceId is required');
  const scope = resolveCliScope(req, { response: res });
  if (!scope) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
  if (!(await canAccessWorkspace(scope, workspaceId))) throw new MissionControlError(403, 'forbidden', 'Workspace is outside this token scope');
  return { scope, workspaceId, actor: actorOf(scope, workspaceId) };
};

export const requireMissionCliWrite = (req: NextApiRequest, res: NextApiResponse): IMissionCliCaller => {
  const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
  if (!workspaceId) throw new MissionControlError(400, 'invalid-request', 'workspaceId is required');
  const scope = resolveCliScope(req, { response: res });
  if (!scope) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
  if (!isOwnWorkspace(scope, workspaceId)) throw new MissionControlError(403, 'forbidden', 'only a token of this workspace may write here');
  return { scope, workspaceId, actor: actorOf(scope, workspaceId) };
};

const actorOf = (scope: TCliScope, workspaceId: string): string =>
  scope.type === 'workspace' && scope.tabId ? `${workspaceId}/${scope.tabId}` : `${workspaceId}/workspace`;

/** An item outside the caller's workspace reads as absent: its existence is not the caller's to learn. */
export function requireItemInWorkspace<T extends { workspaceId: string | null }>(
  item: T | null,
  workspaceId: string,
  label: string,
): asserts item is T {
  if (!item || item.workspaceId !== workspaceId) throw new MissionControlError(404, 'not-found', `${label} not found`);
}
