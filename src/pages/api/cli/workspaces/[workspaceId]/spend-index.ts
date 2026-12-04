import type { NextApiRequest, NextApiResponse } from 'next';
import { authorizeWorkspace } from '@/lib/cli-utils';
import { loadSpendIndex, spendIndexFilesOf, spendIndexStatus } from '@/lib/spend/spend-index';
import { workspaceExists } from '@/lib/spend/spend-service';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET `[?day=YYYY-MM-DD]` — this workspace's Claude transcripts in the spend index, with their buckets (of that UTC day
 * only, when given), keyed by transcript path (token scoping, S6c: in place of a read of the index file). Read scope on
 * the workspace; a service token only on a workspace named at issue. 503 `spend-index-unavailable` while the index is not
 * loaded, failed or holds no completed pass: absent, never an empty reading.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
  if (!(await authorizeWorkspace(req, res, workspaceId, { bound: true }))) return;
  const day = typeof req.query.day === 'string' && req.query.day ? req.query.day : null;
  if (day !== null && !DAY_RE.test(day)) return res.status(400).json({ error: 'day must be YYYY-MM-DD', code: 'invalid-request' });
  if (!(await workspaceExists(workspaceId))) return res.status(404).json({ error: 'Workspace not found', code: 'not-found' });
  await loadSpendIndex(); // a process whose indexer has not started yet serves the saved index
  const files = spendIndexFilesOf(workspaceId, day);
  const status = spendIndexStatus();
  if (files === null) {
    const why = status.state === 'unavailable' ? `unavailable: ${status.error}` : `${status.state}, with no completed pass${status.error ? ` (${status.error})` : ''}`;
    return res.status(503).json({ error: `the spend index is ${why}`, code: 'spend-index-unavailable', state: status.state });
  }
  return res.status(200).json({ workspaceId, day, state: status.state, indexedThrough: status.indexedThrough, files });
};

export default handler;
