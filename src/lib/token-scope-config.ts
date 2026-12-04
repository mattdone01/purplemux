import { readFleetConfig, valueOf } from '@/lib/fleet-config-store';
import { createLogger } from '@/lib/logger';

/**
 * The fleet keys of token scoping. Both prefixes are admin-only (`ADMIN_ONLY_KEYS`).
 *
 * `auth.token-file.mode` (off | warn | block, unset = warn): a CLI that found no token in its environment and read one
 * from a file on disk marks the request (`x-pmux-token-source: file`); a hook or statusline script that read the
 * host token file presents that token to a status route. `warn` lets each such use through and logs it, counted per
 * route; `block` refuses it; `off` lets it through unlogged. Unset, invalid or unreadable reads as warn.
 *
 * Before block: at block, the hooks of a tab without PMUX_TAB_TOKEN are refused with 403 until it relaunches, and the
 * spool does not replay a refused event (`hook-spool.ts`). Block does not stop a caller that sends the admin token
 * without the file mark (a script that reads the host token file itself): moving each such caller to a service token,
 * and service-user mode, which keeps the file on the server side, stop those.
 *
 * `deploy.deployer` (`<workspaceId>/<tabId>`): the tab that deploys this server. Its launch-bound tab token holds the
 * `deploy:purplemux` lease, announces and withdraws a deploy, and lists every workspace's tabs. Unset: nobody.
 */

const log = createLogger('token-scope');

export const TOKEN_FILE_MODE_KEY = 'auth.token-file.mode';
export const TOKEN_FILE_MODES = ['off', 'warn', 'block'] as const;
export type TTokenFileMode = (typeof TOKEN_FILE_MODES)[number];
export const DEFAULT_TOKEN_FILE_MODE: TTokenFileMode = 'warn';

export const DEPLOYER_KEY = 'deploy.deployer';
/** The one lease the deployer role adds (the same name as `deploy-announce.ts` `DEPLOY_LEASE`). */
export const DEPLOYER_LEASE = 'deploy:purplemux';
export const TOKEN_SOURCE_HEADER = 'x-pmux-token-source';

const BINDING_RE = /^(ws-[A-Za-z0-9_-]{1,64})\/(tab-[A-Za-z0-9_-]{1,64})$/;

export interface IDeployerBinding {
  workspaceId: string;
  tabId: string;
}

export const parseTokenFileMode = (raw: string | null): { mode: TTokenFileMode; problem: string | null } => {
  if (raw === null) return { mode: DEFAULT_TOKEN_FILE_MODE, problem: null };
  const text = raw.trim();
  if ((TOKEN_FILE_MODES as readonly string[]).includes(text)) return { mode: text as TTokenFileMode, problem: null };
  return {
    mode: DEFAULT_TOKEN_FILE_MODE,
    problem: `${TOKEN_FILE_MODE_KEY} is ${JSON.stringify(raw)}, not ${TOKEN_FILE_MODES.join(', ')}; the gate runs at ${DEFAULT_TOKEN_FILE_MODE}`,
  };
};

export const parseDeployer = (raw: string | null): { deployer: IDeployerBinding | null; problem: string | null } => {
  if (raw === null) return { deployer: null, problem: null };
  const m = BINDING_RE.exec(raw.trim());
  if (m) return { deployer: { workspaceId: m[1], tabId: m[2] }, problem: null };
  return { deployer: null, problem: `${DEPLOYER_KEY} is ${JSON.stringify(raw)}, not <workspaceId>/<tabId>; no tab holds the deployer role` };
};

/** The fleet-config write check of both prefixes: an unknown key under them is refused, not stored unread. */
export const tokenScopeValueRefusal = (key: string, value: string): string | null => {
  if (key.startsWith('auth.')) {
    if (key !== TOKEN_FILE_MODE_KEY) return `${key} is not a key: ${TOKEN_FILE_MODE_KEY}`;
    return (TOKEN_FILE_MODES as readonly string[]).includes(value.trim())
      ? null : `${key} must be ${TOKEN_FILE_MODES.join(', ')}, got ${JSON.stringify(value)}`;
  }
  if (key.startsWith('deploy.')) {
    if (key !== DEPLOYER_KEY) return `${key} is not a key: ${DEPLOYER_KEY}`;
    return BINDING_RE.test(value.trim()) ? null : `${key} must be <workspaceId>/<tabId> (ws-.../tab-...), got ${JSON.stringify(value)}`;
  }
  return null;
};

const g = globalThis as unknown as {
  __ptTokenFileMode?: { mode: TTokenFileMode; readAt: number; pending: boolean };
  __ptTokenScopeLogged?: string;
  __ptTokenFileUses?: Map<string, { count: number; since: number }>;
};

const logOnce = (line: string): void => {
  if (g.__ptTokenScopeLogged === line) return;
  g.__ptTokenScopeLogged = line;
  log.warn(line);
};

export const readTokenFileMode = async (): Promise<TTokenFileMode> => {
  try {
    const { mode, problem } = parseTokenFileMode(valueOf(await readFleetConfig(), TOKEN_FILE_MODE_KEY)?.value ?? null);
    if (problem) logOnce(problem);
    return mode;
  } catch (err) {
    logOnce(`${TOKEN_FILE_MODE_KEY} could not be read (${err instanceof Error ? err.message : String(err)}); the gate runs at ${DEFAULT_TOKEN_FILE_MODE}`);
    return DEFAULT_TOKEN_FILE_MODE;
  }
};

const MODE_TTL_MS = 10_000;

/**
 * The mode for a synchronous check: the last value read, refreshed in the background when older than 10 s. Before
 * the first read completes it is the default, warn, so a cold start never refuses.
 */
export const tokenFileModeNow = (now: number = Date.now()): TTokenFileMode => {
  const cached = g.__ptTokenFileMode;
  if (!cached || (now - cached.readAt > MODE_TTL_MS && !cached.pending)) {
    const entry = cached ?? { mode: DEFAULT_TOKEN_FILE_MODE, readAt: 0, pending: false };
    entry.pending = true;
    g.__ptTokenFileMode = entry;
    void readTokenFileMode().then((mode) => {
      g.__ptTokenFileMode = { mode, readAt: Date.now(), pending: false };
    });
  }
  return g.__ptTokenFileMode!.mode;
};

const USE_WINDOW_MS = 60_000;
/** The counters kept at once. A route path can carry an id, so the oldest counter goes first past this bound. */
export const USE_COUNTERS_MAX = 512;

/**
 * One counted use of `key`: `first` on its first use, else `report` once a minute with the uses since the last line,
 * so a 30 s timer or a busy hook stays readable in the log.
 */
const countUse = (key: string, now: number): { first: true } | { first: false; report: { count: number; seconds: number } | null } => {
  const uses = g.__ptTokenFileUses ??= new Map();
  const seen = uses.get(key);
  if (!seen) {
    if (uses.size >= USE_COUNTERS_MAX) uses.delete(uses.keys().next().value!);
    uses.set(key, { count: 0, since: now });
    return { first: true };
  }
  seen.count += 1;
  if (now - seen.since < USE_WINDOW_MS) return { first: false, report: null };
  uses.set(key, { count: 0, since: now });
  return { first: false, report: { count: seen.count, seconds: Math.round((now - seen.since) / 1000) } };
};

/**
 * Count one token-file use; log the first use of a (kind, route) and then one line per minute with the count.
 * Returns the mode it applied.
 */
export const noteTokenFileUse = (kind: 'admin' | 'workspace', measured: string, now: number = Date.now()): TTokenFileMode => {
  const mode = tokenFileModeNow(now);
  if (mode === 'off') return mode;
  const use = countUse(`${kind} ${measured}`, now);
  const verb = mode === 'block' ? 'refused' : 'used';
  if (use.first) {
    log.warn(`token file ${verb}: ${kind} token for ${measured} (${TOKEN_FILE_MODE_KEY} ${mode}; `
      + 'expected: PMUX_TAB_TOKEN in a tab, or a service token outside one)');
  } else if (use.report) {
    log.warn(`token file ${verb}: ${kind} token for ${measured}, ${use.report.count} more in ${use.report.seconds} s (${TOKEN_FILE_MODE_KEY} ${mode})`);
  }
  return mode;
};

/**
 * Count one use of the admin token on a CLI route, however the caller found it (a tool that reads the token file
 * itself sends no marker). It refuses nothing: the lines list the callers that still hold the admin token, and
 * `auth.token-file.mode` off silences them with the rest.
 */
export const noteAdminTokenUse = (measured: string, now: number = Date.now()): void => {
  if (tokenFileModeNow(now) === 'off') return;
  const use = countUse(`admin-use ${measured}`, now);
  if (use.first) log.info(`admin token used: ${measured} (expected a tab or a service token)`);
  else if (use.report) log.info(`admin token used: ${measured}, ${use.report.count} more in ${use.report.seconds} s`);
};

/**
 * Count one service-token call: the first (name, call) logs a line, then one line a minute with the count. A refused
 * call (`routeId` null) is a warning on its own key, with `detail` naming the token's routes. Counted in every mode:
 * the service log is not part of the token-file gate.
 */
export const noteServiceUse = (name: string, measured: string, routeId: string | null, detail: string, now: number = Date.now()): void => {
  const refused = routeId === null;
  const use = countUse(`svc ${name} ${refused ? 'refused ' : ''}${measured}`, now);
  const what = refused ? `refused ${measured}; ${detail}` : `${measured} (${routeId})`;
  const write = refused ? log.warn.bind(log) : log.info.bind(log);
  if (use.first) write(`service ${name}: ${what}`);
  else if (use.report) write(`service ${name}: ${what}, ${use.report.count} more in ${use.report.seconds} s`);
};

export const tokenFileRefusalText = (kind: 'admin' | 'workspace', measured: string): string =>
  `${TOKEN_FILE_MODE_KEY} is block: a ${kind} token read from a file is refused for ${measured}; `
  + 'run inside a purplemux tab (PMUX_TAB_TOKEN), or pass a service token (--token-file)';

export const readDeployer = async (): Promise<IDeployerBinding | null> => {
  try {
    const { deployer, problem } = parseDeployer(valueOf(await readFleetConfig(), DEPLOYER_KEY)?.value ?? null);
    if (problem) logOnce(problem);
    return deployer;
  } catch (err) {
    logOnce(`${DEPLOYER_KEY} could not be read (${err instanceof Error ? err.message : String(err)}); no tab holds the deployer role`);
    return null;
  }
};

/** Whether `deploy.deployer` names this tab. A caller checks that the tab is launch-verified. */
export const isDeployerTab = async (workspaceId: string, tabId: string): Promise<boolean> => {
  const deployer = await readDeployer();
  return !!deployer && deployer.workspaceId === workspaceId && deployer.tabId === tabId;
};
