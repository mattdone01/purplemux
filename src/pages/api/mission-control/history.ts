import type { NextApiRequest, NextApiResponse } from 'next';
import { requireMissionHuman, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { parseMissionHistoryQuery } from '@/lib/mission-control-validation';
import { readMissionHistory } from '@/lib/mission-thread-service';

/** `GET /api/mission-control/history` (ADR-0051 §2): closed items newest first, searched and paged by cursor. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    await requireMissionHuman(req);
    return res.status(200).json(await readMissionHistory(parseMissionHistoryQuery(req.query)));
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
