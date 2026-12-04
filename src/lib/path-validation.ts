import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_FILES, readRuleJudge } from '@/lib/agent-side/local-files';
import type { IAgentFilePin, IAgentReadRule } from '@/lib/agent-side/types';
import { isSafeSegment, realOfDeepest } from '@/lib/confine';
import { agentHome, agentUser, realOrSelf, serverHome, serverStateDir } from '@/lib/homes';
import { refusedTranscriptSource, transcriptSourceWith, type ITranscriptSource } from '@/lib/transcript-source';

/**
 * The transcript folders, from the homes as they are now (S5b2-2a): `agentHome()` and `serverHome()` resolve on each
 * call, so a rule follows PMUX_AGENT_USER and HOME rather than the values the module saw when it loaded.
 */
const transcriptDirs = () => {
  const agent = agentHome();
  return {
    claudeProjects: path.join(agent, '.claude', 'projects'),
    codexSessions: path.join(agent, '.codex', 'sessions'),
    grokSessions: path.join(agent, '.grok', 'sessions'),
    workspaces: path.join(agent, '.purplemux', 'workspaces'),
    // A remote tab's transcript is read from its local copy (remote-transcript.ts, ADR-0022).
    remote: path.join(serverHome(), '.purplemux', 'remote-transcripts'),
  };
};

/** The Codex sessions folder when this module loaded (its importers' value, unchanged). */
export const CODEX_SESSIONS_DIR = transcriptDirs().codexSessions;
/** The remote transcript copies folder when this module loaded (its importers' value, unchanged). */
export const REMOTE_TRANSCRIPTS_DIR = transcriptDirs().remote;
/**
 * `resolved` lies below `root`: by its words, or below the root's real path. A Codex hook names its transcript by the
 * real path through a linked ~/.codex, and the status manager takes it so (S10 review r1 F7); its reads must not blank
 * (#147 review r1 (4)). The rule still judges the opened file's real path against the root's real path.
 */
const underRoot = (resolved: string, root: string): boolean =>
  resolved.startsWith(root + path.sep) || resolved.startsWith(realOrSelf(root) + path.sep);

const CLAUDE_HOME_PROJECTS_SEGMENT = path.sep + path.join('claude-home', 'projects') + path.sep;
const GROK_HOME_SESSIONS_SEGMENT = path.sep + path.join('grok-home', 'sessions') + path.sep;

// Workspace panes run claude with CLAUDE_CONFIG_DIR under
// ~/.purplemux/workspaces/<id>/claude-home, so their transcripts live there
// rather than in ~/.claude/projects.
const isWorkspaceClaudeJsonlPath = (resolved: string): boolean =>
  resolved.startsWith(transcriptDirs().workspaces + path.sep) &&
  resolved.includes(CLAUDE_HOME_PROJECTS_SEGMENT);

// A workspace pane runs grok with GROK_HOME under
// ~/.purplemux/workspaces/<id>/grok-home, so its transcripts live there rather
// than in ~/.grok/sessions.
const isWorkspaceGrokJsonlPath = (resolved: string): boolean =>
  resolved.startsWith(transcriptDirs().workspaces + path.sep) &&
  resolved.includes(GROK_HOME_SESSIONS_SEGMENT);

export const isGrokJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  if (path.basename(resolved) !== 'updates.jsonl') return false;
  return underRoot(resolved, transcriptDirs().grokSessions) || isWorkspaceGrokJsonlPath(resolved);
};

export const isCodexJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  return underRoot(resolved, transcriptDirs().codexSessions) && resolved.endsWith('.jsonl');
};

export const isAllowedJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  if (!resolved.endsWith('.jsonl')) return false;
  const dirs = transcriptDirs();
  return (
    underRoot(resolved, dirs.claudeProjects) ||
    underRoot(resolved, dirs.remote) ||
    underRoot(resolved, dirs.codexSessions) ||
    isWorkspaceClaudeJsonlPath(resolved) ||
    underRoot(resolved, dirs.grokSessions) ||
    isWorkspaceGrokJsonlPath(resolved)
  );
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
 * The rule a transcript a request named is read under (S10, S5e; as plain data since S5b2-2a), or null when the path
 * fails the lexical allow-list or the workspace grammar:
 * - a path under a fixed root must stay, on real paths, inside that root;
 * - a workspace transcript's real path must be exactly the real WORKSPACES_DIR joined with the same names, so a link
 *   anywhere below WORKSPACES_DIR (a linked claude-home or projects folder included) is refused;
 * - with an agent user, an agent-home root's real path must stay inside the real agent home (S5e r1 F1);
 * - the server's state, and with an agent user the server's whole home, are refused, except the remote transcripts
 *   folder (the server keeps those copies itself) and, in a single-user install, the workspaces folder.
 */
export const transcriptReadRule = (filePath: unknown): IAgentReadRule | null => {
  if (typeof filePath !== 'string' || filePath.includes('\0') || !isAllowedJsonlPath(filePath)) return null;
  const resolved = path.resolve(filePath);
  const user = agentUser();
  const dirs = transcriptDirs();
  const refusals = {
    denied: [serverStateDir(), ...(user ? [serverHome()] : [])],
    allowed: [dirs.remote, ...(user ? [] : [dirs.workspaces])],
  };
  const fixed = [dirs.claudeProjects, dirs.remote, dirs.codexSessions, dirs.grokSessions]
    .find((root) => underRoot(resolved, root));
  if (fixed) return { root: fixed, ...(user && fixed !== dirs.remote ? { home: agentHome() } : {}), ...refusals };
  if (!resolved.startsWith(dirs.workspaces + path.sep)) return null;
  const parts = path.relative(dirs.workspaces, resolved).split(path.sep);
  if (!isWorkspaceTranscriptGrammar(parts)) return null;
  return { root: dirs.workspaces, rel: parts, ...(user ? { home: agentHome() } : {}), ...refusals };
};

/**
 * S10: a transcript path a request names passes only when it has a rule (`transcriptReadRule`) and its real path (the
 * deepest existing part's, for a file not yet written) passes that rule, judged by the agent side's one judge.
 */
export const isAllowedJsonlPathReal = async (filePath: unknown): Promise<boolean> => {
  const rule = transcriptReadRule(filePath);
  if (rule === null) return false;
  const resolved = path.resolve(filePath as string);
  return (await readRuleJudge(rule))(await realOfDeepest(resolved, path.parse(resolved).root));
};

/**
 * The source that reads a transcript (S5b2-2a): every read is a tail through the agent side, judged on the opened
 * descriptor under `transcriptReadRule` and checked against `pin`. A remote tab's local copy is the server's own file,
 * so it is read by the server, never the agent side (consult ruling 7). For a path with no rule, every read rejects
 * with a PathConfinementError.
 */
export const transcriptSource = (filePath: unknown, pin: IAgentFilePin | null = null): ITranscriptSource => {
  const rule = transcriptReadRule(filePath);
  if (rule === null) return refusedTranscriptSource(String(filePath), 'transcript roots');
  const files = rule.root === transcriptDirs().remote ? () => LOCAL_AGENT_FILES : () => agentSide().files;
  return transcriptSourceWith(path.resolve(filePath as string), rule, files, pin);
};
