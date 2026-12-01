import type { NextApiRequest, NextApiResponse } from 'next';
import { MissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHumanMutation, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { getMissionControlRuntime } from '@/lib/mission-control-runtime';
import { queryString } from '@/lib/mission-thread-service';

/**
 * `POST /api/mission-control/items/<id>/comments/<commentId>/resend` (ADR-0051 §4.3): the owner's "Send again" on a
 * held comment. The comment goes back to routing with a new 24 h window, and a delivery pass starts now. Idempotent:
 * a comment that is not held is answered as it is, `changed: false`. An agent reply has no delivery: 409.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    await requireMissionHumanMutation(req);
    const itemId = queryString(req.query.itemId);
    const commentId = queryString(req.query.commentId);
    if (!itemId || !commentId) throw new MissionControlError(400, 'invalid-request', 'itemId and commentId are required');
    const store = getMissionControlStore();
    if (store.thread.itemOfComment(commentId) !== itemId) throw new MissionControlError(404, 'not-found', 'comment not found');
    const result = store.thread.resendComment(commentId, Date.now());
    if (!result) throw new MissionControlError(409, 'conflict', 'an agent reply is not delivered, so it cannot be sent again');
    if (result.changed) void getMissionControlRuntime().tick().catch(() => undefined);
    return res.status(200).json(result);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
