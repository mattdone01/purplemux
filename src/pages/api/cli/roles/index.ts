import type { NextApiRequest, NextApiResponse } from 'next';
import { requireCaller, requireMethod } from '@/lib/lease-http';
import { answerRoleShow } from '@/lib/role-http';
import { defaultRoleHolderDeps } from '@/lib/role-holders';

/**
 * GET — who holds each role (`owner-chat`, `scrum-master`, `orchestrator` of a workspace) and the one source it was
 * read from (mc-receipts R2). `?role=` limits it to one role; `?workspaceId=` names the orchestrator's workspace
 * (default: the caller's). A role nobody holds is answered `unheld` with its reason, not refused.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (!requireMethod(req, res, 'GET')) return;
  const caller = await requireCaller(req, res);
  if (!caller) return;
  const answer = await answerRoleShow(await defaultRoleHolderDeps(), caller, req.query);
  return res.status(answer.status).json(answer.body);
};

export default handler;
