import type { NextApiRequest, NextApiResponse } from 'next';
import { authorizeOwnWorkspaceWrite } from '@/lib/cli-utils';
import { createLogger } from '@/lib/logger';
import { looksLikeServiceToken } from '@/lib/service-token';
import { REFUSAL_HEADER, resolveCliScope } from '@/lib/workspace-token';
import { getWorkspaceById } from '@/lib/workspace-store';
import { getStatusManager } from '@/lib/status-manager';
import { parseStandupReport } from '@/lib/standup';
import { readStandups } from '@/lib/standup-store';

const log = createLogger('standup');

/**
 * A service token (token scoping): its read (`standup-read`, GET) and its report (`standup-report`, POST), each a route
 * of its own in the catalogue. A report goes only to a workspace named when the token was issued (ADR-0046: no caller
 * writes a foreign workspace's standup). It is schema-checked below like any other and recorded as reported by
 * `svc:<name>`. Returns the name, or null after a refusal.
 */
const serviceCaller = (req: NextApiRequest, res: NextApiResponse, workspaceId: string): string | null => {
  const scope = resolveCliScope(req, { response: res });
  if (scope?.type !== 'service') {
    if (!res.headersSent) res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    return null;
  }
  if (req.method === 'POST' && !scope.workspaces.includes(workspaceId)) {
    const listed = scope.workspaces.join(', ') || 'none';
    res.setHeader(REFUSAL_HEADER, `service token ${scope.name} may report the standup of ${listed}, not ${workspaceId}`);
    res.status(403).json({ error: `service token ${scope.name} may not report the standup of ${workspaceId}`, code: 'forbidden' });
    return null;
  }
  return scope.name;
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  const workspaceId = req.query.workspaceId as string;
  const header = req.headers['x-pmux-token'];
  const service = typeof header === 'string' && looksLikeServiceToken(header);
  let by: string | null = null;
  if (service) {
    by = serviceCaller(req, res, workspaceId);
    if (!by) return;
  } else if (!(await authorizeOwnWorkspaceWrite(req, res, workspaceId, 'The standup'))) {
    // The workspace's own report: a foreign tab, the Scrum Master included, never writes it (ADR-0014, ADR-0046).
    return;
  }
  const ws = await getWorkspaceById(workspaceId);
  if (!ws) return res.status(404).json({ error: 'Workspace not found' });

  if (req.method === 'GET') {
    const standups = await readStandups(workspaceId);
    return res.status(200).json({ latest: standups[0] ?? null, history: standups });
  }

  if (req.method === 'POST') {
    const parsed = parseStandupReport(req.body, workspaceId, Date.now());
    if (!parsed) {
      return res.status(400).json({
        error: 'Invalid standup report: "state" (on-track|at-risk|blocked|awaiting-human|done) and a non-empty "headline" are required',
      });
    }
    // The writer is stamped here, never read from the body: a tab's report carries no reportedBy.
    const standup = by ? { ...parsed, reportedBy: `svc:${by}` } : parsed;
    await getStatusManager().reportStandup(standup);
    if (by) log.info(`standup for ${workspaceId} reported by svc:${by}`);
    return res.status(200).json({ ok: true, standup });
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'Method not allowed' });
};

export default handler;
