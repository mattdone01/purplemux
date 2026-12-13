import type { NextApiRequest, NextApiResponse } from 'next';
import { readCachedOwnerSnapshot } from '@/lib/mission-control-broadcast';
import { getMissionOwnerSnapshot } from '@/lib/mission-control-runtime';
import { requireMissionHuman, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';

const matchesIfNoneMatch = (header: string | string[] | undefined, etag: string): boolean => {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  return raw.split(',').some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === '*' || trimmed === etag || trimmed.replace(/^W\//, '') === etag.replace(/^W\//, '');
  });
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    await requireMissionHuman(req);
    const { snapshot, etag } = await readCachedOwnerSnapshot(() => getMissionOwnerSnapshot());
    res.setHeader('ETag', etag);
    if (matchesIfNoneMatch(req.headers?.['if-none-match'], etag)) {
      res.status(304);
      if (typeof res.end === 'function') res.end();
      return;
    }
    return res.status(200).json(snapshot);
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
