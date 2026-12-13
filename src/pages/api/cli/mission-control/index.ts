import type { NextApiRequest, NextApiResponse } from 'next';
import { cliSnapshotEtag, readCachedCliSnapshot } from '@/lib/mission-control-broadcast';
import { getMissionOrphanedTotals, getMissionSnapshot } from '@/lib/mission-control-runtime';
import { holdsOwnerChat, servedOrphanedTotals } from '@/lib/mission-orphaned-scope';
import { defaultRoleHolderDeps, resolveRole, type TRoleResolution } from '@/lib/role-holders';
import { getWorkspaceById } from '@/lib/workspace-store';
import { canAccessWorkspace } from '@/lib/cli-utils';
import { resolveCliScope } from '@/lib/workspace-token';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore } from '@/lib/mission-control-store';
import { attachmentView } from '@/lib/mission-thread-store';
import { redactForService } from '@/lib/mission-snapshot-redact';

export const config = {
  api: {
    responseLimit: false,
  },
};

const matchesIfNoneMatch = (header: string | string[] | undefined, etag: string): boolean => {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  return raw.split(',').some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === '*' || trimmed === etag || trimmed.replace(/^W\//, '') === etag.replace(/^W\//, '');
  });
};

const parseClosedLimit = (raw: string | string[] | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new MissionControlError(400, 'invalid-request', 'closedLimit must be a non-negative integer');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new MissionControlError(400, 'invalid-request', 'closedLimit must be a non-negative integer');
  }
  return parsed;
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
    if (!workspaceId) throw new MissionControlError(400, 'invalid-request', 'workspaceId is required');
    const closedLimit = parseClosedLimit(req.query.closedLimit);
    const scope = resolveCliScope(req, { response: res });
    if (!scope) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    if (!(await canAccessWorkspace(scope, workspaceId))) throw new MissionControlError(403, 'forbidden', 'Workspace is outside this token scope');
    if (!(await getWorkspaceById(workspaceId))) throw new MissionControlError(404, 'not-found', 'Workspace not found');

    // A tab's read carries each answer attachment's host path, so the agent can read the file (ADR-0051 §5). A
    // service token reads no host path, no sign-in field and no token (token scoping).
    const service = scope.type === 'service';
    // R8c: the owner-chat holder reads the fleet's orphaned answers; every other caller, the workspace's own.
    let resolvedHolder: TRoleResolution | null | undefined;
    let orphanedKey: 'workspace' | 'fleet' = 'workspace';
    if (scope.type === 'workspace' && scope.tabId) {
      try {
        resolvedHolder = await resolveRole(await defaultRoleHolderDeps(), 'owner-chat');
        if (holdsOwnerChat(scope, resolvedHolder)) orphanedKey = 'fleet';
      } catch {
        resolvedHolder = null;
      }
    }

    const store = getMissionControlStore();
    const buildBody = async () => {
      const snapshot = closedLimit === undefined
        ? await getMissionSnapshot(workspaceId)
        : await getMissionSnapshot(workspaceId, { closedLimit });
      const files = store.thread.attachmentsOfAnswers(snapshot.answers.map((answer) => answer.id));
      const orphaned = await servedOrphanedTotals(scope, snapshot, {
        ownerChat: async () => {
          if (resolvedHolder === null) throw new Error('owner-chat role unreadable');
          return resolvedHolder ?? resolveRole(await defaultRoleHolderDeps(), 'owner-chat');
        },
        fleetTotals: () => getMissionOrphanedTotals(),
      });
      const body = {
        ...snapshot,
        ...orphaned,
        answers: snapshot.answers.map((answer) => ({
          ...answer,
          attachments: (files.get(answer.id) ?? []).map((stored) => attachmentView(stored, !service)),
        })),
        humanInboxPolicy: store.humanInboxPolicy(workspaceId),
      };
      return service ? redactForService(body) : body;
    };

    const stamp = typeof store.changeStamp === 'function' ? store.changeStamp() : null;
    if (stamp !== null) {
      const cacheKey = `${workspaceId}|svc:${service ? 1 : 0}|orph:${orphanedKey}|closed:${closedLimit ?? 'all'}`;
      const cached = await readCachedCliSnapshot(cacheKey, stamp, buildBody, {
        shouldCache: (body) => !(orphanedKey === 'fleet' && (body as { orphanedScope?: string }).orphanedScope !== 'fleet'),
      });
      res.setHeader('ETag', cached.etag);
      if (matchesIfNoneMatch(req.headers?.['if-none-match'], cached.etag)) {
        res.status(304);
        if (typeof res.end === 'function') res.end();
        return;
      }
      if (typeof res.send === 'function') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.status(200).send(cached.jsonBuffer);
      }
      return res.status(200).json(cached.payload);
    }

    const payload = await buildBody();
    const etag = cliSnapshotEtag(payload);
    res.setHeader('ETag', etag);
    if (matchesIfNoneMatch(req.headers?.['if-none-match'], etag)) {
      res.status(304);
      if (typeof res.end === 'function') res.end();
      return;
    }
    return res.status(200).json(payload);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
