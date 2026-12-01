import type { NextApiRequest, NextApiResponse } from 'next';
import { MissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHuman, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { queryString, serveMissionAttachment } from '@/lib/mission-thread-service';

/** `GET /api/mission-control/attachments/<id>` (ADR-0051 §5): the stored file, for the signed-in owner. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    await requireMissionHuman(req);
    const id = queryString(req.query.attachmentId);
    const stored = id ? getMissionControlStore().thread.attachment(id) : null;
    if (!stored) throw new MissionControlError(404, 'not-found', 'attachment not found');
    serveMissionAttachment(res, stored);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
