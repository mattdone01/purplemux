import type { NextApiRequest, NextApiResponse } from 'next';
import { broadcastMissionUpdate } from '@/lib/mission-control-broadcast';
import { MissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHumanMutation, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { queryString } from '@/lib/mission-thread-service';

export const config = {
  api: { bodyParser: { sizeLimit: '1kb' } },
};

/** `POST /api/mission-control/items/<id>/read` (ADR-0051 §3): the owner read the thread up to `at` (default now). */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    await requireMissionHumanMutation(req);
    const itemId = queryString(req.query.itemId);
    if (!itemId) throw new MissionControlError(400, 'invalid-request', 'itemId is required');
    const body = (req.body ?? {}) as { at?: unknown };
    const now = Date.now();
    if (body.at !== undefined && (typeof body.at !== 'number' || !Number.isSafeInteger(body.at) || body.at < 0)) {
      throw new MissionControlError(400, 'invalid-request', 'at must be an epoch-ms integer');
    }
    const store = getMissionControlStore();
    if (!store.attentionItem(itemId)) throw new MissionControlError(404, 'not-found', `attention item ${itemId} not found`);
    // A read mark is never in the future: a client clock ahead of the server would hide later replies.
    const at = Math.min(typeof body.at === 'number' ? body.at : now, now);
    const readAt = store.thread.markRead(itemId, at);
    broadcastMissionUpdate({ itemId });
    return res.status(200).json({ readAt });
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
