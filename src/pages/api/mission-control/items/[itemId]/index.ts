import type { NextApiRequest, NextApiResponse } from 'next';
import { MissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHuman, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { queryString, readMissionItemDetail } from '@/lib/mission-thread-service';

/** `GET /api/mission-control/items/<id>` (ADR-0051 §3): the item, its answers, deliveries and thread. A read changes nothing. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    await requireMissionHuman(req);
    const itemId = queryString(req.query.itemId);
    if (!itemId) throw new MissionControlError(400, 'invalid-request', 'itemId is required');
    return res.status(200).json(await readMissionItemDetail(itemId, false));
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
