import path from 'path';
import type { Stats } from 'fs';
import fsp from 'fs/promises';
import { isSafeSegment, openChecked, PathConfinementError, realOfDeepest, type IVerifiedFile } from '@/lib/confine';
import { agentHome, agentUser, isInsideOrSame, serverHome, serverStateDir } from '@/lib/homes';

const CLAUDE_PROJECTS_DIR = path.join(agentHome(), '.claude', 'projects');
export const CODEX_SESSIONS_DIR = path.join(agentHome(), '.codex', 'sessions');
const WORKSPACES_DIR = path.join(agentHome(), '.purplemux', 'workspaces');
const CLAUDE_HOME_PROJECTS_SEGMENT = path.sep + path.join('claude-home', 'projects') + path.sep;
const GROK_SESSIONS_DIR = path.join(agentHome(), '.grok', 'sessions');
// A remote tab's transcript is read from its local copy (remote-transcript.ts, ADR-0022).
export const REMOTE_TRANSCRIPTS_DIR = path.join(serverHome(), '.purplemux', 'remote-transcripts');
const GROK_HOME_SESSIONS_SEGMENT = path.sep + path.join('grok-home', 'sessions') + path.sep;

// Workspace panes run claude with CLAUDE_CONFIG_DIR under
// ~/.purplemux/workspaces/<id>/claude-home, so their transcripts live there
// rather than in ~/.claude/projects.
const isWorkspaceClaudeJsonlPath = (resolved: string): boolean =>
  resolved.startsWith(WORKSPACES_DIR + path.sep) &&
  resolved.includes(CLAUDE_HOME_PROJECTS_SEGMENT);

// A workspace pane runs grok with GROK_HOME under
// ~/.purplemux/workspaces/<id>/grok-home, so its transcripts live there rather
// than in ~/.grok/sessions.
const isWorkspaceGrokJsonlPath = (resolved: string): boolean =>
  resolved.startsWith(WORKSPACES_DIR + path.sep) &&
  resolved.includes(GROK_HOME_SESSIONS_SEGMENT);

export const isGrokJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved) !== 'updates.jsonl') return false;
  return resolved.startsWith(GROK_SESSIONS_DIR + path.sep) || isWorkspaceGrokJsonlPath(resolved);
};

export const isCodexJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  return resolved.startsWith(CODEX_SESSIONS_DIR + path.sep) && resolved.endsWith('.jsonl');
};

export const isAllowedJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  if (!resolved.endsWith('.jsonl')) return false;
  return (
    resolved.startsWith(CLAUDE_PROJECTS_DIR + path.sep) ||
    resolved.startsWith(REMOTE_TRANSCRIPTS_DIR + path.sep) ||
    resolved.startsWith(CODEX_SESSIONS_DIR + path.sep) ||
    isWorkspaceClaudeJsonlPath(resolved) ||
    resolved.startsWith(GROK_SESSIONS_DIR + path.sep) ||
    isWorkspaceGrokJsonlPath(resolved)
  );
};

/** The fixed roots a transcript may sit under, each judged on its own real path. */
const FIXED_TRANSCRIPT_ROOTS = [CLAUDE_PROJECTS_DIR, REMOTE_TRANSCRIPTS_DIR, CODEX_SESSIONS_DIR, GROK_SESSIONS_DIR];

const realOrSelf = async (p: string): Promise<string> => fsp.realpath(p).catch(() => path.resolve(p));

/**
 * The real paths a transcript may never resolve into (S5e r1 F1): the server's state, and with an agent user the
 * server's whole home. The remote transcripts folder is the one exception: the server keeps those copies itself. In a
 * single-user install the workspaces folder is inside the server's state too, and stays readable under its own rule.
 */
const serverRefusal = async (): Promise<(realPath: string) => boolean> => {
  const user = agentUser();
  const denied = [await realOrSelf(serverStateDir()), ...(user ? [await realOrSelf(serverHome())] : [])];
  const allowed = [await realOrSelf(REMOTE_TRANSCRIPTS_DIR), ...(user ? [] : [await realOrSelf(WORKSPACES_DIR)])];
  return (realPath) => denied.some((root) => isInsideOrSame(root, realPath)) && !allowed.some((root) => isInsideOrSame(root, realPath));
};

/**
 * The real path of an agent-home root, or null when it is refused: with an agent user, a root's real path must stay
 * inside the real agent home (S5e r1 F1), so a root the agents swapped for a link elsewhere reads nothing.
 */
const realAgentRoot = async (root: string): Promise<string | null> => {
  const real = await fsp.realpath(root).catch(() => null);
  if (real === null || !agentUser() || root === REMOTE_TRANSCRIPTS_DIR) return real;
  return isInsideOrSame(await realOrSelf(agentHome()), real) ? real : null;
};

/**
 * The fixed grammar of a workspace transcript below WORKSPACES_DIR (S10 review r1 F4): `<ws>/claude-home/projects/
 * <project>/<session>.jsonl`, or `<ws>/grok-home/sessions/<cwd>/<session>/updates.jsonl`. Each part is one safe name.
 */
const isWorkspaceTranscriptGrammar = (parts: readonly string[]): boolean => {
  if (!parts.every((part) => isSafeSegment(part))) return false;
  if (parts.length === 5) return parts[1] === 'claude-home' && parts[2] === 'projects' && parts[4].endsWith('.jsonl');
  if (parts.length === 6) return parts[1] === 'grok-home' && parts[2] === 'sessions' && parts[5] === 'updates.jsonl';
  return false;
};

/**
 * How the real path of a transcript a request named is judged, or null when the path fails the lexical allow-list. A
 * path under a fixed root must stay, on real paths, inside that root. A workspace transcript must keep the fixed
 * grammar, and its real path must be exactly the real WORKSPACES_DIR joined with the same names: a link anywhere below
 * WORKSPACES_DIR, a linked claude-home or projects folder included, is refused.
 */
const transcriptRealCheck = async (resolved: string): Promise<((realPath: string) => boolean) | null> => {
  if (!resolved.endsWith('.jsonl')) return null;
  const refused = await serverRefusal();
  const fixed = FIXED_TRANSCRIPT_ROOTS.find((root) => resolved.startsWith(root + path.sep));
  if (fixed) {
    const realRoot = await realAgentRoot(fixed);
    return realRoot ? (realPath) => realPath.startsWith(realRoot + path.sep) && !refused(realPath) : null;
  }
  if (!resolved.startsWith(WORKSPACES_DIR + path.sep)) return null;
  const parts = path.relative(WORKSPACES_DIR, resolved).split(path.sep);
  if (!isWorkspaceTranscriptGrammar(parts)) return null;
  const realWorkspaces = await realAgentRoot(WORKSPACES_DIR);
  return realWorkspaces ? (realPath) => realPath === path.join(realWorkspaces, ...parts) && !refused(realPath) : null;
};

/**
 * S10: a transcript path a request names passes only when it is a string with no NUL, passes the lexical allow-list,
 * and its real path (the deepest existing part's, for a file not yet written) passes `transcriptRealCheck`.
 */
export const isAllowedJsonlPathReal = async (filePath: unknown): Promise<boolean> => {
  if (typeof filePath !== 'string' || filePath.includes('\0') || !isAllowedJsonlPath(filePath)) return false;
  const resolved = path.resolve(filePath);
  const accept = await transcriptRealCheck(resolved);
  return accept !== null && accept(await realOfDeepest(resolved, path.parse(resolved).root));
};

/**
 * Opens a transcript a request named and judges the OPENED descriptor with the same rule (S10 review r1 F3), so a
 * folder swapped for a link after the path check is refused. Throws a PathConfinementError when refused, and the
 * open's own error (ENOENT) when the file is missing.
 */
export const openTranscript = async (filePath: unknown): Promise<IVerifiedFile> => {
  if (!(await isAllowedJsonlPathReal(filePath))) throw new PathConfinementError('outside-root', 'transcript roots');
  const accept = await transcriptRealCheck(path.resolve(filePath as string));
  return openChecked(filePath, (realPath) => accept !== null && accept(realPath), 'transcript roots');
};

/**
 * Runs `read` on a transcript a request named, through the verified descriptor: `read` gets a path that names the
 * OPENED file (its /proc/self/fd link on Linux), never the request's path, and the descriptor stays open until it
 * ends. Without /proc the request's path is given, and is judged again (dev and ino) after the read.
 */
export const withVerifiedTranscript = async <T>(filePath: unknown, read: (ioPath: string, stat: Stats) => Promise<T>): Promise<T> => {
  const { handle, stat } = await openTranscript(filePath);
  try {
    const procPath = `/proc/self/fd/${handle.fd}`;
    const onProc = await fsp.access(procPath).then(() => true, () => false);
    const result = await read(onProc ? procPath : (filePath as string), stat);
    if (!onProc) {
      const after = await fsp.stat(filePath as string);
      if (after.dev !== stat.dev || after.ino !== stat.ino) throw new PathConfinementError('symlink-escape', 'transcript roots');
    }
    return result;
  } finally {
    await handle.close();
  }
};
