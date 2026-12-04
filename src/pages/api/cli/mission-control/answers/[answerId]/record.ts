import type { NextApiRequest, NextApiResponse } from 'next';
import { canAccessBoundWorkspace } from '@/lib/cli-utils';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { redactForService } from '@/lib/mission-snapshot-redact';
import { resolveCliScope } from '@/lib/workspace-token';

const ANSWER_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * GET — one answer's record, as a release check reads it (token scoping, S6c, in place of a read of the store file):
 * the actor, the request's source, options and applied revision, its item's id, answer id, title and context, the
 * auto-answer count and the item's change revisions. Never the request's free text, a sign-in field or a token.
 *
 * Read scope on the item's workspace: a tab or workspace token of it (or a grant), the admin token, or a service token
 * whose workspaces (named at issue) hold it. An answer of another workspace is refused, never served; an unknown answer is 404.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    // The caller first: a token off this route is refused before its input is read.
    const scope = resolveCliScope(req, { response: res });
    if (!scope) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    const answerId = typeof req.query.answerId === 'string' ? req.query.answerId : '';
    if (!ANSWER_ID_RE.test(answerId)) throw new MissionControlError(400, 'invalid-request', 'answerId is not an answer id');
    const record = getMissionControlStore().answerRecord(answerId);
    if (!record) throw new MissionControlError(404, 'not-found', `answer ${answerId} not found`);
    if (!(await canAccessBoundWorkspace(scope, record.workspaceId))) {
      throw new MissionControlError(403, 'forbidden', 'The answer\'s workspace is outside this token scope');
    }
    return res.status(200).json(scope.type === 'service' ? redactForService(record) : record);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
