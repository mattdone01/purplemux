import type { NextApiRequest, NextApiResponse } from 'next';
import { requireItemInWorkspace, requireMissionCliRead } from '@/lib/mission-cli-access';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { queryString, serveMissionAttachment } from '@/lib/mission-thread-service';

/**
 * `GET /api/cli/mission-control/attachments/<id>?workspaceId=` (ADR-0051 §5): the file, for a tab that cannot read the
 * host path. Only an attachment that is linked into the caller's workspace, or that the workspace uploaded.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const caller = await requireMissionCliRead(req, res);
    const id = queryString(req.query.attachmentId);
    const stored = id ? getMissionControlStore().thread.attachment(id) : null;
    requireItemInWorkspace(stored, caller.workspaceId, 'attachment');
    serveMissionAttachment(res, stored);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
