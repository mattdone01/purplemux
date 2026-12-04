import type { NextApiRequest, NextApiResponse } from 'next';
import { authorizeWorkspace } from '@/lib/cli-utils';
import { readSessionTabs } from '@/lib/spend/session-tabs-store';
import { workspaceExists } from '@/lib/spend/spend-service';

/**
 * GET — this workspace's session-to-tab bindings, keyed `<provider>:<sessionId>` (token scoping, S6c: in place of a read
 * of the bindings file). Read scope on the workspace; a service token only on a workspace named at issue. A binding of another workspace is never served; a file that
 * does not read is 503 `session-bindings-unavailable`, never an empty list.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
  if (!(await authorizeWorkspace(req, res, workspaceId, { bound: true }))) return;
  if (!(await workspaceExists(workspaceId))) return res.status(404).json({ error: 'Workspace not found', code: 'not-found' });
  let all: Awaited<ReturnType<typeof readSessionTabs>>;
  try {
    all = await readSessionTabs();
  } catch (err) {
    // A malformed file is never read as empty: absent, with its reason.
    return res.status(503).json({ error: `the session bindings did not read: ${err instanceof Error ? err.message : err}`, code: 'session-bindings-unavailable' });
  }
  const bindings = Object.fromEntries(Object.entries(all).filter(([, binding]) => binding.workspaceId === workspaceId));
  return res.status(200).json({ workspaceId, bindings });
};

export default handler;
