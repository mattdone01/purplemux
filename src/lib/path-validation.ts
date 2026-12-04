import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_FILES, readRuleJudge } from '@/lib/agent-side/local-files';
import type { IAgentFilePin, IAgentReadRule } from '@/lib/agent-side/types';
import { isSafeSegment, realOfDeepest } from '@/lib/confine';
import { agentHome, agentUser, serverHome, serverStateDir } from '@/lib/homes';
import { refusedTranscriptSource, transcriptSourceWith, type ITranscriptSource } from '@/lib/transcript-source';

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
  const refusals = {
    denied: [serverStateDir(), ...(user ? [serverHome()] : [])],
    allowed: [REMOTE_TRANSCRIPTS_DIR, ...(user ? [] : [WORKSPACES_DIR])],
  };
  const fixed = FIXED_TRANSCRIPT_ROOTS.find((root) => resolved.startsWith(root + path.sep));
  if (fixed) return { root: fixed, ...(user && fixed !== REMOTE_TRANSCRIPTS_DIR ? { home: agentHome() } : {}), ...refusals };
  if (!resolved.startsWith(WORKSPACES_DIR + path.sep)) return null;
  const parts = path.relative(WORKSPACES_DIR, resolved).split(path.sep);
  if (!isWorkspaceTranscriptGrammar(parts)) return null;
  return { root: WORKSPACES_DIR, rel: parts, ...(user ? { home: agentHome() } : {}), ...refusals };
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
  const files = rule.root === REMOTE_TRANSCRIPTS_DIR ? () => LOCAL_AGENT_FILES : () => agentSide().files;
  return transcriptSourceWith(path.resolve(filePath as string), rule, files, pin);
};
