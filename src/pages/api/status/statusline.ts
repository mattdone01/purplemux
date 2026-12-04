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
import { realpathInside } from '@/lib/confine';
import { getWorkspaces } from '@/lib/workspace-store';
import type { ISessionStats } from '@/types/timeline';
import { agentHome } from '@/lib/homes';
import { agentFileSource } from '@/lib/path-validation';
import { readTranscript, transcriptText, type TTranscriptRead } from '@/lib/transcript-source';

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

/**
 * The project directory the payload names, when it is a registered workspace's directory or inside one, on real
 * paths (S10). Its `.claude/settings*.json` names a command this route runs, so a directory outside every workspace
 * (`/tmp/x`) is never read: the statusline falls back to the user's own settings.
 */
export const workspaceProjectDir = async (
  projectDir: unknown,
  directories: () => Promise<readonly string[]>,
): Promise<string | null> => {
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return null;
  for (const directory of await directories()) {
    if (await realpathInside(directory, projectDir)) return projectDir;
  }
  log.warn({ projectDir }, 'statusline project_dir is outside every workspace directory: its settings are not read');
  return null;
};

const workspaceDirectories = async (): Promise<string[]> =>
  (await getWorkspaces()).workspaces.flatMap((workspace) => workspace.directories ?? []);

export const readUserStatusLineCommand = async (input: IClaudeStatusInput): Promise<string | null> => {
  const projectDir = await workspaceProjectDir(input.workspace?.project_dir, workspaceDirectories);
  const candidates: string[] = [];
  if (projectDir) {
    candidates.push(path.join(projectDir, '.claude', 'settings.local.json'));
    candidates.push(path.join(projectDir, '.claude', 'settings.json'));
  }
  const userSettings = path.join(agentHome(), '.claude', 'settings.json');
  candidates.push(userSettings);

  for (const file of candidates) {
    const raw = await readSettingsFile(file, { home: file === userSettings });
    if (raw === null) continue;
    try {
      const cmd = JSON.parse(raw)?.statusLine?.command;
      if (typeof cmd === 'string' && cmd.trim()) return cmd;
    } catch {
      // A file that does not parse names no command: the next one may.
    }
  }
  return null;
};

/** A settings file the agent side could not read: the command it names is unknown, so none runs (S5b2-2d). */
export class StatusLineSettingsUnreadableError extends Error {
  constructor(readonly file: string, readonly code: string) {
    super(`statusline settings unreadable: ${file} (${code})`);
    this.name = 'StatusLineSettingsUnreadableError';
  }
}

/**
 * One settings file's text, read through the agent side (S5b2-2d): null when it is absent. Any other failure rejects
 * with a StatusLineSettingsUnreadableError: a file before the next one in the order can name the command, so the next
 * file is never read in its place.
 */
const readSettingsFile = async (file: string, options: { home: boolean }): Promise<string | null> => {
  let read: TTranscriptRead<string>;
  try {
    read = await readTranscript(agentFileSource(file, options), transcriptText);
  } catch (error) {
    throw new StatusLineSettingsUnreadableError(file, (error as { code?: string } | null)?.code ?? 'unreadable');
  }
  if (read.kind === 'absent') return null;
  if (read.kind === 'unreadable') throw new StatusLineSettingsUnreadableError(file, read.code);
  return read.value;
};

/** The last unreadable file and code logged: the route runs on each status tick, so a refusal is logged once. */
let lastUnreadable = '';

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
    lastUnreadable = '';
    if (userCmd) {
      const out = await runUserCommand(userCmd, JSON.stringify(input));
      return res.status(200).send(out);
    }
  } catch (err) {
    if (err instanceof StatusLineSettingsUnreadableError) {
      const key = `${err.file}\0${err.code}`;
      if (key !== lastUnreadable) log.warn({ file: err.file, code: err.code }, 'statusline settings unreadable: no user command runs');
      lastUnreadable = key;
    } else {
      log.debug({ err }, 'user statusLine failed');
    }
  }

  return res.status(204).end();
};

export default handler;
