import type { NextApiRequest, NextApiResponse } from 'next';
import { FleetConfigError } from '@/lib/fleet-config-store';
import { getGithubBoardService } from '@/lib/github-board/service';
import { changeWatchedRepos } from '@/lib/github-board/watch';
import type { TWatchAction } from '@/lib/github-board/watch';
import { MissionControlError } from '@/lib/mission-control-errors';
import { requireMissionHuman, requireMissionHumanMutation, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { createLogger } from '@/lib/logger';

const log = createLogger('github-board');

const ACTIONS: readonly TWatchAction[] = ['add', 'remove'];

/** The GitHub board (MC-1) for the signed-in human: GET reads it; POST adds or removes a watched repository. */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  try {
    await requireMissionHuman(req);
    const { service, loaded } = getGithubBoardService();
    if (req.method === 'GET') {
      await loaded;
      return res.status(200).json(await service.board());
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const { actor } = await requireMissionHumanMutation(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const action = body.action;
    if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) throw new MissionControlError(400, 'invalid-request', 'action: expected add or remove');
    if (typeof body.repo !== 'string' || !body.repo.trim() || body.repo.length > 300) throw new MissionControlError(400, 'invalid-request', 'repo: expected owner/name');
    const expected = body.expectedVersion;
    if (expected !== undefined && (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0)) {
      throw new MissionControlError(400, 'invalid-request', 'expectedVersion: expected a whole number');
    }
    try {
      const result = await changeWatchedRepos({ action: action as TWatchAction, repo: body.repo, ...(expected !== undefined ? { expectedVersion: expected } : {}) }, actor, Date.now());
      if (result.changed) service.readAgain().catch((err) => log.warn(`GitHub board read after a watch change failed: ${err instanceof Error ? err.message : err}`));
    } catch (err) {
      if (err instanceof FleetConfigError) {
        throw new MissionControlError(err.code === 'config-version-conflict' ? 409 : 400, err.code === 'config-version-conflict' ? 'conflict' : 'invalid-request', err.message);
      }
      throw err;
    }
    await loaded;
    return res.status(200).json(await service.board());
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
