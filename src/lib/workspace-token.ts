import { randomBytes, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import type { NextApiRequest, NextApiResponse } from 'next';
import { verifyTokenValue } from '@/lib/cli-token';
import { getAuthSessionStore } from '@/lib/auth-session-store';
import { sessionClientOfRequest } from '@/lib/session-client';
import { notePresented, resolveTabToken, tokenOrigin } from '@/lib/tab-token';

const TOKENS_FILE = path.join(os.homedir(), '.purplemux', 'workspace-tokens.json');

const g = globalThis as unknown as { __ptWorkspaceTokens?: Record<string, string> };

const readTokens = (): Record<string, string> => {
  if (g.__ptWorkspaceTokens) return g.__ptWorkspaceTokens;
  let parsed: Record<string, string> = {};
  try {
    parsed = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf-8'));
  } catch {
    parsed = {};
  }
  g.__ptWorkspaceTokens = parsed;
  return parsed;
};

/** Durable write: the temporary file and then its directory reach the disk, so a crash cannot bring back a token. */
const write = (tokens: Record<string, string>): void => {
  const dir = path.dirname(TOKENS_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${TOKENS_FILE}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, JSON.stringify(tokens, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, TOKENS_FILE);
  const dirFd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(dirFd);
  } finally {
    fs.closeSync(dirFd);
  }
};

const persist = (tokens: Record<string, string>): void => {
  try {
    write(tokens);
  } catch {
    // in-memory copy still serves this process; a later write may succeed
  }
};

/** Mint-on-demand, stable for the life of the workspace. */
export const getWorkspaceToken = (wsId: string): string => {
  const tokens = readTokens();
  if (tokens[wsId]) return tokens[wsId];
  tokens[wsId] = randomBytes(32).toString('hex');
  persist(tokens);
  return tokens[wsId];
};

/** Ends a workspace's token; the next `getWorkspaceToken` mints a new one. Returns whether a token existed. */
export const revokeWorkspaceToken = (wsId: string): boolean => {
  const tokens = readTokens();
  if (!tokens[wsId]) return false;
  delete tokens[wsId];
  persist(tokens);
  return true;
};

/**
 * Workspace token rotation: ends one workspace's token, and the file write must succeed, so the old token cannot come
 * back at the next start. On a failed write the token stays as it was and the error is thrown. Returns whether a
 * token existed.
 */
export const rotateWorkspaceToken = (wsId: string): boolean => {
  const tokens = readTokens();
  if (!tokens[wsId]) return false;
  const next = { ...tokens };
  delete next[wsId];
  write(next);
  delete tokens[wsId];
  return true;
};

/** Synchronous: whether `value` is still the workspace's current token (a hook-time mint checks it, S12 r2). */
export const isCurrentWorkspaceToken = (wsId: string, value: string): boolean => {
  const current = readTokens()[wsId];
  return !!current && current.length === value.length && timingSafeEqual(Buffer.from(current), Buffer.from(value));
};

const matches = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export type TCliScope =
  /** Global CLI read authority; not human identity or workspace mutation authority. */
  | { type: 'admin' }
  /**
   * A token injected into one workspace's tabs. Confined to that workspace.
   * A per-tab token (ADR-0010) resolves to the same scope and additionally
   * names its tab for verified read grants, Scrum Master selection and caller attribution.
   */
  | { type: 'workspace'; workspaceId: string; tabId?: string; tabVerified?: true; tabIdentity?: 'launch' | 'hook' };

/**
 * Resolve what the caller is allowed to touch. Agents run with a workspace-scoped
 * token injected at tab launch, so an orchestrator naming another workspace is
 * rejected rather than served — isolation is enforced here, not left to the
 * caller passing the right `-w`.
 */
export const resolveCliScope = (req: NextApiRequest, opts: { response?: NextApiResponse } = {}): TCliScope | null => {
  const header = req.headers['x-pmux-token'];
  const value = typeof header === 'string' ? header : undefined;
  if (!value) return null;

  if (verifyTokenValue(value)) return { type: 'admin' };

  const tokens = readTokens();
  for (const [wsId, token] of Object.entries(tokens)) {
    if (matches(value, token)) return { type: 'workspace', workspaceId: wsId };
  }

  const tab = resolveTabToken(value);
  if (!tab) {
    getAuthSessionStore().record('token-rejected', { client: sessionClientOfRequest(req), detail: req.url?.split('?')[0] ?? null });
    return null;
  }
  // Only a token the server bound at session creation is proof; a hook-time token names the tab (story 36).
  // Scope resolution never records presentation before a completed successful route.
  const response = opts.response as (NextApiResponse & { [key: symbol]: boolean | undefined }) | undefined;
  const scheduled = Symbol.for('purplemux.cli-presentation-scheduled');
  if (response && tokenOrigin(tab.record) === 'hook' && !response[scheduled]) {
    response[scheduled] = true;
    response.once?.('finish', () => {
      if (response.statusCode >= 200 && response.statusCode < 400) notePresented(tab.tabId, tab.record);
    });
  }
  return tokenOrigin(tab.record) === 'launch'
    ? { type: 'workspace', workspaceId: tab.record.workspaceId, tabId: tab.tabId, tabVerified: true, tabIdentity: 'launch' }
    : { type: 'workspace', workspaceId: tab.record.workspaceId, tabId: tab.tabId, tabIdentity: 'hook' };
};
