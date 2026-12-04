import type { NextApiRequest, NextApiResponse } from 'next';
import { getMissionSnapshot } from '@/lib/mission-control-runtime';
import { getWorkspaceById } from '@/lib/workspace-store';
import { canAccessWorkspace } from '@/lib/cli-utils';
import { resolveCliScope } from '@/lib/workspace-token';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { attachmentView } from '@/lib/mission-thread-store';
import { redactForService } from '@/lib/mission-snapshot-redact';

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
    if (!workspaceId) throw new MissionControlError(400, 'invalid-request', 'workspaceId is required');
    const scope = resolveCliScope(req, { response: res });
    if (!scope) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    if (!(await canAccessWorkspace(scope, workspaceId))) throw new MissionControlError(403, 'forbidden', 'Workspace is outside this token scope');
    if (!(await getWorkspaceById(workspaceId))) throw new MissionControlError(404, 'not-found', 'Workspace not found');
    const snapshot = await getMissionSnapshot(workspaceId);
    // A tab's read carries each answer attachment's host path, so the agent can read the file (ADR-0051 §5). A
    // service token reads no host path, no sign-in field and no token (token scoping, ruling Q1).
    const service = scope.type === 'service';
    const files = getMissionControlStore().thread.attachmentsOfAnswers(snapshot.answers.map((answer) => answer.id));
    const body = {
      ...snapshot,
      answers: snapshot.answers.map((answer) => ({
        ...answer,
        attachments: (files.get(answer.id) ?? []).map((stored) => attachmentView(stored, !service)),
      })),
      humanInboxPolicy: getMissionControlStore().humanInboxPolicy(workspaceId),
    };
    return res.status(200).json(service ? redactForService(body) : body);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
