// Claude Code's statusline payload carries only the account-wide 5h/7d
// windows. Model-scoped weekly limits (Fable has its own) live on the OAuth
// usage endpoint, so we poll it with the token Claude Code already stores and
// merge the scoped windows into the claude rate-limits entry.
import path from 'path';
import { createLogger } from '@/lib/logger';
import { readRateLimitsCache, writeProviderRateLimits } from '@/lib/rate-limits-cache';
import type { IRateLimitsCache, IRateLimitsData, IScopedRateLimitWindow } from '@/types/status';
import { agentHome } from '@/lib/homes';
import { PATH_CONFINEMENT_CODE } from '@/lib/confine';
import { agentFileSource } from '@/lib/path-validation';
import { readTranscript, transcriptText, type TTranscriptRead } from '@/lib/transcript-source';

const log = createLogger('claude-usage');

export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const CLAUDE_USAGE_POLL_MS = 5 * 60_000;
const CREDENTIALS_FILE = path.join(agentHome(), '.claude', '.credentials.json');
const FETCH_TIMEOUT_MS = 10_000;

interface IUsageLimit {
  kind?: string;
  percent?: number;
  resets_at?: string | null;
  scope?: { model?: { display_name?: string | null } | null } | null;
}

export interface IUsageResponse {
  limits?: IUsageLimit[];
}

/**
 * The scoped weekly limits from a usage response, ready for the sidebar.
 * Only `weekly_scoped` rows with a model label count; the account-wide
 * session/weekly rows are the statusline's job.
 */
export const extractScopedWindows = (body: IUsageResponse, nowMs: number): IScopedRateLimitWindow[] => {
  const out: IScopedRateLimitWindow[] = [];
  for (const limit of body.limits ?? []) {
    if (limit.kind !== 'weekly_scoped') continue;
    const label = limit.scope?.model?.display_name?.trim();
    if (!label || typeof limit.percent !== 'number') continue;
    const resetsMs = limit.resets_at ? Date.parse(limit.resets_at) : NaN;
    out.push({
      label,
      used_percentage: limit.percent,
      // A missing reset is treated as "one week from now" so the projection
      // math has something sane to work with rather than a 1970 date.
      resets_at: Math.round((Number.isFinite(resetsMs) ? resetsMs : nowMs + 7 * 86_400_000) / 1000),
    });
  }
  return out;
};

/** What the credentials file gave: a token, none (absent, or no token in it), or unreadable (S5b2-2d). */
export type TClaudeCredentials =
  | { kind: 'token'; token: string }
  | { kind: 'none' }
  | { kind: 'unreadable'; code: string };

/**
 * The OAuth token Claude Code stores, read through the agent side under the agent-home rule. An absent file, or one with
 * no token, is none; a file the side cannot read (a refusal, the side down) is unreadable, never none.
 */
export const readClaudeCredentials = async (): Promise<TClaudeCredentials> => {
  let read: TTranscriptRead<string>;
  try {
    read = await readTranscript(agentFileSource(CREDENTIALS_FILE, { home: true, link: true }), transcriptText);
  } catch (error) {
    // The agent side is down (readTranscript throws for it): nothing could be read.
    return { kind: 'unreadable', code: (error as { code?: string } | null)?.code ?? 'unreadable' };
  }
  if (read.kind === 'absent') return { kind: 'none' };
  if (read.kind === 'unreadable') return { kind: 'unreadable', code: read.code };
  try {
    const token = (JSON.parse(read.value) as { claudeAiOauth?: { accessToken?: unknown } }).claudeAiOauth?.accessToken;
    return typeof token === 'string' && token ? { kind: 'token', token } : { kind: 'none' };
  } catch {
    return { kind: 'none' };
  }
};

const fetchUsage = async (token: string): Promise<IUsageResponse | null> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(CLAUDE_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      log.debug(`usage endpoint ${res.status}`);
      return null;
    }
    return (await res.json()) as IUsageResponse;
  } catch (err) {
    log.debug(`usage fetch failed: ${err instanceof Error ? err.message : err}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Merge freshly fetched scoped windows into the cached claude entry. The
 * statusline keeps ownership of five_hour/seven_day; we only add `scoped`.
 * Writing goes through the same queue the statusline uses, so the two
 * writers cannot clobber each other.
 */
export const mergeScopedIntoCache = async (
  scoped: IScopedRateLimitWindow[],
  nowMs: number,
): Promise<IRateLimitsCache | null> => {
  const cache = await readRateLimitsCache();
  const current = cache.claude;
  // A fresh ts is what makes the watcher broadcast the change (it hears this
  // write in process); the sidebar would otherwise not see a scoped update
  // until the next statusline.
  const nextClaude: IRateLimitsData = {
    ts: nowMs / 1000,
    five_hour: current?.five_hour ?? null,
    seven_day: current?.seven_day ?? null,
    scoped,
  };
  const unchanged = current
    && JSON.stringify(current.scoped ?? []) === JSON.stringify(scoped);
  if (unchanged) return null;
  return writeProviderRateLimits('claude', nextClaude);
};

/** Whether the current run of unreadable credentials is logged: the poll logs it once per run, not every round. */
let credentialsUnreadableLogged = false;

export const pollClaudeUsageOnce = async (): Promise<boolean> => {
  const credentials = await readClaudeCredentials();
  if (credentials.kind === 'unreadable') {
    if (!credentialsUnreadableLogged) {
      credentialsUnreadableLogged = true;
      log.warn({ code: credentials.code }, credentials.code === PATH_CONFINEMENT_CODE
        ? 'claude credentials are outside the agent home (the file, or its folder, links out of it): no usage poll until '
          + 'they are readable. Keep the file, or the target of its link, inside the agent home.'
        : 'claude credentials unreadable: no usage poll until they are readable');
    }
    return false;
  }
  credentialsUnreadableLogged = false;
  if (credentials.kind === 'none') return false;
  const body = await fetchUsage(credentials.token);
  if (!body) return false;
  const scoped = extractScopedWindows(body, Date.now());
  const written = await mergeScopedIntoCache(scoped, Date.now());
  if (written) log.info({ scoped: scoped.map((s) => `${s.label}=${s.used_percentage}%`) }, 'scoped usage updated');
  return true;
};

export const CLAUDE_USAGE_RETRY_MS = 30_000;

/**
 * Polls on the interval, and retries once after a short delay when a tick
 * fails — the boot-time tick in particular can land before the network is
 * usable, and a poller that then sleeps five minutes shows a stale sidebar
 * for no good reason. A failure streak is logged once at warn (not per tick,
 * so a logged-out box does not spam), and its end is logged once at info.
 */
export const createClaudeUsagePoller = (poll: () => Promise<boolean> = pollClaudeUsageOnce) => {
  let timer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failing = false;
  let stopped = true;

  const tick = async () => {
    let ok = false;
    try {
      ok = await poll();
    } catch (err) {
      log.debug(`usage poll threw: ${err instanceof Error ? err.message : err}`);
    }
    if (stopped) return;
    if (ok) {
      if (failing) log.info('usage poll recovered');
      failing = false;
      return;
    }
    if (!failing) {
      failing = true;
      log.warn(`usage poll failed (no token, non-200, or network) — retrying in ${CLAUDE_USAGE_RETRY_MS / 1000}s, then every ${CLAUDE_USAGE_POLL_MS / 60_000} min`);
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => { retryTimer = null; void tick(); }, CLAUDE_USAGE_RETRY_MS);
    }
  };

  return {
    start: () => {
      if (timer) return;
      stopped = false;
      void tick();
      timer = setInterval(() => { void tick(); }, CLAUDE_USAGE_POLL_MS);
    },
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
      if (retryTimer) clearTimeout(retryTimer);
      timer = null;
      retryTimer = null;
    },
  };
};
