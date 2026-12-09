import path from 'path';
import { agentDirEntries, agentStat, isAllowedJsonlPathReal } from '@/lib/path-validation';
import { failureCode } from '@/lib/transcript-source';
import { findCodexSessionByIdOrFail } from '@/lib/providers/codex/session-detection';
import { findGrokSessionByIdOrFail } from '@/lib/providers/grok/session-store';
import { findAgySessionById } from '@/lib/providers/agy/session-store';
import { parseSessionKey } from '@/lib/session-key';
import { workspaceHomeDir } from '@/lib/workspace-home';
import { agentHome } from '@/lib/homes';

export const SESSION_PROVIDERS = ['claude', 'codex', 'grok', 'agy'] as const;
export type TSessionProvider = (typeof SESSION_PROVIDERS)[number];

export type TSessionResolveError = 'bad-session-key' | 'session-not-found' | 'forbidden-path' | 'session-unreadable';

export interface IResolvedSession {
  sessionKey: string;
  provider: TSessionProvider;
  workspaceId: string | null;
  sessionId: string;
  jsonlPath: string;
}

export type TSessionResolution =
  | { ok: true; session: IResolvedSession }
  | { ok: false; error: Exclude<TSessionResolveError, 'session-unreadable'> }
  /** The lookup could not read the store (a refusal, the agent side down): the session is unknown, never not found. */
  | { ok: false; error: 'session-unreadable'; code: string };

// A key segment names one path component and nothing else: a separator, a
// traversal, or a null byte in a sessionId must never reach a readdir.
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

const isSafeSegment = (value: string): boolean =>
  value !== '.' && value !== '..' && SAFE_SEGMENT.test(value);

const isSupportedProvider = (provider: string): provider is TSessionProvider =>
  (SESSION_PROVIDERS as readonly string[]).includes(provider);

export const claudeProjectsRoot = (workspaceId: string | null): string =>
  workspaceId
    ? path.join(workspaceHomeDir(workspaceId), 'projects')
    : path.join(agentHome(), '.claude', 'projects');

/**
 * The project folders of a claude-home, listed through the agent side (S5b2-2d): an absent store has none; a listing
 * the side cannot make rejects, so a caller never reads it as an empty store.
 */
const claudeProjectDirs = async (root: string): Promise<string[]> =>
  (await agentDirEntries(root)).filter((entry) => entry.kind === 'dir').map((entry) => entry.name);

/**
 * Claude keys its store by encoded cwd, so the transcript for a session id sits
 * under one of the project dirs of the owning claude-home — which home is fixed
 * by the workspace scope, but which project dir is not. Listed through the agent
 * side: a folder gone since the listing has no transcripts; any other failure rejects.
 */
export const listClaudeTranscripts = async (
  workspaceId: string | null,
): Promise<{ sessionId: string; jsonlPath: string }[]> => {
  const root = claudeProjectsRoot(workspaceId);
  const perDir = await Promise.all(
    (await claudeProjectDirs(root)).map(async (dirName) => {
      const dir = path.join(root, dirName);
      return (await agentDirEntries(dir))
        .map((entry) => entry.name)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => ({ sessionId: name.slice(0, -'.jsonl'.length), jsonlPath: path.join(dir, name) }));
    }),
  );

  return perDir.flat();
};

/** The transcript of `sessionId`, or null when no project folder holds it; a listing or stat it cannot make rejects. */
const findClaudeTranscript = async (
  workspaceId: string | null,
  sessionId: string,
): Promise<string | null> => {
  const root = claudeProjectsRoot(workspaceId);
  for (const dirName of await claudeProjectDirs(root)) {
    const candidate = path.join(root, dirName, `${sessionId}.jsonl`);
    if ((await agentStat(candidate))?.kind === 'file') return candidate;
  }
  return null;
};

/**
 * Turns `<provider>:<global|wsId>:<sessionId>` into a transcript path. Clients
 * address sessions by key only — no filesystem path crosses the wire — so this
 * is the single place a key becomes a path, and every result is checked against
 * `isAllowedJsonlPathReal` before it is handed back.
 */
export const resolveSessionKey = async (sessionKey: string): Promise<TSessionResolution> => {
  const parts = parseSessionKey(sessionKey);
  if (!parts) return { ok: false, error: 'bad-session-key' };

  const { provider, workspaceId, sessionId } = parts;
  if (!isSupportedProvider(provider)) return { ok: false, error: 'bad-session-key' };
  if (!isSafeSegment(sessionId)) return { ok: false, error: 'bad-session-key' };
  if (workspaceId !== null && !isSafeSegment(workspaceId)) return { ok: false, error: 'bad-session-key' };

  // Codex and grok both key by their own store rather than by the scope
  // segment, so the segment is validated above and then ignored — the same
  // "advisory scope" the API contract documents.
  let jsonlPath: string | null;
  try {
    if (provider === 'codex') {
      jsonlPath = (await findCodexSessionByIdOrFail(sessionId))?.jsonlPath ?? null;
    } else if (provider === 'grok') {
      jsonlPath = (await findGrokSessionByIdOrFail(sessionId))?.jsonlPath ?? null;
    } else if (provider === 'agy') {
      jsonlPath = (await findAgySessionById(sessionId))?.jsonlPath ?? null;
    } else {
      jsonlPath = await findClaudeTranscript(workspaceId, sessionId);
    }
  } catch (error) {
    // A lookup that could not read the store does not know whether the session is there (S5b2-2d).
    return { ok: false, error: 'session-unreadable', code: failureCode(error) };
  }

  if (!jsonlPath) return { ok: false, error: 'session-not-found' };
  if (!(await isAllowedJsonlPathReal(jsonlPath))) return { ok: false, error: 'forbidden-path' };

  return { ok: true, session: { sessionKey, provider, workspaceId, sessionId, jsonlPath } };
};
