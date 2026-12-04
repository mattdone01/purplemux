import type { NextApiRequest, NextApiResponse } from 'next';
import { resolveCaller } from '@/lib/caller';
import { canAccessWorkspace } from '@/lib/cli-utils';
import { createLogger } from '@/lib/logger';
import { MissionControlError } from '@/lib/mission-control-errors';
import { sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { observeMissionTarget } from '@/lib/mission-control-runtime';
import { getMissionControlStore, type IMissionAnswerReader } from '@/lib/mission-control-store';
import { isAnswerReceiver } from '@/lib/mission-receipts';
import { attachmentView } from '@/lib/mission-thread-store';
import { getWorkspaceById } from '@/lib/workspace-store';

const log = createLogger('mission-receipts');

/**
 * `GET /api/cli/mission-control/answers?workspaceId=WS[&runId=ID]` (mc-receipts §2): the pending view of `mission
 * answers`, built on the server. When the caller tab is an answer's receiver, its first read of that answer stamps it
 * received (a `read` mark); a worker's read, the admin token and a tab-less token stamp nothing. A failed stamp never
 * fails the read: it is logged, and the next read takes it again.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
    if (!workspaceId) throw new MissionControlError(400, 'invalid-request', 'workspaceId is required');
    const runId = typeof req.query.runId === 'string' && req.query.runId ? req.query.runId : null;
    const caller = await resolveCaller(req, res);
    if (!caller) throw new MissionControlError(401, 'unauthorized', 'CLI token required');
    if (!(await canAccessWorkspace(caller.scope, workspaceId))) throw new MissionControlError(403, 'forbidden', 'Workspace is outside this token scope');
    const workspace = await getWorkspaceById(workspaceId);
    if (!workspace) throw new MissionControlError(404, 'not-found', 'Workspace not found');
    const store = getMissionControlStore();
    const reader = await readerOf(caller, workspaceId, workspace.orchestration?.orchestratorTabId ?? null, store.pendingAnswers(workspaceId, { runId }).answers);
    const { answers, stamped, stampError } = store.pendingAnswers(workspaceId, { runId, reader });
    if (stampError) log.warn({ workspaceId, tabId: reader?.tabId ?? null, err: stampError }, 'mission answers: the read stamp failed; the next read takes it again');
    // A CLI read carries each answer attachment's host path, so the agent can read the file (ADR-0051 §5).
    const files = store.thread.attachmentsOfAnswers(answers.map((answer) => answer.id));
    return res.status(200).json({
      workspaceId,
      humanInboxPolicy: store.humanInboxPolicy(workspaceId),
      answers: answers.map((answer) => ({ ...answer, attachments: (files.get(answer.id) ?? []).map((stored) => attachmentView(stored, true)) })),
      readStamped: stamped,
    });
  } catch (error) {
    sendMissionError(res, error);
  }
};

/** The reader and the runs it receives; null for the admin token, a tab-less token, or a tab of another workspace. */
const readerOf = async (
  caller: NonNullable<Awaited<ReturnType<typeof resolveCaller>>>,
  workspaceId: string,
  orchestratorTabId: string | null,
  pending: ReadonlyArray<{ runId: string; receipt: { receiver: { tabId: string | null } } }>,
): Promise<IMissionAnswerReader | null> => {
  if (caller.admin || !caller.tabId || caller.workspaceId !== workspaceId) return null;
  const readerTabId = caller.tabId;
  const runs = new Map(pending.map((answer) => [answer.runId, answer.receipt.receiver.tabId]));
  const receiverRunIds = new Set<string>();
  for (const [runId, bindingTabId] of runs) {
    // The bound tab's liveness is read only when it decides: the reader is the orchestrator, not the bound tab.
    const decides = readerTabId === orchestratorTabId && bindingTabId !== null && bindingTabId !== readerTabId;
    // Only a bound tab known not to be live leaves the answer to the orchestrator (#200 r1 (1)). One whose state is
    // unknown, or whose check fails, counts as live: the read then stamps nothing, never a receipt it cannot prove.
    const bindingLive = decides
      ? await observeMissionTarget(workspaceId, bindingTabId).then((observed) => observed.state !== 'not-live').catch(() => true)
      : true;
    if (isAnswerReceiver({ readerTabId, bindingTabId, orchestratorTabId, bindingLive })) receiverRunIds.add(runId);
  }
  return { tabId: readerTabId, tabName: caller.tabName, identity: caller.identity, receiverRunIds };
};

export default handler;
