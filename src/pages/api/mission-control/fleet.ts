import type { NextApiRequest, NextApiResponse } from 'next';
import { requireMissionHuman, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getFleetCostService } from '@/lib/fleet-cost/fleet-cost-service';

/** A Retry may ask for a read now, at most this often; the poller reads every 2 min anyway. */
export const FLEET_RETRY_MIN_MS = 30_000;

const g = globalThis as unknown as { __ptFleetRetryAt?: number };

/** `GET /api/mission-control/fleet[?refresh=1]`: the fleet & cost view (MC-2). Read only. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  try {
    await requireMissionHuman(req);
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const service = getFleetCostService();
    const now = Date.now();
    if (req.query.refresh === '1' && now - (g.__ptFleetRetryAt ?? 0) >= FLEET_RETRY_MIN_MS) {
      g.__ptFleetRetryAt = now;
      await service.refresh();
    }
    return res.status(200).json(await service.view());
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
