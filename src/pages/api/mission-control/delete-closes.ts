import type { NextApiRequest, NextApiResponse } from 'next';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { MissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHuman, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';

/**
 * `GET /api/mission-control/delete-closes?workspaceId=` (mc-receipts design §8.2): the open questions and the answers a
 * delete of the workspace closes, for the delete dialog. It reads only; the dialog never blocks the delete.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    await requireMissionHuman(req);
    const raw = req.query.workspaceId;
    const workspaceId = typeof raw === 'string' ? raw.trim() : '';
    if (!workspaceId) {
      throw new MissionControlError(400, 'invalid-request', `workspaceId is ${JSON.stringify(raw ?? null)}; it must be one workspace id`);
    }
    return res.status(200).json(getMissionControlStore().deleteCloses(workspaceId));
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
