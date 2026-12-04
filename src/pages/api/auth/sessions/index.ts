import type { NextApiRequest, NextApiResponse } from 'next';
import { getAuthSessionStore } from '@/lib/auth-session-store';
import { requireHumanSession, signedInDevice } from '@/lib/auth-sessions-http';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const { session } = await requireHumanSession(req);
    const devices = getAuthSessionStore().listActive().map((row) => signedInDevice(row, session));
    return res.status(200).json({ devices });
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
