import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createLogger } from '@/lib/logger';
import { SERVICE_NAME_RE } from '@/lib/service-name';

/**
 * Service tokens: one named, read-mostly credential per timer or tool that runs outside a tab.
 *
 * A token is `pmsv_<name>_<64 hex>`. The server keeps only its SHA-256 and the routes it may call, in
 * `service-tokens.json` (0600). A token never acts as a human, never mutates a tab, a workspace or the fleet config,
 * and never holds a lease. Its writes are a note, sent as `svc:<name>`, and a standup report (schema-checked by its
 * route). Each call is logged with the name; a call
 * off the token's route list is refused and the refusal names the route and the list.
 */

const log = createLogger('service-token');

export const SERVICE_TOKEN_PREFIX = 'pmsv_';
export { SERVICE_NAME_RE };
const TOKEN_RE = /^pmsv_([a-z][a-z0-9-]{1,31})_([0-9a-f]{64})$/;

export interface IServiceRoute {
  method: 'GET' | 'POST';
  /** Matched against the request path without its query. */
  path: RegExp;
  summary: string;
}

/**
 * Every route a service token can be given: GET reads of fleet-wide lists and boards, the note send, and two narrow
 * writes, each schema-checked by its route: the standup report, and the sign-in keeper's own events (`sign-in-events`:
 * attention events of its own sign-in items, in the one workspace its token is bound to; S6c). Pane captures
 * (`tab result`), grants, the fleet config, ledger writes, Mission Control answers and every other mutation stay off
 * this list. A Mission Control snapshot read with a service token
 * carries no sign-in field and no token (`mission-snapshot-redact.ts`).
 */
export const SERVICE_ROUTES = {
  tabs: { method: 'GET', path: /^\/api\/cli\/tabs$/, summary: 'tab list (every workspace)' },
  'tab-status': { method: 'GET', path: /^\/api\/cli\/tabs\/[A-Za-z0-9_-]+\/status$/, summary: 'tab status' },
  workspaces: { method: 'GET', path: /^\/api\/cli\/workspaces$/, summary: 'workspace list' },
  watches: { method: 'GET', path: /^\/api\/cli\/watches$/, summary: 'watch list' },
  leases: { method: 'GET', path: /^\/api\/cli\/leases(\/check)?$/, summary: 'lease list and lease check' },
  'standing-orders': { method: 'GET', path: /^\/api\/cli\/standing-orders$/, summary: 'standing order list' },
  roles: { method: 'GET', path: /^\/api\/cli\/roles$/, summary: 'role list' },
  'note-send': { method: 'POST', path: /^\/api\/cli\/notes$/, summary: 'note send, as svc:<name>' },
  pool: { method: 'GET', path: /^\/api\/cli\/pool$/, summary: 'pool view (every workspace)' },
  scopes: { method: 'GET', path: /^\/api\/cli\/worker-events\/scope$/, summary: 'worker event scopes (every workspace)' },
  board: { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/board$/, summary: 'board show' },
  'ledger-items': { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/ledger\/items$/, summary: 'ledger item list' },
  'mission-snapshot': { method: 'GET', path: /^\/api\/cli\/mission-control$/, summary: 'mission snapshot, without sign-in fields' },
  'standup-read': { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/standup$/, summary: 'standup read (one workspace\'s latest and history)' },
  'standup-report': { method: 'POST', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/standup$/, summary: 'standup report (one workspace\'s tick)' },
  'answer-record': {
    method: 'GET', path: /^\/api\/cli\/mission-control\/answers\/[A-Za-z0-9_.:-]+\/record$/,
    summary: 'one answer\'s record: actor, source, options, revisions, its item\'s title and context (its own workspace)',
  },
  'human-review-count': { method: 'GET', path: /^\/api\/cli\/mission-control\/human-review-count$/, summary: 'count of items with a human review' },
  'spend-index': { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/spend-index$/, summary: 'spend index buckets (its own workspace)' },
  'session-bindings': { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/session-bindings$/, summary: 'session-to-tab bindings (its own workspace)' },
  'sign-in-events': {
    method: 'POST', path: /^\/api\/cli\/mission-control\/events$/,
    summary: 'the sign-in keeper\'s own Mission Control events (its own workspace; schema-checked by the route)',
  },
  'quick-prompt': { method: 'GET', path: /^\/api\/cli\/quick-prompts$/, summary: 'one saved quick prompt, by name' },
} as const satisfies Record<string, IServiceRoute>;

export type TServiceRouteId = keyof typeof SERVICE_ROUTES;
export const SERVICE_ROUTE_IDS = Object.keys(SERVICE_ROUTES) as TServiceRouteId[];

export const isServiceRouteId = (value: string): value is TServiceRouteId => Object.hasOwn(SERVICE_ROUTES, value);

/**
 * Routes a token holds only when it is bound to one workspace (`workspaceId`): each reads one workspace's own records,
 * and the binding is that workspace (token scoping, S6c). A bound token reaches every workspace-named route only for
 * its own workspace (`accessDecision`); a fleet list it was also given stays a fleet list.
 */
export const WORKSPACE_BOUND_ROUTES: ReadonlySet<TServiceRouteId> = new Set(['answer-record', 'spend-index', 'session-bindings', 'sign-in-events']);

export const SERVICE_WORKSPACE_RE = /^ws-[A-Za-z0-9_-]{1,64}$/;

export interface IServiceTokenRecord {
  name: string;
  /** SHA-256 of the whole token, hex. */
  hash: string;
  routes: TServiceRouteId[];
  createdAt: string;
  /** Who issued it: `admin`, or the web session subject. */
  createdBy: string;
  revokedAt: string | null;
  /** The one workspace this token reads, when it is bound (S6c); absent on a fleet token. */
  workspaceId?: string;
}

export type TServiceTokens = Record<string, IServiceTokenRecord>;

export class ServiceTokenError extends Error {
  constructor(readonly code: 'service-token-invalid' | 'service-token-exists' | 'service-token-not-found', message: string) {
    super(message);
  }
}

const g = globalThis as unknown as { __ptServiceTokens?: TServiceTokens };

const tokensFile = (): string => path.join(os.homedir(), '.purplemux', 'service-tokens.json');

const isRecord = (value: unknown): value is IServiceTokenRecord => {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return typeof r.name === 'string' && typeof r.hash === 'string' && /^[0-9a-f]{64}$/.test(r.hash)
    && Array.isArray(r.routes) && r.routes.every((id) => typeof id === 'string' && isServiceRouteId(id))
    && typeof r.createdAt === 'string' && typeof r.createdBy === 'string'
    && (r.revokedAt === null || typeof r.revokedAt === 'string')
    && (r.workspaceId === undefined || (typeof r.workspaceId === 'string' && SERVICE_WORKSPACE_RE.test(r.workspaceId)))
    && (r.workspaceId !== undefined || r.routes.every((id) => !WORKSPACE_BOUND_ROUTES.has(id as TServiceRouteId)));
};

/** An unreadable file serves no token: a service token is never accepted on a read fault. */
const readTokens = (): TServiceTokens => {
  if (g.__ptServiceTokens) return g.__ptServiceTokens;
  const parsed: TServiceTokens = {};
  try {
    const raw = JSON.parse(fs.readFileSync(tokensFile(), 'utf-8')) as Record<string, unknown>;
    for (const [name, value] of Object.entries(raw)) {
      if (isRecord(value) && value.name === name) parsed[name] = value;
      else log.warn(`service-tokens.json: entry ${JSON.stringify(name)} is malformed and is not honoured`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`service-tokens.json could not be read, no service token is honoured: ${err instanceof Error ? err.message : err}`);
    }
  }
  g.__ptServiceTokens = parsed;
  return parsed;
};

const persist = (tokens: TServiceTokens): void => {
  const file = tokensFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
};

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

export const looksLikeServiceToken = (value: string): boolean => value.startsWith(SERVICE_TOKEN_PREFIX);

/** The live record a presented token names, or null. Compares hashes in constant time. */
export const resolveServiceToken = (value: string): IServiceTokenRecord | null => {
  const match = TOKEN_RE.exec(value);
  if (!match) return null;
  const record = readTokens()[match[1]];
  if (!record || record.revokedAt !== null) return null;
  const presented = Buffer.from(sha256(value), 'hex');
  const kept = Buffer.from(record.hash, 'hex');
  return presented.length === kept.length && timingSafeEqual(presented, kept) ? record : null;
};

export interface IServiceRouteDecision {
  allowed: boolean;
  /** The route id that admitted the call. */
  routeId: TServiceRouteId | null;
  /** Method and path as measured, for the log and the refusal. */
  measured: string;
}

export const serviceRouteDecision = (record: IServiceTokenRecord, method: string | undefined, url: string | undefined): IServiceRouteDecision => {
  const verb = (method ?? 'GET').toUpperCase();
  const pathname = (url ?? '').split('?')[0];
  const measured = `${verb} ${pathname}`;
  for (const id of record.routes) {
    const route: IServiceRoute = SERVICE_ROUTES[id];
    if (route.method === verb && route.path.test(pathname)) return { allowed: true, routeId: id, measured };
  }
  return { allowed: false, routeId: null, measured };
};

export const serviceRefusalText = (record: IServiceTokenRecord, measured: string): string =>
  `service token ${record.name} may not call ${measured}; its routes: ${record.routes.join(', ') || 'none'}`;

/** One log line per call, with the name. */
export const logServiceCall = (record: IServiceTokenRecord, decision: IServiceRouteDecision): void => {
  if (decision.allowed) log.info(`service ${record.name}: ${decision.measured} (${decision.routeId})`);
  else log.warn(`service ${record.name}: refused ${decision.measured}; its routes: ${record.routes.join(', ') || 'none'}`);
};

export const parseServiceRoutes = (raw: unknown): TServiceRouteId[] => {
  // No default: each token names the routes it calls, so a new catalogue route never widens an old token.
  if (raw === undefined || raw === null) {
    throw new ServiceTokenError('service-token-invalid', `name the routes this token calls (--routes a,b) from ${SERVICE_ROUTE_IDS.join(', ')}`);
  }
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
  if (!list) throw new ServiceTokenError('service-token-invalid', 'routes must be a list of route ids');
  const ids = [...new Set(list.map((item) => String(item).trim()).filter(Boolean))];
  const unknown = ids.filter((id) => !isServiceRouteId(id));
  if (unknown.length) {
    throw new ServiceTokenError('service-token-invalid',
      `unknown route ${unknown.join(', ')}; the routes are ${SERVICE_ROUTE_IDS.join(', ')}`);
  }
  if (!ids.length) throw new ServiceTokenError('service-token-invalid', `name at least one route of ${SERVICE_ROUTE_IDS.join(', ')}`);
  return ids as TServiceRouteId[];
};

/**
 * The workspace a token is bound to: required when a route of WORKSPACE_BOUND_ROUTES is asked, else optional. A bound
 * fleet token is allowed: its workspace-named routes then read its own workspace only.
 */
export const parseServiceWorkspace = (raw: unknown, routes: readonly TServiceRouteId[]): string | undefined => {
  const bound = routes.filter((id) => WORKSPACE_BOUND_ROUTES.has(id));
  if (raw === undefined || raw === null || raw === '') {
    if (bound.length) {
      throw new ServiceTokenError('service-token-invalid',
        `route ${bound.join(', ')} reads one workspace's own records: bind the token to it (--workspace WS)`);
    }
    return undefined;
  }
  if (typeof raw !== 'string' || !SERVICE_WORKSPACE_RE.test(raw)) {
    throw new ServiceTokenError('service-token-invalid', `workspace ${JSON.stringify(raw)} is not a workspace id (ws-<id>)`);
  }
  return raw;
};

export interface IIssuedServiceToken {
  token: string;
  record: IServiceTokenRecord;
}

/**
 * Issue a token. A name already live is refused unless `replace` is set, which revokes the old token in the same
 * write: a timer gets one token at a time.
 */
export const issueServiceToken = (input: {
  name: string; routes?: unknown; createdBy: string; replace?: boolean; now?: Date; workspaceId?: unknown;
}): IIssuedServiceToken => {
  if (!SERVICE_NAME_RE.test(input.name)) {
    throw new ServiceTokenError('service-token-invalid', `name ${JSON.stringify(input.name)} is not 2..32 of a-z, 0-9 and -, starting with a letter`);
  }
  const routes = parseServiceRoutes(input.routes);
  const workspaceId = parseServiceWorkspace(input.workspaceId, routes);
  const tokens = { ...readTokens() };
  const existing = tokens[input.name];
  if (existing && existing.revokedAt === null && !input.replace) {
    throw new ServiceTokenError('service-token-exists', `service token ${input.name} is live; revoke it first or issue with replace`);
  }
  const token = `${SERVICE_TOKEN_PREFIX}${input.name}_${randomBytes(32).toString('hex')}`;
  const record: IServiceTokenRecord = {
    name: input.name,
    hash: sha256(token),
    routes,
    createdAt: (input.now ?? new Date()).toISOString(),
    createdBy: input.createdBy,
    revokedAt: null,
    ...(workspaceId ? { workspaceId } : {}),
  };
  tokens[input.name] = record;
  persist(tokens);
  g.__ptServiceTokens = tokens;
  log.info(`service token ${input.name} issued by ${input.createdBy}${existing && existing.revokedAt === null ? ' (replaced the live one)' : ''}; routes: ${routes.join(', ')}${workspaceId ? `; workspace ${workspaceId}` : ''}`);
  return { token, record };
};

export const revokeServiceToken = (name: string, by: string, now: Date = new Date()): IServiceTokenRecord => {
  const tokens = { ...readTokens() };
  const record = tokens[name];
  if (!record || record.revokedAt !== null) throw new ServiceTokenError('service-token-not-found', `no live service token ${JSON.stringify(name)}`);
  const revoked = { ...record, revokedAt: now.toISOString() };
  tokens[name] = revoked;
  persist(tokens);
  g.__ptServiceTokens = tokens;
  log.info(`service token ${name} revoked by ${by}`);
  return revoked;
};

/** Every record without its hash. */
export const listServiceTokens = (): Omit<IServiceTokenRecord, 'hash'>[] =>
  Object.values(readTokens()).map(({ hash: _hash, ...rest }) => rest).sort((a, b) => a.name.localeCompare(b.name));
