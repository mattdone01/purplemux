import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import fs from 'fs';
import path from 'path';
import { createLogger } from '@/lib/logger';
import { SERVICE_NAME_RE } from '@/lib/service-name';
import { noteServiceUse } from '@/lib/token-scope-config';
import { serverHome } from '@/lib/homes';

/**
 * Service tokens: one named, read-mostly credential per timer or tool that runs outside a tab.
 *
 * A token is `pmsv_<name>_<64 hex>`. The server keeps only its SHA-256 and the routes it may call, in
 * `service-tokens.json` (0600). A token never acts as a human, never mutates a tab, a workspace or the fleet config,
 * and never holds a lease. Its writes are a note, sent as `svc:<name>`, and a standup report to a workspace named at
 * issue (schema-checked by its route, recorded as reported by `svc:<name>`). Each call is counted with the name; a call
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
 * attention events of its own sign-in items, in a workspace named at issue; S6c). Pane captures (`tab result`), grants, the fleet config, every ledger read
 * and write (ADR-0033 §7: no one token reads every workspace's ledger), Mission Control answers and every other mutation
 * stay off this list. A Mission Control snapshot read with a service token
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
  'mission-snapshot': { method: 'GET', path: /^\/api\/cli\/mission-control$/, summary: 'mission snapshot, without sign-in fields' },
  'standup-read': { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/standup$/, summary: 'standup read (one workspace\'s latest and history)' },
  'standup-report': { method: 'POST', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/standup$/, summary: 'standup report (a workspace named at issue)' },
  'answer-record': {
    method: 'GET', path: /^\/api\/cli\/mission-control\/answers\/[A-Za-z0-9_.:-]+\/record$/,
    summary: 'one answer\'s record: actor, source, options, revisions, its item\'s title and context (a workspace named at issue)',
  },
  'human-review-count': { method: 'GET', path: /^\/api\/cli\/mission-control\/human-review-count$/, summary: 'count of items with a human review' },
  'spend-index': { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/spend-index$/, summary: 'spend index buckets (a workspace named at issue)' },
  'session-bindings': { method: 'GET', path: /^\/api\/cli\/workspaces\/[A-Za-z0-9_-]+\/session-bindings$/, summary: 'session-to-tab bindings (a workspace named at issue)' },
  'sign-in-events': {
    method: 'POST', path: /^\/api\/cli\/mission-control\/events$/,
    summary: 'the sign-in keeper\'s own Mission Control events (a workspace named at issue; schema-checked by the route)',
  },
  'quick-prompt': { method: 'GET', path: /^\/api\/cli\/quick-prompts$/, summary: 'one saved quick prompt, by name' },
} as const satisfies Record<string, IServiceRoute>;

export type TServiceRouteId = keyof typeof SERVICE_ROUTES;
export const SERVICE_ROUTE_IDS = Object.keys(SERVICE_ROUTES) as TServiceRouteId[];

export const isServiceRouteId = (value: string): value is TServiceRouteId => Object.hasOwn(SERVICE_ROUTES, value);

/**
 * Routes that reach only the workspaces named at issue (`workspaces`): the standup report, and the S6c reads and the
 * keeper's write of one workspace's own records. Every other route a token holds stays fleet-wide.
 */
export const WORKSPACE_BOUND_ROUTES: ReadonlySet<TServiceRouteId> = new Set([
  'standup-report', 'answer-record', 'spend-index', 'session-bindings', 'sign-in-events',
]);

export interface IServiceTokenRecord {
  name: string;
  /** SHA-256 of the whole token, hex. */
  hash: string;
  routes: TServiceRouteId[];
  /**
   * The workspaces its bound routes (`WORKSPACE_BOUND_ROUTES`) reach: named at issue, and required with one of them.
   * Absent on every other token. A token without the list reaches no workspace on a bound route.
   */
  workspaces?: string[];
  createdAt: string;
  /** Who issued it: `admin`, or the web session subject. */
  createdBy: string;
  revokedAt: string | null;
}

export type TServiceTokens = Record<string, IServiceTokenRecord>;

const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class ServiceTokenError extends Error {
  constructor(readonly code: 'service-token-invalid' | 'service-token-exists' | 'service-token-not-found', message: string) {
    super(message);
  }
}

const g = globalThis as unknown as { __ptServiceTokens?: TServiceTokens };

const tokensFile = (): string => path.join(serverHome(), '.purplemux', 'service-tokens.json');

const isRecord = (value: unknown): value is IServiceTokenRecord => {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return typeof r.name === 'string' && typeof r.hash === 'string' && /^[0-9a-f]{64}$/.test(r.hash)
    && Array.isArray(r.routes) && r.routes.every((id) => typeof id === 'string' && isServiceRouteId(id))
    && (r.workspaces === undefined || (Array.isArray(r.workspaces)
      && r.workspaces.every((id) => typeof id === 'string' && WORKSPACE_ID_RE.test(id))))
    && typeof r.createdAt === 'string' && typeof r.createdBy === 'string'
    && (r.revokedAt === null || typeof r.revokedAt === 'string');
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

/**
 * Count one call with the name: the first call of a (name, call) pair logs a line, then one line a minute with the
 * count (`noteServiceUse`), so a 30 s timer stays readable in the log. A refusal is counted on its own key.
 */
export const logServiceCall = (record: IServiceTokenRecord, decision: IServiceRouteDecision, now: number = Date.now()): void => {
  noteServiceUse(record.name, decision.measured, decision.allowed ? decision.routeId : null,
    decision.allowed ? '' : `its routes: ${record.routes.join(', ') || 'none'}`, now);
};

/** Whether a bound route of this token reaches `workspaceId`: only a workspace named at issue. */
export const serviceReachesWorkspace = (record: Pick<IServiceTokenRecord, 'workspaces'>, workspaceId: string): boolean =>
  (record.workspaces ?? []).includes(workspaceId);

/** Whether this token may report the standup of `workspaceId`: only a workspace named at issue. */
export const serviceMayReportStandup = serviceReachesWorkspace;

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
 * The workspaces a token's bound routes reach (`WORKSPACE_BOUND_ROUTES`). Required with one of those routes and refused
 * without them: a list on a token with no bound route would read as a grant it does not hold.
 */
export const parseServiceWorkspaces = (raw: unknown, routes: TServiceRouteId[]): string[] | undefined => {
  const bound = routes.filter((id) => WORKSPACE_BOUND_ROUTES.has(id));
  const given = raw !== undefined && raw !== null;
  if (!bound.length) {
    if (given) {
      throw new ServiceTokenError('service-token-invalid',
        `--workspaces names the workspaces a bound route reaches; this token holds none of ${[...WORKSPACE_BOUND_ROUTES].join(', ')}`);
    }
    return undefined;
  }
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : null;
  if (!given || !list) {
    throw new ServiceTokenError('service-token-invalid', `${bound.join(', ')} needs --workspaces ws-a,ws-b: the workspaces it reaches`);
  }
  const ids = [...new Set(list.map((item) => String(item).trim()).filter(Boolean))];
  const bad = ids.filter((id) => !WORKSPACE_ID_RE.test(id));
  if (bad.length) throw new ServiceTokenError('service-token-invalid', `workspace id ${bad.map((id) => JSON.stringify(id)).join(', ')} is not 1..64 of A-Z, a-z, 0-9, _ and -`);
  if (!ids.length) throw new ServiceTokenError('service-token-invalid', `${bound.join(', ')} needs at least one workspace in --workspaces`);
  return ids;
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
  name: string; routes?: unknown; workspaces?: unknown; createdBy: string; replace?: boolean; now?: Date;
}): IIssuedServiceToken => {
  if (!SERVICE_NAME_RE.test(input.name)) {
    throw new ServiceTokenError('service-token-invalid', `name ${JSON.stringify(input.name)} is not 2..32 of a-z, 0-9 and -, starting with a letter`);
  }
  const routes = parseServiceRoutes(input.routes);
  const workspaces = parseServiceWorkspaces(input.workspaces, routes);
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
    ...(workspaces ? { workspaces } : {}),
    createdAt: (input.now ?? new Date()).toISOString(),
    createdBy: input.createdBy,
    revokedAt: null,
  };
  tokens[input.name] = record;
  persist(tokens);
  g.__ptServiceTokens = tokens;
  log.info(`service token ${input.name} issued by ${input.createdBy}${existing && existing.revokedAt === null ? ' (replaced the live one)' : ''}; routes: ${routes.join(', ')}${workspaces ? `; workspaces: ${workspaces.join(', ')}` : ''}`);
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
