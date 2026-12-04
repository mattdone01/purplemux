import type { NextApiRequest, NextApiResponse } from 'next';
import { isMissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHuman, requireMissionSameOrigin } from '@/lib/mission-control-http';
import {
  SERVICE_ROUTES,
  SERVICE_ROUTE_IDS,
  ServiceTokenError,
  issueServiceToken,
  listServiceTokens,
  revokeServiceToken,
} from '@/lib/service-token';
import { resolveCliScope } from '@/lib/workspace-token';
import { getWorkspaceById } from '@/lib/workspace-store';

const STATUS: Record<ServiceTokenError['code'], number> = {
  'service-token-invalid': 400,
  'service-token-exists': 409,
  'service-token-not-found': 404,
};

/**
 * Who issues, lists and revokes service tokens: the admin token, or a web session from this server's origin. A tab,
 * workspace or service token is refused.
 */
const issuer = async (req: NextApiRequest, res: NextApiResponse): Promise<string | null> => {
  const scope = req.headers['x-pmux-token'] ? resolveCliScope(req, { response: res }) : null;
  if (scope?.type === 'admin') return 'admin';
  if (scope) {
    res.status(403).json({ error: 'service tokens are managed by the admin token or a web session, not by a tab, workspace or service token', code: 'forbidden' });
    return null;
  }
  try {
    const subject = await requireMissionHuman(req);
    if (req.method !== 'GET') requireMissionSameOrigin(req);
    return `web:${subject}`;
  } catch (err) {
    const status = isMissionControlError(err) ? err.status : 403;
    res.status(status).json({ error: err instanceof Error ? err.message : 'Forbidden', code: 'forbidden' });
    return null;
  }
};

const bodyOf = (req: NextApiRequest): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};

/** The listed ids that name no workspace; the id grammar itself is checked by `issueServiceToken`. */
const unknownWorkspaces = async (raw: unknown): Promise<string[]> => {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const ids = [...new Set(list.map((item) => String(item).trim()).filter(Boolean))];
  const found = await Promise.all(ids.map(async (id) => ((await getWorkspaceById(id)) ? null : id)));
  return found.filter((id): id is string => id !== null);
};

/**
 * GET — every service token without its hash, and the routes a token can be given.
 * POST `{ name, routes, workspaces?, replace? }` — issue one; the answer carries the token once, and nothing keeps it.
 * `workspaces` names the standups a `standup-report` token reports: required with that route, and each must exist.
 * DELETE `?name=` — revoke one.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (!['GET', 'POST', 'DELETE'].includes(req.method ?? '')) {
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const by = await issuer(req, res);
  if (!by) return;
  try {
    if (req.method === 'GET') {
      const routes = SERVICE_ROUTE_IDS.map((id) => ({ id, method: SERVICE_ROUTES[id].method, summary: SERVICE_ROUTES[id].summary }));
      return res.status(200).json({ tokens: listServiceTokens(), routes });
    }
    if (req.method === 'POST') {
      const body = bodyOf(req);
      const unknown = await unknownWorkspaces(body.workspaces);
      if (unknown.length) {
        return res.status(400).json({ error: `no workspace ${unknown.join(', ')}`, code: 'service-token-invalid' });
      }
      const { token, record } = issueServiceToken({
        name: typeof body.name === 'string' ? body.name : '',
        routes: body.routes,
        workspaces: body.workspaces,
        replace: body.replace === true,
        createdBy: by,
      });
      const { hash: _hash, ...view } = record;
      return res.status(200).json({ token, record: view });
    }
    const name = typeof req.query.name === 'string' ? req.query.name : '';
    const { hash: _hash, ...view } = revokeServiceToken(name, by);
    return res.status(200).json({ record: view });
  } catch (err) {
    if (err instanceof ServiceTokenError) return res.status(STATUS[err.code]).json({ error: err.message, code: err.code });
    return res.status(500).json({ error: err instanceof Error ? err.message : 'service token store failed', code: 'service-token-store' });
  }
};

export default handler;
