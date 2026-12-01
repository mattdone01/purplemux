import type { NextApiRequest, NextApiResponse } from 'next';
import { requireMissionHumanMutation, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import {
  attachmentCreated,
  queryString,
  readAttachmentBody,
  saveMissionAttachment,
  sendAttachmentRefusal,
} from '@/lib/mission-thread-service';

export const config = {
  api: { bodyParser: false },
};

/** `POST /api/mission-control/attachments` (ADR-0051 §5): one raw file from the owner, 25 MB at most. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const { actor } = await requireMissionHumanMutation(req);
    const data = await readAttachmentBody(req);
    const stored = saveMissionAttachment(data, queryString(req.headers['x-pmux-filename']), { kind: 'owner', actor });
    return res.status(201).json(attachmentCreated(stored, false));
  } catch (error) {
    if (sendAttachmentRefusal(res, error)) return;
    sendMissionError(res, error);
  }
};

export default handler;
