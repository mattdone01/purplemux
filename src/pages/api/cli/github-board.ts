import type { NextApiRequest, NextApiResponse } from 'next';
import { getGithubBoardService } from '@/lib/github-board/service';
import { requireCaller, requireMethod } from '@/lib/lease-http';

/** The GitHub board (MC-1) for any CLI token: the same body as GET /api/mission-control/github-board. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (!requireMethod(req, res, 'GET')) return;
  if (!(await requireCaller(req, res))) return;
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { service, loaded } = getGithubBoardService();
    await loaded;
    return res.status(200).json(await service.board());
  } catch (err) {
    return res.status(503).json({ error: `GitHub board unavailable: ${err instanceof Error ? err.message : String(err)}`, code: 'board-unavailable' });
  }
};

export default handler;
