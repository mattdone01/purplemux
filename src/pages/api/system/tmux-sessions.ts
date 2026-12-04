import type { NextApiRequest, NextApiResponse } from 'next';
import { listSessions } from '@/lib/tmux';

const handler = async (_req: NextApiRequest, res: NextApiResponse) => {
  const sessions = await listSessions();
  // null: the list is unknown; the status bar shows a dash, never 0.
  res.status(200).json({ count: sessions === null ? null : sessions.length });
};

export default handler;
