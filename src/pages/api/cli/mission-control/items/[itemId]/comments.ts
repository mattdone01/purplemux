import type { NextApiRequest, NextApiResponse } from 'next';
import { requireItemInWorkspace, requireMissionCliWrite } from '@/lib/mission-cli-access';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { parseMissionComment } from '@/lib/mission-control-validation';
import { queryString, resolveMissionItemId } from '@/lib/mission-thread-service';

export const config = {
  api: { bodyParser: { sizeLimit: '64kb' } },
};

/**
 * `POST /api/cli/mission-control/items/<id>/comments?workspaceId=` (ADR-0051 §4): an agent's reply. It is not delivered
 * to a tab; it marks the item unread for the owner. Idempotent per `submissionId`.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const caller = requireMissionCliWrite(req, res);
    const store = getMissionControlStore();
    const itemId = resolveMissionItemId(queryString(req.query.itemId) ?? '');
    requireItemInWorkspace(itemId ? store.attentionItem(itemId) : null, caller.workspaceId, 'attention item');
    const result = store.addComment(itemId as string, parseMissionComment(req.body), 'agent', caller.actor);
    return res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
