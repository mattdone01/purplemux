import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { agentRealOfDeepest } from '@/lib/agent-real-path';
import { LOCAL_AGENT_FILES, ruleJudgeWith, type IRuleReals } from '@/lib/agent-side/local-files';
import type { IAgentDirEntry, IAgentFilePin, IAgentFiles, IAgentReadRule, IAgentStat } from '@/lib/agent-side/types';
import { isSafeSegment } from '@/lib/confine';
import { agentHome, agentUser, realOrSelf, serverHome, serverStateDir } from '@/lib/homes';
import { fillRootReals, knownRootRealPath, refreshRootReal, refreshRootRealSoon } from '@/lib/transcript-root-reals';
import {
  failureCode, isAbsentRead, refusedTranscriptSource, transcriptSourceWith, type ITranscriptSource,
} from '@/lib/transcript-source';

/** The remote transcript copies folder, the server's own (remote-transcript.ts, ADR-0022), from the server's home now. */
const remoteCopiesDir = (): string => path.join(serverHome(), '.purplemux', 'remote-transcripts');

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
    agyBrain: path.join(agent, '.gemini', 'antigravity-cli', 'brain'),
    workspaces: path.join(agent, '.purplemux', 'workspaces'),
    // A remote tab's transcript is read from its local copy (remote-transcript.ts, ADR-0022).
    remote: remoteCopiesDir(),
  };
};

/** The Codex sessions folder when this module loaded (its importers' value, unchanged). */
export const CODEX_SESSIONS_DIR = transcriptDirs().codexSessions;
/** The remote transcript copies folder when this module loaded (its importers' value, unchanged). */
export const REMOTE_TRANSCRIPTS_DIR = transcriptDirs().remote;
/**
 * `resolved` lies below the agent root `root`: by its words, or below the root's real path. A Codex hook names its
 * transcript by the real path through a linked ~/.codex, and the status manager takes it so (S10 review r1 F7); its
 * reads must not blank (#147 review r1 (4)). The real path is the one the agent side last resolved
 * (transcript-root-reals.ts, S5b2-2d part 7c-2); until it is known, only the words count. The rule's root stays the
 * words root, and the agent side judges the opened file's real path against the root's real path.
 */
const underRoot = (resolved: string, root: string): boolean => {
  const real = knownRootRealPath(root);
  return resolved.startsWith(root + path.sep) || (real !== null && resolved.startsWith(real + path.sep));
};

/** `resolved` lies below the remote copies folder, the server's own: by its words, or below its real path. */
const underRemoteCopies = (resolved: string): boolean => {
  const remote = remoteCopiesDir();
  return resolved.startsWith(remote + path.sep) || resolved.startsWith(realOrSelf(remote) + path.sep);
};

/** The agent roots a transcript lies under (the remote copies are the server's own). */
const agentTranscriptRoots = (): string[] => {
  const dirs = transcriptDirs();
  return [dirs.claudeProjects, dirs.codexSessions, dirs.grokSessions, dirs.agyBrain];
};

/**
 * Resolves each agent transcript root's real path through the agent side, each at most ROOT_REAL_TIMEOUT_MS (S5b2-2d
 * part 7c-2): the server's boot awaits it once the agent side is in place. A root whose answer came late is asked once
 * more in the background (fillRootReals). It never rejects.
 */
export const fillTranscriptRootReals = (): Promise<void> => fillRootReals(agentTranscriptRoots());

/** Asks again for the codex sessions root's real path (a codex hook whose path is not under it by the words known). */
export const refreshCodexRootReal = (): Promise<unknown> => refreshRootReal(transcriptDirs().codexSessions);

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

export const isAgyJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  const base = path.basename(resolved);
  return (base === 'transcript.jsonl' || base === 'transcript_full.jsonl')
    && underRoot(resolved, transcriptDirs().agyBrain);
};

export const isAllowedJsonlPath = (filePath: string): boolean => {
  const resolved = path.resolve(filePath);
  if (!resolved.endsWith('.jsonl')) return false;
  const dirs = transcriptDirs();
  return (
    underRoot(resolved, dirs.claudeProjects) ||
    underRemoteCopies(resolved) ||
    underRoot(resolved, dirs.codexSessions) ||
    isWorkspaceClaudeJsonlPath(resolved) ||
    underRoot(resolved, dirs.grokSessions) ||
    isWorkspaceGrokJsonlPath(resolved) ||
    isAgyJsonlPath(resolved)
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
  // The remote copies first (#210 r2 (1)): an agent root linked over them never takes a copy's path, which the server
  // reads with its own files.
  const fixed = underRemoteCopies(resolved)
    ? dirs.remote
    : [dirs.claudeProjects, dirs.codexSessions, dirs.grokSessions, dirs.agyBrain].find((root) => underRoot(resolved, root));
  if (fixed) return { root: fixed, ...(user && fixed !== dirs.remote ? { home: agentHome() } : {}), ...refusals };
  if (!resolved.startsWith(dirs.workspaces + path.sep)) return null;
  const parts = path.relative(dirs.workspaces, resolved).split(path.sep);
  if (!isWorkspaceTranscriptGrammar(parts)) return null;
  return workspaceRule(parts);
};

/** The rule of a workspace file named by `parts` below WORKSPACES_DIR: exactly that real path, with the refusals. */
const workspaceRule = (parts: readonly string[]): IAgentReadRule => {
  const user = agentUser();
  const dirs = transcriptDirs();
  return {
    root: dirs.workspaces,
    rel: parts,
    ...(user ? { home: agentHome() } : {}),
    denied: [serverStateDir(), ...(user ? [serverHome()] : [])],
    allowed: [dirs.remote, ...(user ? [] : [dirs.workspaces])],
  };
};

/**
 * Whether `parts` below WORKSPACES_DIR name a Claude subagent transcript: `<ws>/claude-home/projects/<project>/
 * <session>/subagents/.../<name>.jsonl`, each part one safe name.
 */
const isWorkspaceSubagentGrammar = (parts: readonly string[]): boolean =>
  parts.length >= 7 && parts.length <= 12 && parts.every((part) => isSafeSegment(part)) && parts[1] === 'claude-home'
  && parts[2] === 'projects' && parts[5] === 'subagents' && parts[parts.length - 1].endsWith('.jsonl');

/**
 * The source of a Claude subagent transcript (S5b2-2c): `<projects>/<project>/<session>/subagents/**.jsonl`. The server
 * lists these itself; a request never names one. Under a fixed root `transcriptSource` reads it; under a workspace
 * claude-home the rule names exactly that file, as a workspace transcript's rule does. Any other path is refused.
 */
export const claudeSubagentSource = (file: string): ITranscriptSource => {
  const resolved = path.resolve(file);
  const dirs = transcriptDirs();
  if (resolved.startsWith(dirs.workspaces + path.sep)) {
    const parts = path.relative(dirs.workspaces, resolved).split(path.sep);
    if (isWorkspaceSubagentGrammar(parts)) return transcriptSourceWith(resolved, workspaceRule(parts), () => agentSide().files);
  }
  return transcriptSource(resolved);
};

/**
 * Whose fs resolves the paths of a rule, as transcriptSource reads under it: a remote tab's copy is the server's own file
 * (the agents' user cannot enter the server's state in service-user mode, #210 r1 (1)); every other root is the agents'.
 */
const filesOfRule = (rule: IAgentReadRule): IAgentFiles => (rule.root === transcriptDirs().remote ? LOCAL_AGENT_FILES : agentSide().files);

/** The real paths of a rule's folders through `files`: the judge of that side's own tail sees the same. */
const ruleRealsThrough = (files: IAgentFiles): IRuleReals => ({
  strict: (p) => files.realpath(path.resolve(p)).catch(() => null),
  orSelf: (p) => files.realpath(path.resolve(p)).catch(() => path.resolve(p)),
});

/**
 * The real path of `file` through `files`, or of its deepest existing part with the rest appended: a file not written
 * yet is judged through its folder (as confine.ts realOfDeepest). The walk stops at the rule's root, by its words or its
 * real path known (#210 r1 (7)): a missing root answers the path itself, which no rule of that root passes. An error
 * other than ENOENT rejects. The one walk of `agent-real-path.ts` (S5b2-2d part 7c-4).
 */
const realOfDeepestThrough = (files: IAgentFiles, file: string, rule: IAgentReadRule): Promise<string> =>
  agentRealOfDeepest(file, {
    files,
    stopAt: [rule.root, knownRootRealPath(rule.root)].filter((root): root is string => root !== null),
  });

/**
 * S10: a transcript path a request names passes only when it has a rule (`transcriptReadRule`) and its real path (the
 * deepest existing part's, for a file not yet written) passes that rule, judged with the real paths of the side that
 * reads it: the agent side, or the server for a remote tab's copy (S5b2-2d part 7c-2). A path that has no rule by the roots' real paths known asks for them again, at most once
 * in ROOT_REFRESH_INTERVAL_MS, and is checked once more. A check the agent side cannot make refuses.
 */
export const isAllowedJsonlPathReal = async (filePath: unknown): Promise<boolean> => {
  let rule = transcriptReadRule(filePath);
  if (rule === null && typeof filePath === 'string' && filePath.endsWith('.jsonl') && !filePath.includes('\0')) {
    await Promise.all(agentTranscriptRoots().map((root) => refreshRootRealSoon(root)));
    rule = transcriptReadRule(filePath);
  }
  if (rule === null) return false;
  try {
    const files = filesOfRule(rule);
    return (await ruleJudgeWith(rule, ruleRealsThrough(files)))(await realOfDeepestThrough(files, filePath as string, rule));
  } catch {
    return false;
  }
};

/** The folders no agent-file read may reach (the server's state; with an agent user, the server's home), and the exception. */
export const agentReadLimits = (): Pick<IAgentReadRule, 'denied' | 'allowed'> => {
  const user = agentUser();
  return { denied: [serverStateDir(), ...(user ? [serverHome()] : [])], allowed: user ? [] : [transcriptDirs().workspaces] };
};

/**
 * The rule for one agent-home file that is not a transcript (S5b2-2c): exactly `file` (a link in its last part, or a
 * folder swapped for a link, is refused), never in the server's state and, with an agent user, never in the server's
 * home; in a single-user install the workspaces folder (the agents' claude-home and grok-home) stays readable, as
 * `transcriptReadRule` allows it. `home`: the file's folder must also lie in the agent home.
 *
 * S5b2-2d: `within` admits any file strictly inside that folder (a workspace directory, for a project's settings) in
 * place of exactly `file`. `link` lets the file be a link whose final target, through any chain of links, is inside the
 * agent home (a dotfile manager's link) and in no denied folder (`IAgentReadRule.linkHome`).
 */
export const agentFileReadRule = (file: string, options: IAgentFileReadOptions = {}): IAgentReadRule => {
  const resolved = path.resolve(file);
  return {
    ...(options.within !== undefined ? { root: path.resolve(options.within) } : { root: path.dirname(resolved), rel: [path.basename(resolved)] }),
    ...(options.home ? { home: agentHome() } : {}),
    ...agentReadLimits(),
    ...(options.link ? { linkHome: agentHome() } : {}),
  };
};

/** The options of `agentFileReadRule` and `agentFileSource`. */
export interface IAgentFileReadOptions {
  home?: boolean;
  within?: string;
  link?: boolean;
}

/**
 * The rule for a file anywhere under `root` that an agent wrote (S5b2-2d: a party record): the opened file's real path
 * strictly inside the root's real path, with the limits of `agentFileReadRule`.
 */
export const agentTreeReadRule = (root: string): IAgentReadRule => ({ root: path.resolve(root), ...agentReadLimits() });

/**
 * Like `agentTreeReadRule`, and in a single-user install also exempts an admin-configured root strictly inside
 * `serverStateDir()` (such as `~/.purplemux/party-records`) once the agent side confirms every directory segment below
 * `serverStateDir()` down to `root` is a real directory, never a symbolic link (mirroring `uploadSource` and
 * `handoff-path.ts` `exemptSeats`).
 */
export const agentTreeReadRuleFor = async (
  root: string,
  io: Pick<IAgentFiles, 'stat'>,
): Promise<IAgentReadRule> => {
  const resolvedRoot = path.resolve(root);
  const limits = agentReadLimits();
  if (agentUser() === undefined) {
    const state = path.resolve(serverStateDir());
    if (resolvedRoot !== state && resolvedRoot.startsWith(state + path.sep)) {
      let current = state;
      let allDirs = true;
      for (const part of path.relative(state, resolvedRoot).split(path.sep)) {
        current = path.join(/* turbopackIgnore: true */ current, part);
        const st = await io.stat(current, { follow: false }).catch(() => null);
        if (!st || st.kind !== 'dir') {
          allDirs = false;
          break;
        }
      }
      if (allDirs) {
        return {
          root: resolvedRoot,
          denied: limits.denied,
          allowed: [...(limits.allowed ?? []), resolvedRoot],
        };
      }
    }
  }
  return { root: resolvedRoot, ...limits };
};

/**
 * The source that reads one agent-home file that is not a transcript (S5b2-2c), through the agent side's tail under
 * `agentFileReadRule`: bounded reads, each judged on the opened descriptor and checked against the source's pin.
 */
export const agentFileSource = (file: string, options: IAgentFileReadOptions = {}): ITranscriptSource =>
  transcriptSourceWith(path.resolve(file), agentFileReadRule(file, options), () => agentSide().files);

/** Whether an agent-side call failed because the path is not there (ENOENT, ENOTDIR). */
export const isAbsentPath = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * The entries of an agent-home folder, listed by the agent side (S5b2-2c): an absent folder has none; any other
 * failure (a refusal, an agent side that is down) rejects, so a caller never reads it as an empty folder.
 */
export const agentDirEntries = async (dir: string): Promise<IAgentDirEntry[]> => {
  try {
    return await agentSide().files.list(path.resolve(dir));
  } catch (error) {
    if (isAbsentPath(error)) return [];
    throw error;
  }
};

/** The stat of an agent-home path through the agent side (links followed), or null when it is absent; else rejects. */
export const agentStat = async (file: string): Promise<IAgentStat | null> => {
  try {
    return await agentSide().files.stat(path.resolve(file));
  } catch (error) {
    if (isAbsentPath(error)) return null;
    throw error;
  }
};

/** The real path of an agent-home path as the agents' user resolves it, or null when it is absent; else rejects. */
export const agentRealpath = async (file: string): Promise<string | null> => {
  try {
    return await agentSide().files.realpath(path.resolve(file));
  } catch (error) {
    if (isAbsentPath(error)) return null;
    throw error;
  }
};

/**
 * The source that reads an upload (S5b2-2d part 7a): the opened file's real path strictly inside the uploads root's, a
 * link in its last part refused, the limits of `agentFileReadRule`. With an agent user the root's real path must stay in
 * the agent home; in a single-user install the uploads root lies in the server's state folder, so it is the exception.
 */
export const uploadSource = (root: string, file: string): ITranscriptSource => {
  const limits = agentReadLimits();
  const rule: IAgentReadRule = agentUser() ? { root, home: agentHome(), ...limits } : { root, ...limits, allowed: [root] };
  return transcriptSourceWith(file, rule, () => agentSide().files);
};

/**
 * Whether an agent-home path is there, asked of the agent side (S5b2-2d; the 2d-4 consult ruling): true, false when
 * absent (ENOENT, ENOTDIR), or the code of a stat the side could not make, never false for it.
 */
export const agentPresence = async (file: string): Promise<boolean | { code: string }> => {
  try {
    return (await agentStat(file)) !== null;
  } catch (error) {
    return { code: failureCode(error) };
  }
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

/** Whether a transcript is there (S5b2-2d). */
export type TTranscriptPresence = 'present' | 'absent' | 'unreadable';

/**
 * Whether a transcript is there, by a zero-byte read through its source (the agent side, or the server for a remote
 * tab's copy): `absent` only for a file not there; a refusal or an agent side that is down is `unreadable`, never
 * absent.
 */
export const transcriptPresence = async (filePath: string): Promise<TTranscriptPresence> => {
  const source = transcriptSource(filePath);
  try {
    await source.tail(0, 0);
    return 'present';
  } catch (error) {
    return isAbsentRead(source, error) ? 'absent' : 'unreadable';
  }
};
