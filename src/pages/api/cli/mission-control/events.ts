import type { NextApiRequest, NextApiResponse } from 'next';
import { resolveCaller } from '@/lib/caller';
import { FOREIGN_MUTATION_HINT } from '@/lib/cli-error';
import { isOwnWorkspace } from '@/lib/cli-utils';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { applyMissionEventBatch } from '@/lib/mission-control-events';
import type { IMissionItemOpener } from '@/lib/mission-control-store';
import { createLogger } from '@/lib/logger';
import { checkSignInBatch } from '@/lib/service-sign-in-events';

const log = createLogger('mission-events');

export const config = {
  api: { bodyParser: { sizeLimit: '64kb' } },
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
    if (!workspaceId) throw new MissionControlError(400, 'invalid-request', 'workspaceId is required');
    const caller = await resolveCaller(req, res);
    if (!caller) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    const { scope } = caller;
    const body = req.body as { events?: unknown } | null;
    // The sign-in keeper's one narrow write (S6c): only its own sign-in item events, only in a workspace named at issue.
    // `resolveCliScope` already held the token to its routes, so a service caller here holds `sign-in-events`.
    if (scope.type === 'service') {
      if (!scope.workspaces.includes(workspaceId)) {
        throw new MissionControlError(403, 'forbidden', `service ${scope.name} writes only the events of ${scope.workspaces.join(', ') || 'no workspace'}`);
      }
      const verdict = checkSignInBatch(body?.events, workspaceId);
      if (!verdict.ok) {
        log.warn(`service ${scope.name}: refused events in ${workspaceId}: ${verdict.reason}`);
        throw new MissionControlError(403, 'forbidden', `service ${scope.name}: ${verdict.reason}`);
      }
      log.info(`service ${scope.name}: events in ${workspaceId}: ${verdict.summary.join(', ')}`);
      const sender = { workspaceId, tabId: null, identity: null };
      return res.status(200).json(await applyMissionEventBatch(workspaceId, body?.events, null,
        { ownerGate: { sender }, caller: { tabId: null, identity: null, tabName: null } }));
    }
    // Own workspace only: a portfolio grant never lets a tab write another workspace's MC events (ADR-0014).
    if (!isOwnWorkspace(scope, workspaceId)) {
      throw new MissionControlError(403, 'forbidden', `Mission Control writes require this workspace token. ${FOREIGN_MUTATION_HINT}`);
    }
    // Who opened an item: the caller tab from the request credential, never from the payload (ADR-0023). Only a
    // `launch` identity proves the tab; `hook` and `session` are the caller's word (ADR-0010). Advisory only: the
    // owner-action stamp (vel-MC-ACT) accepts a `launch` opener alone.
    const opener: IMissionItemOpener | null = !caller.admin && caller.tabId && caller.workspaceId === workspaceId
      && caller.identity !== 'none'
      ? { tabId: caller.tabId, identity: caller.identity }
      : null;
    // The owner gate (rule 5): the sender is the request's own tab, whatever kind of event it sends.
    const sender = !caller.admin && caller.tabId && caller.workspaceId === workspaceId
      ? { workspaceId, tabId: caller.tabId, identity: caller.identity }
      : { workspaceId, tabId: null, identity: caller.admin ? 'admin' : null };
    // mc-receipts: the ack, receipt and pin marks record the same tab; the batch is under mission.receipt.mode.
    const callerTab = { tabId: sender.tabId, identity: sender.identity, tabName: sender.tabId ? caller.tabName : null };
    return res.status(200).json(await applyMissionEventBatch(workspaceId, body?.events, opener, { ownerGate: { sender }, caller: callerTab }));
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
