import type { NextApiRequest, NextApiResponse } from 'next';
import { requireCaller } from '@/lib/lease-http';
import { sendWatchError } from '@/lib/watch-http';
import { getWatchManager } from '@/lib/watch-manager';

/** GET — every watch on the host, read only (W1): the admin and the Scrum Master; any other caller 403 forbidden. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const caller = await requireCaller(req, res);
  if (!caller) return;
  try {
    return res.status(200).json(await (await getWatchManager()).hostList(caller));
  } catch (err) {
    return sendWatchError(res, err);
  }
};

export default handler;
