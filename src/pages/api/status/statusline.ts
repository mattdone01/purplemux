import type { NextApiRequest, NextApiResponse } from 'next';
import path from 'path';
import { agentSide } from '@/lib/agent-side';
import type { IAgentExecError } from '@/lib/agent-side/types';
import { authorizeStatusPost, measuredOf, sendStatusRefusal } from '@/lib/status-auth';
import { writeProviderRateLimits } from '@/lib/rate-limits-cache';
import { writeSessionStats, readSessionStats } from '@/lib/session-stats';
import { broadcastSessionStats } from '@/lib/timeline-server';
import { createLogger } from '@/lib/logger';
import { getStatusManager } from '@/lib/status-manager';
import { isPathConfinementError, PATH_CONFINEMENT_CODE } from '@/lib/confine';
import { getWorkspaces } from '@/lib/workspace-store';
import type { ISessionStats } from '@/types/timeline';
import { agentHome, isInsideOrSame } from '@/lib/homes';
import { agentFileSource, agentStat, type IAgentFileReadOptions } from '@/lib/path-validation';
import { failureCode, isAbsentRead, transcriptText } from '@/lib/transcript-source';
import { isAgentSideDown } from '@/lib/agent-side';

const log = createLogger('statusline');

interface IClaudeStatusInput {
  session_id?: string;
  transcript_path?: string;
  model?: { id?: string; display_name?: string };
  workspace?: { project_dir?: string };
  rate_limits?: {
    five_hour?: { used_percentage: number; resets_at: number } | null;
    seven_day?: { used_percentage: number; resets_at: number } | null;
  };
  context_window?: {
    used_percentage?: number;
    remaining_percentage?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    current_usage?: {
      input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
      output_tokens?: number;
    };
  };
  cost?: {
    total_cost_usd?: number;
    total_duration_ms?: number;
    total_duration_api_ms?: number;
  };
  exceeds_200k_tokens?: boolean;
}

/** A settings file the agent side could not read: the command it names is unknown, so none runs (S5b2-2d). */
export class StatusLineSettingsUnreadableError extends Error {
  constructor(readonly file: string, readonly code: string) {
    super(`statusline settings unreadable: ${file} (${code})`);
    this.name = 'StatusLineSettingsUnreadableError';
  }
}

/**
 * One settings file's read: its text, absent, refused by its rule (`refused`: placed outside the rule's folder, or a
 * link out of the agent home), or unreadable with its code.
 */
type TSettingsRead =
  | { kind: 'read'; value: string }
  | { kind: 'absent' }
  | { kind: 'refused' }
  | { kind: 'unreadable'; code: string };

/**
 * One settings file, read through the agent side (S5b2-2d). A file that is not there, or anything but a file in its
 * place, is absent. A final link may point anywhere inside the agent home (a dotfile manager's link); a link out of it,
 * or into the server's state, is refused, as is a file outside the rule's folder. The decision reads only the error's
 * code and a stat, never the refusal's reason, which the runner protocol does not carry.
 */
const readSettings = async (file: string, options: IAgentFileReadOptions): Promise<TSettingsRead> => {
  const source = agentFileSource(file, { ...options, link: true });
  try {
    return { kind: 'read', value: await transcriptText(source) };
  } catch (error) {
    if (!isAgentSideDown(error) && isAbsentRead(source, error)) return { kind: 'absent' };
    if (!isPathConfinementError(error)) return { kind: 'unreadable', code: failureCode(error) };
  }
  // A refusal: a folder (or anything but a file) in the file's place is absent, as the read skipped it before.
  try {
    const stat = await agentStat(file);
    return stat === null || stat.kind !== 'file' ? { kind: 'absent' } : { kind: 'refused' };
  } catch (error) {
    return { kind: 'unreadable', code: failureCode(error) };
  }
};

/**
 * The last unreadable code logged per settings file (S5b2-2d): the route runs on each status tick of every tab, so a
 * file is logged once per code, and its entry clears only when that file reads cleanly.
 */
const loggedUnreadable = new Map<string, string>();

const settingsRead = (file: string) => { loggedUnreadable.delete(file); };

/** Logs an unreadable settings file once per code, and throws: a later file never names the command in its place. */
const settingsUnreadable = (file: string, code: string, linkedOut: boolean): never => {
  if (loggedUnreadable.get(file) !== code) {
    loggedUnreadable.set(file, code);
    if (linkedOut) {
      log.warn({ file, code }, 'statusline settings file is outside the agent home (it, or its folder, links out of it): '
        + 'no user command runs. Keep the file, or the target of its link, inside the agent home.');
    } else {
      log.warn({ file, code }, 'statusline settings unreadable: no user command runs');
    }
  }
  throw new StatusLineSettingsUnreadableError(file, code);
};

/** The command one settings text names, or null when it names none or does not parse. */
const commandIn = (raw: string): string | null => {
  try {
    const cmd = JSON.parse(raw)?.statusLine?.command;
    return typeof cmd === 'string' && cmd.trim() ? cmd : null;
  } catch {
    return null;
  }
};

const PROJECT_SETTINGS = ['settings.local.json', 'settings.json'] as const;

/**
 * The command a project's `.claude/settings*.json` names. Its files are read only inside a registered workspace
 * directory, on real paths (S10): each is read through the agent side with a workspace directory as its rule's root,
 * so the agent side judges the opened file (S5b2-2d), never the server. A file placed outside every directory is not
 * read and the project names no command; a file the side cannot read rejects (StatusLineSettingsUnreadableError).
 */
export const readProjectStatusLineCommand = async (
  projectDir: unknown,
  directories: () => Promise<readonly string[]>,
): Promise<string | null> => {
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return null;
  const resolved = path.resolve(projectDir);
  // The directory that holds the project by name is tried first: it is the one that usually admits it.
  const ordered = [...await directories()].sort((a, b) =>
    Number(isInsideOrSame(path.resolve(b), resolved)) - Number(isInsideOrSame(path.resolve(a), resolved)));
  for (const name of PROJECT_SETTINGS) {
    const file = path.join(resolved, '.claude', name);
    let placed = false;
    for (const directory of ordered) {
      const read = await readSettings(file, { within: directory });
      // Refused by a directory that does not hold the project by name: another may hold its real path (a link to it).
      if (read.kind === 'refused' && !isInsideOrSame(path.resolve(directory), resolved)) continue;
      placed = true;
      // Refused where the project sits by name: a link out of the directory or of the agent home, never read.
      if (read.kind === 'refused') settingsUnreadable(file, PATH_CONFINEMENT_CODE, true);
      if (read.kind === 'unreadable') settingsUnreadable(file, read.code, false);
      settingsRead(file);
      const cmd = read.kind === 'read' ? commandIn(read.value) : null;
      if (cmd) return cmd;
      break;
    }
    if (!placed) {
      log.warn({ projectDir }, 'statusline project_dir is outside every workspace directory: its settings are not read');
      return null;
    }
  }
  return null;
};

const workspaceDirectories = async (): Promise<string[]> =>
  (await getWorkspaces()).workspaces.flatMap((workspace) => workspace.directories ?? []);

/**
 * The statusLine command in force: the project's local settings, its settings, then the user's own (S5b2-2d: read
 * through the agent side). A file that cannot be read stops the search with a StatusLineSettingsUnreadableError.
 */
export const readUserStatusLineCommand = async (input: IClaudeStatusInput): Promise<string | null> => {
  const fromProject = await readProjectStatusLineCommand(input.workspace?.project_dir, workspaceDirectories);
  if (fromProject) return fromProject;
  const userSettings = path.join(agentHome(), '.claude', 'settings.json');
  const read = await readSettings(userSettings, { home: true });
  // The user's file sits exactly where its rule places it: a refusal is a link out of the agent home.
  if (read.kind === 'refused') return settingsUnreadable(userSettings, PATH_CONFINEMENT_CODE, true);
  if (read.kind === 'unreadable') return settingsUnreadable(userSettings, read.code, false);
  settingsRead(userSettings);
  return read.kind === 'read' ? commandIn(read.value) : null;
};

/** A status line is one line of text: 1 MiB bounds a command that floods its stdout (S5a r1 F1). */
const STATUS_LINE_MAX_BUFFER = 1024 * 1024;
/**
 * statusline.sh stops waiting for this route after 2 s (`curl --max-time 2`), so a command past 5 s answers nobody; the
 * bound only ends it (S5a r1 F3). Its partial output is still the answer, as for any signal.
 */
const STATUS_LINE_TIMEOUT_MS = 5_000;

/**
 * The user's statusLine command's stdout, also when it exits non-zero or a signal ends it (S5a r1 F2): its partial
 * output is the answer, as before. Only a command that never ran (no exit code, no signal) rejects.
 */
export const runUserCommand = async (cmd: string, input: string): Promise<string> => {
  try {
    const { stdout } = await agentSide().exec({ file: 'sh', args: ['-c', cmd], input, timeoutMs: STATUS_LINE_TIMEOUT_MS, maxBuffer: STATUS_LINE_MAX_BUFFER });
    return String(stdout);
  } catch (err) {
    const failed = err as IAgentExecError;
    if (typeof failed.code !== 'number' && !failed.signal) throw err;
    const stderr = String(failed.stderr ?? '');
    if (stderr) log.debug({ code: failed.code, signal: failed.signal, stderr }, 'user statusLine did not exit 0');
    return String(failed.stdout ?? '');
  }
};

const writeRateLimitsIfPresent = async (input: IClaudeStatusInput): Promise<void> => {
  const fiveHour = input.rate_limits?.five_hour ?? null;
  const sevenDay = input.rate_limits?.seven_day ?? null;
  if (!fiveHour && !sevenDay) return;

  const ts = Date.now() / 1000;
  const data = {
    ts,
    five_hour: fiveHour,
    seven_day: sevenDay,
  };

  try {
    await writeProviderRateLimits('claude', data);
  } catch (err) {
    log.debug({ err }, 'failed to write the rate-limit cache');
  }
};

const buildSessionStats = (input: IClaudeStatusInput): ISessionStats | null => {
  const sessionId = input.session_id;
  if (!sessionId) return null;

  const ctx = input.context_window;
  const cu = ctx?.current_usage;
  const currentContextTokens = cu
    ? (cu.input_tokens ?? 0) +
      (cu.cache_creation_input_tokens ?? 0) +
      (cu.cache_read_input_tokens ?? 0)
    : 0;

  return {
    sessionId,
    transcriptPath: input.transcript_path,
    inputTokens: ctx?.total_input_tokens ?? 0,
    outputTokens: ctx?.total_output_tokens ?? 0,
    cost: input.cost?.total_cost_usd ?? null,
    currentContextTokens,
    contextWindowSize: ctx?.context_window_size ?? 0,
    usedPercentage: ctx?.used_percentage ?? null,
    model: input.model?.display_name ?? null,
    exceeds200k: input.exceeds_200k_tokens ?? false,
    receivedAt: Date.now(),
  };
};

/** The context a seat is measured on (ADR-0036 §1): the last request's input, cache writes and cache reads. */
const contextTokensOf = (input: IClaudeStatusInput): number | null => {
  const cu = input.context_window?.current_usage;
  if (!input.session_id || !cu) return null;
  return (cu.input_tokens ?? 0) + (cu.cache_creation_input_tokens ?? 0) + (cu.cache_read_input_tokens ?? 0);
};

const recordContextIfPresent = (input: IClaudeStatusInput): void => {
  const tokens = contextTokensOf(input);
  if (tokens === null || !input.session_id) return;
  try {
    getStatusManager().recordContextReading(input.session_id, tokens);
  } catch (err) {
    log.debug({ err }, 'context reading not kept');
  }
};

const persistSessionStatsIfPresent = async (input: IClaudeStatusInput): Promise<void> => {
  const stats = buildSessionStats(input);
  if (!stats) return;
  await writeSessionStats(stats);
  const merged = (await readSessionStats(stats.sessionId)) ?? stats;
  try {
    broadcastSessionStats(merged);
  } catch (err) {
    log.debug({ err }, 'failed to broadcast session stats');
  }
};

/**
 * A tab token reports only its own agent session: a `session_id` that another tab is bound to is refused. One no tab
 * is bound to yet (a fresh `/clear`) passes, as it does for the admin token.
 */
const foreignAgentSession = (input: IClaudeStatusInput, session: string): string | null => {
  if (typeof input.session_id !== 'string' || !input.session_id) return null;
  const bound = getStatusManager().tmuxSessionForAgentSession(input.session_id);
  return bound && bound !== session
    ? `a tab token reports its own agent session only: session_id ${input.session_id} is bound to ${bound}, not ${session}`
    : null;
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const input = (req.body ?? {}) as IClaudeStatusInput;
  const session = typeof req.query.session === 'string' && req.query.session ? req.query.session : null;
  const auth = authorizeStatusPost(req.headers['x-pmux-token'], session, measuredOf(req));
  if (!auth.ok) return sendStatusRefusal(res, auth.reason);
  if (auth.via === 'tab') {
    const refusal = foreignAgentSession(input, session!);
    if (refusal) return sendStatusRefusal(res, refusal);
  }
  recordContextIfPresent(input);

  await Promise.all([
    writeRateLimitsIfPresent(input),
    persistSessionStatsIfPresent(input),
  ]);

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');

  try {
    const userCmd = await readUserStatusLineCommand(input);
    if (userCmd) {
      const out = await runUserCommand(userCmd, JSON.stringify(input));
      return res.status(200).send(out);
    }
  } catch (err) {
    // An unreadable settings file was logged where it was read, once per file and code.
    if (!(err instanceof StatusLineSettingsUnreadableError)) log.debug({ err }, 'user statusLine failed');
  }

  return res.status(204).end();
};

export default handler;
