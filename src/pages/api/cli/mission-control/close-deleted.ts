import type { NextApiRequest, NextApiResponse } from 'next';
import { resolveCaller } from '@/lib/caller';
import { createLogger } from '@/lib/logger';
import { answerCloseDeleted, answerCloseDeletedList, type ICloseDeletedDeps } from '@/lib/mission-close-deleted-http';
import { setMissionHeaders, sendMissionError } from '@/lib/mission-control-http';
import { MissionControlError } from '@/lib/mission-control-errors';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { defaultRoleHolderDeps, resolveRole } from '@/lib/role-holders';
import { readWorkspaceDeletionsStrict, recordWorkspaceDeletion } from '@/lib/workspace-deletions';
import { readListedWorkspaceIds } from '@/lib/mission-receivers';

const log = createLogger('mission-close-deleted');

/** The route's real deps, exported for the C1 test (R8 review r2, L2): a missing workspaces.json answers 503. */
export const closeDeletedDeps = (): ICloseDeletedDeps => ({
  now: () => Date.now(),
  store: getMissionControlStore,
  ownerChat: async () => resolveRole(await defaultRoleHolderDeps(), 'owner-chat'),
  listedWorkspaceIds: readListedWorkspaceIds,
  deletions: readWorkspaceDeletionsStrict,
  recordDeletion: recordWorkspaceDeletion,
  lastKnownName: (workspaceId) => {
    const name = getMissionControlStore().snapshot([], workspaceId).workspaces.find((view) => view.workspaceId === workspaceId)?.name;
    return name && name !== workspaceId ? name : null;
  },
});

/**
 * `GET /api/cli/mission-control/close-deleted?workspaceId=WS` (`--list`, writes nothing) and `POST {workspaceId, record,
 * itemIds?}` (`--record`): a deleted workspace's open items (mc-receipts §8.2). The owner-chat holder or the admin only.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const caller = await resolveCaller(req, res);
    if (!caller) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    const answer = req.method === 'GET'
      ? await answerCloseDeletedList(closeDeletedDeps(), caller, { workspaceId: req.query.workspaceId })
      : await answerCloseDeleted(closeDeletedDeps(), caller, (req.body ?? {}) as Record<string, unknown>);
    if (req.method === 'POST' && answer.status === 200) log.info({ caller: caller.admin ? 'admin' : caller.tabId, ...answer.body }, 'mission close-deleted');
    return res.status(answer.status).json(answer.body);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
