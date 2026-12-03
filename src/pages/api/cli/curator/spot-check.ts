import type { NextApiRequest, NextApiResponse } from 'next';
import { labelTaskOf, sendCuratorError } from '@/lib/curator-http';
import { commitSpotCheck, draftSpotCheck, readSpotCheck } from '@/lib/curator-service';
import { openSpotCheckItem, spotCheckOpenDeps, SpotCheckRunRefusal } from '@/lib/curator-spot-check-open';
import { requireCaller } from '@/lib/lease-http';
import { sendMissionError } from '@/lib/mission-control-http';
import { MissionControlError } from '@/lib/mission-control-errors';

/**
 * POST { task, workspaceId } drafts a task's spot-check item (AC 6) and writes nothing; the caller posts the question
 * as its own Mission Control event, then POST { task, workspaceId, commit: itemId } records the number map once the
 * item exists. POST { task, workspaceId, open: true[, runId] } does all three as the server (review G1 r1, finding 5):
 * the item opens under the server's own event prefix, which the owner gate exempts and no tab can post. Admin, or a
 * tab of that workspace. GET ?task= reads the answer.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed', code: 'method-not-allowed' });
  }
  const caller = await requireCaller(req, res);
  if (!caller) return;
  const task = labelTaskOf(req, res);
  if (!task) return;
  try {
    if (req.method === 'GET') return res.status(200).json(await readSpotCheck(task));
    const { workspaceId, commit, open, runId } = (req.body ?? {}) as { workspaceId?: unknown; commit?: unknown; open?: unknown; runId?: unknown };
    if (typeof workspaceId !== 'string' || !/^ws-[A-Za-z0-9_-]+$/.test(workspaceId)) {
      return res.status(400).json({ error: 'workspaceId is required', code: 'curator-workspace-invalid' });
    }
    if (!caller.admin && caller.workspaceId !== workspaceId) {
      return res.status(403).json({ error: 'a tab drafts the spot check for its own workspace only', code: 'forbidden' });
    }
    if (open === true) {
      if (runId !== undefined && typeof runId !== 'string') {
        return res.status(400).json({ error: 'runId must be a string', code: 'curator-run-invalid' });
      }
      return res.status(200).json(await openSpotCheckItem(await spotCheckOpenDeps(), task, workspaceId, runId));
    }
    if (typeof commit === 'string') return res.status(200).json(await commitSpotCheck(task, workspaceId, commit));
    return res.status(200).json(await draftSpotCheck(task, workspaceId, Date.now()));
  } catch (err) {
    if (err instanceof SpotCheckRunRefusal) return res.status(409).json({ error: err.message, code: 'curator-refused' });
    if (err instanceof MissionControlError) return sendMissionError(res, err);
    return sendCuratorError(res, err);
  }
};

export default handler;
