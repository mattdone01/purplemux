import { randomBytes, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { verifyTokenValue } from '@/lib/cli-token';
import { getAuthSessionStore } from '@/lib/auth-session-store';
import { sessionClientOfRequest } from '@/lib/session-client';
import { notePresented, resolveTabToken, tokenOrigin } from '@/lib/tab-token';
import { logServiceCall, looksLikeServiceToken, resolveServiceToken, serviceRefusalText, serviceRouteDecision } from '@/lib/service-token';
import { TOKEN_SOURCE_HEADER, noteAdminTokenUse, noteTokenFileUse, tokenFileRefusalText } from '@/lib/token-scope-config';
import { serverHome } from '@/lib/homes';

const TOKENS_FILE = path.join(serverHome(), '.purplemux', 'workspace-tokens.json');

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
  | { type: 'workspace'; workspaceId: string; tabId?: string; tabVerified?: true; tabIdentity?: 'launch' | 'hook' }
  /**
   * A named service token (`pmsv_<name>_…`): read-only, fleet-wide, and only on the routes it was issued for. The
   * route check runs here, so a route sees this scope only when the token may call it. `workspaces` names the
   * standups it may report (named at issue; empty for a token without `standup-report`).
   */
  | { type: 'service'; name: string; workspaces: readonly string[] };

export const REFUSAL_HEADER = 'X-Pmux-Refusal';

type TScopeResponse = NextApiResponse & { [key: symbol]: boolean | undefined };

/** The refusal reason rides a header: the route's own 403 body stays as it is, and the CLI prints the header. */
const refuse = (response: TScopeResponse | undefined, text: string): null => {
  if (response && !response.headersSent) response.setHeader?.(REFUSAL_HEADER, text.replace(/[^\x20-\x7e]/g, '?'));
  return null;
};

const measuredOf = (req: NextApiRequest): string => `${(req.method ?? 'GET').toUpperCase()} ${(req.url ?? '').split('?')[0]}`;

/**
 * A token the CLI read from a file on disk (it marks the request), under `auth.token-file.mode`: warn logs and
 * admits, block refuses, off admits silently.
 */
const fileSourced = (req: NextApiRequest): boolean => req.headers[TOKEN_SOURCE_HEADER] === 'file';

const ADMIN_USE_NOTED = Symbol('pmux.adminUseNoted');
const SERVICE_USE_NOTED = Symbol('pmux.serviceUseNoted');

/** One count per request: a route may resolve its caller more than once. */
const noteAdminUseOnce = (req: NextApiRequest): void => {
  const marked = req as NextApiRequest & { [ADMIN_USE_NOTED]?: true };
  if (marked[ADMIN_USE_NOTED]) return;
  marked[ADMIN_USE_NOTED] = true;
  noteAdminTokenUse(measuredOf(req));
};

/** One count per request for a service call too: a route that resolves its caller twice logs once. */
const noteServiceUseOnce = (req: NextApiRequest, log: () => void): void => {
  const marked = req as NextApiRequest & { [SERVICE_USE_NOTED]?: true };
  if (marked[SERVICE_USE_NOTED]) return;
  marked[SERVICE_USE_NOTED] = true;
  log();
};

const admitTokenFile = (req: NextApiRequest, response: TScopeResponse | undefined, kind: 'admin' | 'workspace'): boolean => {
  if (!fileSourced(req)) return true;
  const measured = measuredOf(req);
  if (noteTokenFileUse(kind, measured) !== 'block') return true;
  refuse(response, tokenFileRefusalText(kind, measured));
  return false;
};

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
  const response = opts.response as TScopeResponse | undefined;

  if (looksLikeServiceToken(value)) {
    const service = resolveServiceToken(value);
    if (!service) {
      // An unknown or revoked service token is a rejected token, as an unknown tab token is (the session audit).
      getAuthSessionStore().record('token-rejected', { client: sessionClientOfRequest(req), detail: req.url?.split('?')[0] ?? null });
      return null;
    }
    const decision = serviceRouteDecision(service, req.method, req.url);
    noteServiceUseOnce(req, () => logServiceCall(service, decision));
    if (!decision.allowed) return refuse(response, serviceRefusalText(service, decision.measured));
    return { type: 'service', name: service.name, workspaces: service.workspaces ?? [] };
  }

  if (verifyTokenValue(value)) {
    noteAdminUseOnce(req);
    return admitTokenFile(req, response, 'admin') ? { type: 'admin' } : null;
  }

  const tokens = readTokens();
  for (const [wsId, token] of Object.entries(tokens)) {
    if (matches(value, token)) return admitTokenFile(req, response, 'workspace') ? { type: 'workspace', workspaceId: wsId } : null;
  }

  const tab = resolveTabToken(value);
  if (!tab) {
    getAuthSessionStore().record('token-rejected', { client: sessionClientOfRequest(req), detail: req.url?.split('?')[0] ?? null });
    return null;
  }
  // Only a token the server bound at session creation is proof; a hook-time token names the tab (story 36).
  // Scope resolution never records presentation before a completed successful route.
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
