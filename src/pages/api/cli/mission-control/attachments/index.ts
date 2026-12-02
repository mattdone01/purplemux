import type { NextApiRequest, NextApiResponse } from 'next';
import { requireMissionCliWrite } from '@/lib/mission-cli-access';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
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

/** `POST /api/cli/mission-control/attachments?workspaceId=` (ADR-0051 §5): one raw file from an agent of the workspace. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const caller = requireMissionCliWrite(req, res);
    const data = await readAttachmentBody(req);
    const stored = saveMissionAttachment(data, queryString(req.headers['x-pmux-filename']),
      { kind: 'agent', actor: caller.actor, workspaceId: caller.workspaceId });
    return res.status(201).json(attachmentCreated(stored, true));
  } catch (error) {
    if (sendAttachmentRefusal(res, error)) return;
    sendMissionError(res, error);
  }
};

export default handler;
