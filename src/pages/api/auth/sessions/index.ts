import type { NextApiRequest, NextApiResponse } from 'next';
import { getAuthSessionStore, keyFingerprint } from '@/lib/auth-session-store';
import { KEY_CHANGES_SHOWN, RECENT_AUTH_EVENTS, authEventView, requireHumanSession, signedInDevice } from '@/lib/auth-sessions-http';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { authSessionSecret } from '@/lib/auth-secret-holder';

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const { session } = await requireHumanSession(req);
    const store = getAuthSessionStore();
    const devices = store.listActive().map((row) => signedInDevice(row, session));
    const events = store.recentEvents(RECENT_AUTH_EVENTS).map(authEventView);
    // The fingerprint of the session key, never the key, and only to a signed-in owner web session (cookie only).
    const secret = authSessionSecret();
    const key = { fingerprint: secret ? keyFingerprint(secret) : null, changes: store.keyChanges(KEY_CHANGES_SHOWN) };
    return res.status(200).json({ devices, events, key });
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
