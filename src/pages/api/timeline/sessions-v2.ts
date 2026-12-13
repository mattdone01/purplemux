import type { NextApiRequest, NextApiResponse } from 'next';
import { listAllCodexSessions } from '@/lib/codex-session-list';
import { listAllGrokSessions, readGrokSummary } from '@/lib/providers/grok/session-store';
import { listAllAgySessions, readAgySummary } from '@/lib/providers/agy/session-store';
import { parseSessionMeta } from '@/lib/session-list';
import { buildSessionKey, GLOBAL_SESSION_SCOPE } from '@/lib/session-key';
import { listClaudeTranscripts, type TSessionProvider } from '@/lib/session-resolver';
import { listSessionScopes, sessionScopeFor, type ISessionScope } from '@/lib/session-scope';
import { readLastSeq } from '@/lib/timeline-history';
import { isSafeSegment } from '@/lib/confine';
import { transcriptSource } from '@/lib/path-validation';
import { READ_FAILED } from '@/lib/timeline-read-failure';
import { failureCode, readTranscript, settleTranscriptReads } from '@/lib/transcript-source';

export const DEFAULT_SESSION_LIMIT = 200;
export const MAX_SESSION_LIMIT = 500;

export interface ISessionSummary {
  sessionKey: string;
  provider: TSessionProvider;
  workspaceId: string | null;
  startedAt: string;
  lastActivityAt: string;
  firstMessage: string;
  turnCount: number;
  lastSeq: number;
}

export interface ISessionsPage {
  sessions: ISessionSummary[];
  total: number;
  hasMore: boolean;
}

export interface ISessionsQuery {
  workspaceId: string | null;
  limit: number;
  offset: number;
}

export type TSessionsQueryResult =
  | { ok: true; query: ISessionsQuery }
  | { ok: false; error: 'bad-request' };

interface ICandidate {
  provider: TSessionProvider;
  sessionId: string;
  jsonlPath: string;
  lastActivityMs: number;
  /** Working directory the session was started in; null for the Claude store. */
  cwd: string | null;
  /** The workspace a home-keyed provider (claude, grok) resolved for itself. */
  homeWorkspaceId?: string | null;
  /** Codex listing already carries meta; Claude candidates parse theirs per page. */
  codex?: { startedAt: number; firstMessage: string; turnCount: number };
}

const WORKSPACE_ID = /^[A-Za-z0-9._-]+$/;

const single = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? undefined : value;

const parseInteger = (value: string | undefined, fallback: number): number | null => {
  if (value === undefined || value === '') return fallback;
  if (!/^-?\d+$/.test(value)) return null;
  return Number(value);
};

export const parseSessionsQuery = (query: NextApiRequest['query']): TSessionsQueryResult => {
  const scope = single(query.workspaceId);
  if (!scope) return { ok: false, error: 'bad-request' };
  // S10: `.` and `..` match the character class but are not an id: a 400 here, never a confinement 500 later.
  if (scope !== GLOBAL_SESSION_SCOPE && (!WORKSPACE_ID.test(scope) || !isSafeSegment(scope))) {
    return { ok: false, error: 'bad-request' };
  }

  const limit = parseInteger(single(query.limit), DEFAULT_SESSION_LIMIT);
  if (limit === null || limit < 1) return { ok: false, error: 'bad-request' };

  const offset = parseInteger(single(query.offset), 0);
  if (offset === null || offset < 0) return { ok: false, error: 'bad-request' };

  return {
    ok: true,
    query: {
      workspaceId: scope === GLOBAL_SESSION_SCOPE ? null : scope,
      limit: Math.min(limit, MAX_SESSION_LIMIT),
      offset,
    },
  };
};

/**
 * The claude transcripts, each with its last activity read through the agent side (S5b2-2d): a transcript gone since
 * the listing drops out; one the side cannot read rejects the listing, so a page never shows a part as the whole.
 */
const claudeCandidates = async (workspaceId: string | null): Promise<ICandidate[]> => {
  const transcripts = await listClaudeTranscripts(workspaceId);
  const reads = await Promise.all(transcripts.map(({ sessionId, jsonlPath }) =>
    readTranscript(transcriptSource(jsonlPath), async (source): Promise<ICandidate> => {
      const { mtimeMs } = await source.tail(0, 0);
      return { provider: 'claude', sessionId, jsonlPath, lastActivityMs: mtimeMs, cwd: null };
    })));
  return settleTranscriptReads(reads);
};

// Codex keys its rollouts by cwd, not by workspace. Membership is decided by the
// same derivation that builds the sessionKey, so a session this route lists is a
// session whose key names this workspace — including one started in a
// SUBDIRECTORY of a workspace root, which search has always attributed here.
const codexCandidates = async (
  workspaceId: string | null,
  scopes: ISessionScope[],
): Promise<ICandidate[]> => {
  const byPath = new Map<string, ICandidate>();

  for (const entry of await listAllCodexSessions()) {
    if (byPath.has(entry.jsonlPath)) continue;
    const scope = sessionScopeFor({ provider: 'codex', scopes, cwd: entry.cwd });
    if (scope.workspaceId !== workspaceId) continue;
    byPath.set(entry.jsonlPath, {
      provider: 'codex',
      sessionId: entry.sessionId,
      jsonlPath: entry.jsonlPath,
      lastActivityMs: entry.lastActivityAt,
      cwd: entry.cwd,
      codex: {
        startedAt: entry.startedAt,
        firstMessage: entry.firstUserMessage ?? '',
        turnCount: entry.turnCount,
      },
    });
  }
  return [...byPath.values()];
};

/**
 * grok isolates by `GROK_HOME`, so membership is decided by which home the
 * session sits under — not by its cwd. `summary.json` is the session's own index
 * entry, which is why the listing costs one small read rather than a transcript
 * scan.
 */
const grokCandidates = async (workspaceId: string | null): Promise<ICandidate[]> => {
  const refs = await listAllGrokSessions();
  const candidates = await Promise.all(refs.map(async (ref): Promise<ICandidate | null> => {
    if (ref.workspaceId !== workspaceId) return null;
    const summary = await readGrokSummary(ref.sessionDir);
    const startedAt = summary?.createdAt ? Date.parse(summary.createdAt) : ref.lastActivityMs;
    return {
      provider: 'grok',
      sessionId: ref.sessionId,
      jsonlPath: ref.jsonlPath,
      lastActivityMs: ref.lastActivityMs,
      cwd: ref.cwd,
      homeWorkspaceId: ref.workspaceId,
      codex: {
        startedAt: Number.isNaN(startedAt) ? ref.lastActivityMs : startedAt,
        firstMessage: summary?.title ?? '',
        turnCount: summary?.messageCount ?? 0,
      },
    };
  }));
  return candidates.filter((candidate): candidate is ICandidate => candidate !== null);
};

const agyCandidates = async (
  workspaceId: string | null,
  scopes: ISessionScope[],
): Promise<ICandidate[]> => {
  const refs = await listAllAgySessions();
  const candidates = await Promise.all(refs.map(async (ref): Promise<ICandidate | null> => {
    const scope = sessionScopeFor({ provider: 'agy', scopes, cwd: ref.cwd });
    if (scope.workspaceId !== workspaceId) return null;
    const summary = await readAgySummary(ref.sessionId);
    const startedAt = summary?.createdAt ? Date.parse(summary.createdAt) : ref.lastActivityMs;
    return {
      provider: 'agy',
      sessionId: ref.sessionId,
      jsonlPath: ref.jsonlPath,
      lastActivityMs: ref.lastActivityMs,
      cwd: ref.cwd,
      codex: {
        startedAt: Number.isNaN(startedAt) ? ref.lastActivityMs : startedAt,
        firstMessage: summary?.title ?? '',
        turnCount: summary?.messageCount ?? 0,
      },
    };
  }));
  return candidates.filter((candidate): candidate is ICandidate => candidate !== null);
};

const summarize = async (
  candidate: ICandidate,
  workspaceId: string | null,
  scopes: ISessionScope[],
): Promise<ISessionSummary | null> => {
  const scope = sessionScopeFor({
    provider: candidate.provider,
    scopes,
    workspaceId: candidate.homeWorkspaceId !== undefined ? candidate.homeWorkspaceId : workspaceId,
    cwd: candidate.cwd,
  });
  const sessionKey = buildSessionKey({
    provider: candidate.provider,
    workspaceId: scope.workspaceId,
    sessionId: candidate.sessionId,
  });
  const lastSeq = await readLastSeq(candidate.jsonlPath, candidate.provider);
  // A transcript the agent side cannot read gives no summary, as a session whose meta cannot be read gives none.
  if (lastSeq === null) return null;

  if (candidate.codex) {
    return {
      sessionKey,
      provider: candidate.provider,
      workspaceId,
      startedAt: new Date(candidate.codex.startedAt).toISOString(),
      lastActivityAt: new Date(candidate.lastActivityMs).toISOString(),
      firstMessage: candidate.codex.firstMessage,
      turnCount: candidate.codex.turnCount,
      lastSeq,
    };
  }

  const meta = await parseSessionMeta(candidate.jsonlPath);
  if (!meta) return null;

  return {
    sessionKey,
    provider: candidate.provider,
    workspaceId,
    startedAt: meta.startedAt,
    lastActivityAt: meta.lastActivityAt,
    firstMessage: meta.firstMessage,
    turnCount: meta.turnCount,
    lastSeq,
  };
};

/**
 * Ordering and paging run on cheap stat/listing data; only the requested page
 * pays for a transcript scan.
 */
export const listSessionsV2 = async ({
  workspaceId,
  limit,
  offset,
}: ISessionsQuery): Promise<ISessionsPage> => {
  const scopes = await listSessionScopes();
  const [claude, codex, grok, agy] = await Promise.all([
    claudeCandidates(workspaceId),
    codexCandidates(workspaceId, scopes),
    grokCandidates(workspaceId),
    agyCandidates(workspaceId, scopes),
  ]);

  const candidates = [...claude, ...codex, ...grok, ...agy].sort((a, b) => b.lastActivityMs - a.lastActivityMs);
  const page = candidates.slice(offset, offset + limit);
  const summaries = await Promise.all(page.map((candidate) => summarize(candidate, workspaceId, scopes)));
  const sessions = summaries.filter((session): session is ISessionSummary => session !== null);

  return {
    sessions,
    total: candidates.length,
    hasMore: offset + page.length < candidates.length,
  };
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const parsed = parseSessionsQuery(req.query);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });

  let page: ISessionsPage;
  try {
    page = await listSessionsV2(parsed.query);
  } catch (err) {
    // A store the agent side could not list or read: the timeline routes' one read failure, never a short list.
    return res.status(503).json({ error: READ_FAILED, code: failureCode(err) });
  }
  return res.status(200).json(page);
};

export default handler;
