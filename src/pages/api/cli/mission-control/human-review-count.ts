import type { NextApiRequest, NextApiResponse } from 'next';
import { canAccessWorkspace } from '@/lib/cli-utils';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { getWorkspaceById } from '@/lib/workspace-store';
import { resolveCliScope } from '@/lib/workspace-token';

/**
 * GET `?since=<epoch ms>[&workspaceId=WS]` — how many items carry a human review and were created at or after `since`
 * (token scoping, S6c, in place of a read of the store file). A count only: no item, question or answer.
 *
 * With `workspaceId`: read scope on that workspace. Without it, every workspace: the admin token or a service token only
 * (a count, as the fleet lists are); a tab or workspace token is refused and names its own workspace.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    // The caller first: a token off this route is refused before its input is read.
    const scope = resolveCliScope(req, { response: res });
    if (!scope) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    const rawSince = typeof req.query.since === 'string' ? req.query.since : '';
    if (!/^\d{1,16}$/.test(rawSince)) throw new MissionControlError(400, 'invalid-request', 'since is required: epoch milliseconds');
    const since = Number(rawSince);
    const workspaceId = typeof req.query.workspaceId === 'string' && req.query.workspaceId ? req.query.workspaceId : null;
    if (workspaceId === null) {
      if (scope.type !== 'admin' && scope.type !== 'service') {
        throw new MissionControlError(403, 'forbidden', `a count of every workspace needs the admin token or a service token; name workspaceId=${scope.workspaceId}`);
      }
    } else {
      if (!(await canAccessWorkspace(scope, workspaceId))) throw new MissionControlError(403, 'forbidden', 'Workspace is outside this token scope');
      if (!(await getWorkspaceById(workspaceId))) throw new MissionControlError(404, 'not-found', 'Workspace not found');
    }
    return res.status(200).json({ count: getMissionControlStore().humanReviewCount(since, workspaceId), since, workspaceId });
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
