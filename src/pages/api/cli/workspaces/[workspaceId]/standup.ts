import type { NextApiRequest, NextApiResponse } from 'next';
import { authorizeOwnWorkspaceWrite } from '@/lib/cli-utils';
import { createLogger } from '@/lib/logger';
import { looksLikeServiceToken } from '@/lib/service-token';
import { resolveCliScope } from '@/lib/workspace-token';
import { getWorkspaceById } from '@/lib/workspace-store';
import { getStatusManager } from '@/lib/status-manager';
import { parseStandupReport } from '@/lib/standup';
import { readStandups } from '@/lib/standup-store';

const log = createLogger('standup');

/**
 * A service token (token scoping): its read (`standup-read`, GET) and its report (`standup-report`, POST), each a route
 * of its own in the catalogue. A report is schema-checked below like any other and logged with the service's name.
 * Returns the name, or null after a refusal.
 */
const serviceWriter = (req: NextApiRequest, res: NextApiResponse): string | null => {
  const scope = resolveCliScope(req, { response: res });
  if (scope?.type === 'service') return scope.name;
  if (!res.headersSent) res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
  return null;
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  const workspaceId = req.query.workspaceId as string;
  const header = req.headers['x-pmux-token'];
  const service = typeof header === 'string' && looksLikeServiceToken(header);
  let by: string | null = null;
  if (service) {
    by = serviceWriter(req, res);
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
    const standup = parseStandupReport(req.body, workspaceId, Date.now());
    if (!standup) {
      return res.status(400).json({
        error: 'Invalid standup report: "state" (on-track|at-risk|blocked|awaiting-human|done) and a non-empty "headline" are required',
      });
    }
    await getStatusManager().reportStandup(standup);
    if (by) log.info(`standup for ${workspaceId} reported by svc:${by}`);
    return res.status(200).json({ ok: true, standup });
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'Method not allowed' });
};

export default handler;
