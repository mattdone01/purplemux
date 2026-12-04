import { authorizeHumanMutation } from '@/lib/human-mutation';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { IWorkspaceDeleteRequest } from '@/types/mission-control';
import {
  WorkspaceStoreUnreadableError,
  deleteWorkspace,
  renameWorkspace,
  setWorkspaceGroup,
  updateWorkspaceOrchestration,
} from '@/lib/workspace-store';
import { applyDirectoriesPatch } from '@/lib/workspace-patch';
import { parseOrchestrationPatch } from '@/lib/orchestration';
import { parseOrchestrationPrecondition } from '@/lib/orchestration-contract';
import { sendOrchestrationError } from '@/lib/orchestration-http';
import { RemoteHostError } from '@/lib/remote-host';
import { remoteHostUnreachableBody } from '@/lib/cli-error';

// mc-receipts R2b r1, finding 2: only the delete dialog's explicit `closeMissionWork: true` closes Mission Control work.
// A refusal names what it measured beside what it expected.
const parseCloseMissionWork = (body: unknown): { value: boolean } | { error: string } => {
  if (body === undefined || body === null || body === '') return { value: false };
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { error: `the DELETE body must be a JSON object, got ${Array.isArray(body) ? 'an array' : typeof body}` };
  }
  const value = (body as IWorkspaceDeleteRequest).closeMissionWork;
  if (value === undefined || typeof value === 'boolean') return { value: value === true };
  return { error: `closeMissionWork must be true or false, got ${JSON.stringify(value)}` };
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(req.method ?? '') && !(await authorizeHumanMutation(req, res))) return;
  const workspaceId = req.query.workspaceId as string;

  if (req.method === 'DELETE') {
    const closeMissionWork = parseCloseMissionWork(req.body);
    if ('error' in closeMissionWork) return res.status(400).json({ error: closeMissionWork.error, code: 'invalid-body' });
    let found: boolean;
    try {
      found = await deleteWorkspace(workspaceId, { closeMissionWork: closeMissionWork.value });
    } catch (err) {
      if (err instanceof RemoteHostError) return res.status(503).json(remoteHostUnreachableBody(err));
      // G3 r1 #2: a store that cannot be read is never rewritten; the delete is refused, nothing changed.
      if (err instanceof WorkspaceStoreUnreadableError) return res.status(503).json({ error: err.message, code: err.code });
      throw err;
    }
    if (!found) {
      return res.status(404).json({ error: 'Workspace not found' });
    }
    return res.status(204).end();
  }

  if (req.method === 'PATCH') {
    const { name, groupId, orchestration, directories } = req.body ?? {};

    if (orchestration !== undefined) {
      if (name !== undefined || groupId !== undefined || directories !== undefined) return res.status(400).json({ error: 'Change orchestration separately from other workspace fields' });
      try {
        const patch = parseOrchestrationPatch(orchestration);
        if (!patch) {
          return res.status(400).json({ error: 'Invalid orchestration settings' });
        }
        const ws = await updateWorkspaceOrchestration(workspaceId, patch, { ...parseOrchestrationPrecondition(req.body), actor: { kind: 'human' } });
        if (!ws) return res.status(404).json({ error: 'Workspace not found' });
        return res.status(200).json(ws);
      } catch (error) { return sendOrchestrationError(res, error); }
    }

    if (directories !== undefined) {
      const result = await applyDirectoriesPatch(workspaceId, directories);
      if (result.status !== 200) {
        return res.status(result.status).json({ error: result.error });
      }
      if (name === undefined && groupId === undefined && orchestration === undefined) {
        return res.status(200).json(result.workspace);
      }
    }

    if (groupId !== undefined) {
      const next = groupId === null ? null : typeof groupId === 'string' ? groupId : undefined;
      if (next === undefined) {
        return res.status(400).json({ error: 'Invalid groupId' });
      }
      const ok = await setWorkspaceGroup(workspaceId, next);
      if (!ok) return res.status(404).json({ error: 'Workspace not found' });
      if (name === undefined) return res.status(200).json({ ok: true });
    }

    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'name field required' });
      }
      const ws = await renameWorkspace(workspaceId, name.trim());
      if (!ws) {
        return res.status(404).json({ error: 'Workspace not found' });
      }
      return res.status(200).json(ws);
    }

    return res.status(400).json({ error: 'name, groupId, orchestration, or directories required' });
  }

  res.setHeader('Allow', 'DELETE, PATCH');
  return res.status(405).json({ error: 'Method not allowed' });
};

export default handler;
