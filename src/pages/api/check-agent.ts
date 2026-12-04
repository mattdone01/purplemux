import type { NextApiRequest, NextApiResponse } from 'next';
import { getSessionPanePid, sessionPresence } from '@/lib/tmux';
import { sessionHostOf } from '@/lib/session-host';
import { readChildPids } from '@/lib/process-utils';
import { listProviders } from '@/lib/providers';
import { READ_FAILED } from '@/lib/timeline-read-failure';

// S5b2-2d: what the server could not read is unknown, never "not running" and never "no session": a client that read
// either would act on a running session (#188 r1 (1), r2 (1)).
const UNKNOWN = { error: READ_FAILED, code: 'unreadable' } as const;

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const session = req.query.session as string | undefined;
  if (!session) {
    return res.status(400).json({ error: 'session parameter required' });
  }

  const checkedAt = Date.now();

  const presence = await sessionPresence(session);
  if (presence === 'unknown') return res.status(503).json(UNKNOWN);
  if (presence === 'absent') {
    return res.status(200).json({ running: false, checkedAt, sessionId: null });
  }

  const panePid = await getSessionPanePid(session);
  if (!panePid) {
    // A session on another host has no pid here by design. A session of this host that is there has one: not read.
    if (!await sessionHostOf(session)) return res.status(503).json(UNKNOWN);
    return res.status(200).json({ running: false, checkedAt, sessionId: null });
  }

  const childPids = await readChildPids(panePid);
  if (!childPids) return res.status(503).json(UNKNOWN);

  // An agent known to run answers, whatever the others say. Without one, a single unknown makes the pane unknown.
  let unknown = false;
  for (const provider of listProviders()) {
    const state = await provider.agentRunState(panePid, childPids);
    if (state === 'unknown') unknown = true;
    if (state !== 'running') continue;

    const info = await provider.detectActiveSession(panePid, childPids);
    if (info.status === 'unknown') return res.status(503).json(UNKNOWN);
    // The session is named and its transcript could not be read: "not resumable" would start a new one over it.
    if (info.unread !== undefined) return res.status(503).json({ error: READ_FAILED, code: info.unread });
    return res.status(200).json({
      running: true,
      checkedAt,
      sessionId: info.sessionId,
      resumable: !!info.jsonlPath,
      providerId: provider.id,
      providerDisplayName: provider.displayName,
      providerPanelType: provider.panelType,
    });
  }

  if (unknown) return res.status(503).json(UNKNOWN);
  return res.status(200).json({ running: false, checkedAt, sessionId: null });
};

export default handler;
