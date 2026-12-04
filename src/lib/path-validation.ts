import path from 'path';
import os from 'os';
import { realpathInside } from '@/lib/confine';

const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');
export const CODEX_SESSIONS_DIR = path.join(os.homedir(), '.codex', 'sessions');
const WORKSPACES_DIR = path.join(os.homedir(), '.purplemux', 'workspaces');
const CLAUDE_HOME_PROJECTS_SEGMENT = path.sep + path.join('claude-home', 'projects') + path.sep;
const GROK_SESSIONS_DIR = path.join(os.homedir(), '.grok', 'sessions');
// A remote tab's transcript is read from its local copy (remote-transcript.ts, ADR-0022).
const REMOTE_TRANSCRIPTS_DIR = path.join(os.homedir(), '.purplemux', 'remote-transcripts');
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

/** The transcript root a lexically allowed path sits under: one of the fixed roots, or a workspace's own projects or sessions folder. */
const transcriptRootOf = (resolved: string): string | null => {
  for (const root of [CLAUDE_PROJECTS_DIR, REMOTE_TRANSCRIPTS_DIR, CODEX_SESSIONS_DIR, GROK_SESSIONS_DIR]) {
    if (resolved.startsWith(root + path.sep)) return root;
  }
  if (!resolved.startsWith(WORKSPACES_DIR + path.sep)) return null;
  for (const segment of [CLAUDE_HOME_PROJECTS_SEGMENT, GROK_HOME_SESSIONS_SEGMENT]) {
    const at = resolved.indexOf(segment);
    if (at >= 0) return resolved.slice(0, at + segment.length - 1);
  }
  return null;
};

/**
 * S10: `isAllowedJsonlPath` on real paths. A path a request names passes only when it is a string with no NUL, passes
 * the lexical allow-list, and its real path (every symlink resolved) stays inside the real path of the root it named.
 * A link in a transcript folder that leads out of it is refused.
 */
export const isAllowedJsonlPathReal = async (filePath: unknown): Promise<boolean> => {
  if (typeof filePath !== 'string' || filePath.includes('\0') || !isAllowedJsonlPath(filePath)) return false;
  const resolved = path.resolve(filePath);
  const root = transcriptRootOf(resolved);
  return root !== null && realpathInside(root, resolved);
};
