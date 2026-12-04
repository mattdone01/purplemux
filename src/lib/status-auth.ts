import type { NextApiRequest, NextApiResponse } from 'next';
import { verifyTokenValue } from '@/lib/cli-token';
import { resolveTabToken } from '@/lib/tab-token';
import { noteTokenFileUse, tokenFileRefusalText } from '@/lib/token-scope-config';
import { REFUSAL_HEADER } from '@/lib/workspace-token';

/**
 * Who may post to the local status routes (`/api/status/hook`, `/api/status/statusline`): a tab's own token, for that
 * tab's tmux session only, or the host token file's admin token (the old path, under `auth.token-file.mode`).
 */

export type TStatusAuth =
  | { ok: true; via: 'tab'; tabId: string; workspaceId: string }
  | { ok: true; via: 'admin' }
  | { ok: false; reason: string };

export const authorizeStatusPost = (token: unknown, session: string | null, measured: string): TStatusAuth => {
  if (typeof token !== 'string' || !token) return { ok: false, reason: 'no token' };
  if (verifyTokenValue(token)) {
    return noteTokenFileUse('admin', measured) === 'block'
      ? { ok: false, reason: tokenFileRefusalText('admin', measured) }
      : { ok: true, via: 'admin' };
  }
  const tab = resolveTabToken(token);
  if (!tab) return { ok: false, reason: 'unknown token' };
  if (!session) return { ok: false, reason: `a tab token posts for its own session only; the request names no session (expected ${tab.record.sessionName})` };
  if (tab.record.sessionName !== session) {
    return { ok: false, reason: `a tab token posts for its own session only: measured ${session}, expected ${tab.record.sessionName}` };
  }
  return { ok: true, via: 'tab', tabId: tab.tabId, workspaceId: tab.record.workspaceId };
};

export const sendStatusRefusal = (res: NextApiResponse, reason: string): void => {
  res.setHeader(REFUSAL_HEADER, reason.replace(/[^\x20-\x7e]/g, '?'));
  res.status(403).json({ error: 'forbidden', reason });
};

export const measuredOf = (req: NextApiRequest): string => `${(req.method ?? 'POST').toUpperCase()} ${(req.url ?? '').split('?')[0]}`;
