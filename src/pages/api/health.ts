import type { NextApiRequest, NextApiResponse } from 'next';
import { agentSideHealth } from '@/lib/agent-side/health';
import pkg from '../../../package.json';

// 503 keeps `app`: lock.ts reads only `app` to tell a running purplemux from another process (S5f).
const handler = (_req: NextApiRequest, res: NextApiResponse) => {
  const health = agentSideHealth();
  if (health.ok) {
    res.json({ app: 'purplemux', version: pkg.version });
    return;
  }
  res.status(503).json({ app: 'purplemux', version: pkg.version, agentSide: 'down', code: health.code });
};

export default handler;
