import type { NextApiRequest, NextApiResponse } from 'next';
import { getAuthSessionStore } from '@/lib/auth-session-store';
import { requireHumanSession } from '@/lib/auth-sessions-http';
import { createLogger } from '@/lib/logger';
import { requireMissionSameOrigin, sendMissionError, setMissionHeaders } from '@/lib/mission-control-http';
import { getWorkspaceById } from '@/lib/workspace-store';
import { revokeWorkspaceHookTabTokens } from '@/lib/tab-token';
import { rotateWorkspaceToken } from '@/lib/workspace-token';

const log = createLogger('auth');

/**
 * Workspace token rotation: ends one workspace's token, so the next tab launch mints a new one. A signed-in web
 * session of this server only; a CLI, tab, workspace or admin token never reaches it.
 *
 * A tab that holds its own launch token keeps working. The workspace's hook-time tab tokens end too: each one was
 * handed out to a holder of the workspace token. A pane that has only the old workspace token, or a hook-time tab
 * token, is refused from now on and must be relaunched to get a new token.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  setMissionHeaders(res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const { session, client } = await requireHumanSession(req);
    requireMissionSameOrigin(req);
    const workspaceId = typeof req.query.workspaceId === 'string' ? req.query.workspaceId : '';
    const workspace = workspaceId ? await getWorkspaceById(workspaceId) : undefined;
    if (!workspace) return res.status(404).json({ error: 'Workspace not found', code: 'not-found' });
    // The hook-time tab tokens go first: if that write fails, nothing has changed.
    const hook = await revokeWorkspaceHookTabTokens(workspace.id);
    if (!hook.saved) {
      log.error(`workspace token rotation failed workspace=${workspace.id}: the tab token file could not be written`);
      return res.status(500).json({ error: 'The token file could not be written; the token is unchanged.', code: 'storage-unavailable' });
    }
    let revoked: boolean;
    try {
      revoked = rotateWorkspaceToken(workspace.id);
    } catch (err) {
      log.error(`workspace token rotation failed workspace=${workspace.id}: ${err instanceof Error ? err.message : String(err)}`);
      return res.status(500).json({ error: 'The token file could not be written; the token is unchanged.', code: 'storage-unavailable' });
    }
    getAuthSessionStore().record('workspace-token-rotated', {
      jti: session.jti, client, detail: `workspace=${workspace.id} had-token=${revoked ? 'yes' : 'no'} hook-tab-tokens=${hook.revoked.length}`,
    });
    log.info(`workspace token rotated workspace=${workspace.id} hook-tab-tokens=${hook.revoked.length}`);
    return res.status(200).json({ ok: true, workspaceId: workspace.id, revoked, hookTabTokensRevoked: hook.revoked.length });
  } catch (error) {
    sendMissionError(res, error);
  }
};

export default handler;
