import type { NextApiRequest, NextApiResponse } from 'next';
import { clearCookieHeader } from '@/lib/auth';
import { getAuthSessionStore } from '@/lib/auth-session-store';
import { requireHumanSession } from '@/lib/auth-sessions-http';
import { requireMissionSameOrigin, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';

const SESSION_ID_PATTERN = /^[0-9a-f]{32}$/;

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const { session, client } = await requireHumanSession(req);
    requireMissionSameOrigin(req);
    const id = (req.body as { id?: unknown } | undefined)?.id;
    if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) {
      return res.status(400).json({ error: 'id is required', code: 'invalid-request' });
    }
    const store = getAuthSessionStore();
    const target = store.sessionById(id);
    if (!target) return res.status(404).json({ error: 'No such session', code: 'not-found' });
    const revoked = store.revokeChain(target.jti, 'owner', client);
    const self = target.rootJti === session.rootJti;
    if (self) res.setHeader('Set-Cookie', clearCookieHeader());
    return res.status(200).json({ revoked, self });
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
