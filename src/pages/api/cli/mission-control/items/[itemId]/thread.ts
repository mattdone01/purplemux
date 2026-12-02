import type { NextApiRequest, NextApiResponse } from 'next';
import { requireItemInWorkspace, requireMissionCliRead } from '@/lib/mission-cli-access';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { queryString, readMissionItemDetail, resolveMissionItemId } from '@/lib/mission-thread-service';

/**
 * `GET /api/cli/mission-control/items/<itemOrCommentId>/thread?workspaceId=` (ADR-0051 §4): the item, its answers and
 * its whole thread, each attachment with its host path. A comment id resolves to its item.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const caller = await requireMissionCliRead(req, res);
    const itemId = resolveMissionItemId(queryString(req.query.itemId) ?? '');
    requireItemInWorkspace(itemId ? getMissionControlStore().attentionItem(itemId) : null, caller.workspaceId, 'attention item');
    return res.status(200).json(await readMissionItemDetail(itemId as string, true));
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
