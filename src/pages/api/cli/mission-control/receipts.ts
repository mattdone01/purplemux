import type { NextApiRequest, NextApiResponse } from 'next';
import { resolveCaller } from '@/lib/caller';
import { canAccessWorkspace } from '@/lib/cli-utils';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getMissionControlStore, type IMissionReceiptCounts } from '@/lib/mission-control-store';
import { aedtDayRange } from '@/lib/mission-receipt-day';
import { scrumMasterSnapshot } from '@/lib/scrum-master-access';
import { getWorkspaces } from '@/lib/workspace-store';

const COUNT_KEYS = ['ownerAnswers', 'receivedOnTime', 'receivedLate', 'notReceived', 'overdue', 'pinned', 'done'] as const;

/**
 * `GET /api/cli/mission-control/receipts?workspaceId=WS | fleet=1 [&day=YYYY-MM-DD]` (mc-receipts §2): the owner's
 * answers of one AEDT day, counted by receipt, per workspace and in total. `fleet` needs the admin token (every
 * workspace) or the selected Scrum Master's verified tab (the workspaces of its selection). A read writes nothing.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const workspaceId = typeof req.query.workspaceId === 'string' && req.query.workspaceId ? req.query.workspaceId : null;
    const fleet = req.query.fleet === '1' || req.query.fleet === 'true';
    if (fleet === (workspaceId !== null)) throw new MissionControlError(400, 'invalid-request', 'name one: workspaceId=WS or fleet=1');
    const now = Date.now();
    const range = aedtDayRange(typeof req.query.day === 'string' && req.query.day ? req.query.day : null, now);
    if (!range) throw new MissionControlError(400, 'invalid-request', `day is ${JSON.stringify(req.query.day)}; it must be a date YYYY-MM-DD (the owner's AEDT day)`);
    const caller = await resolveCaller(req, res);
    if (!caller) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    let scope: ReadonlySet<string> | null = null;
    if (workspaceId !== null) {
      if (!(await canAccessWorkspace(caller.scope, workspaceId))) throw new MissionControlError(403, 'forbidden', 'Workspace is outside this token scope');
    } else if (!caller.admin) {
      const snapshot = await scrumMasterSnapshot(caller.scope);
      if (!snapshot) {
        throw new MissionControlError(403, 'forbidden', 'mission receipts --fleet needs the admin token or the selected Scrum Master\'s verified tab (ADR-0045); use -w WS for this workspace');
      }
      scope = new Set(snapshot.selection.workspaceIds);
    }
    const rows = getMissionControlStore().receiptCounts({ workspaceId, dayStart: range.start, dayEnd: range.end, now })
      .filter((row) => scope === null || scope.has(row.workspaceId));
    const names = new Map((await getWorkspaces()).workspaces.map((workspace) => [workspace.id, workspace.name]));
    const total = Object.fromEntries(COUNT_KEYS.map((key) => [key, rows.reduce((sum, row) => sum + row[key], 0)])) as Omit<IMissionReceiptCounts, 'workspaceId'>;
    return res.status(200).json({
      day: range.day,
      dayStart: range.start,
      dayEnd: range.end,
      generatedAt: now,
      workspaces: rows.map((row) => ({ ...row, workspaceName: names.get(row.workspaceId) ?? null })),
      total,
    });
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
