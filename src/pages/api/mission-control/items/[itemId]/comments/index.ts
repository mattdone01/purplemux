import type { NextApiRequest, NextApiResponse } from 'next';
import { broadcastMissionUpdate } from '@/lib/mission-control-broadcast';
import { MissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHumanMutation, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { parseMissionComment } from '@/lib/mission-control-validation';
import { getMissionControlRuntime } from '@/lib/mission-control-runtime';
import { queryString } from '@/lib/mission-thread-service';

export const config = {
  api: { bodyParser: { sizeLimit: '64kb' } },
};

/**
 * `POST /api/mission-control/items/<id>/comments` (ADR-0051 §4): the owner's reply on an item in any state. Idempotent
 * per `submissionId`. The runtime worker delivers it; a pass starts now so the agent does not wait for the next tick.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const { actor } = await requireMissionHumanMutation(req);
    const itemId = queryString(req.query.itemId);
    if (!itemId) throw new MissionControlError(400, 'invalid-request', 'itemId is required');
    const result = getMissionControlStore().addComment(itemId, parseMissionComment(req.body), 'owner', actor);
    if (!result.replayed) {
      broadcastMissionUpdate({ itemId });
      void getMissionControlRuntime().tick().catch(() => undefined);
    }
    return res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
