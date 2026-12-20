import { isValidAgyEffort } from '@/lib/agent-effort';
import { isValidModelName } from '@/lib/claude-command-shared';
import { getDangerouslySkipPermissions } from '@/lib/config-store';
import { AGY_LOCAL_BIN_PATH, agySessionIdFromJsonlPath } from '@/lib/providers/agy/paths';
import { agyNeedsFileTokenStorage, checkAgyLogin, runAgyPreflight } from '@/lib/providers/agy/preflight';
import { loginFields } from '@/types/preflight';
import { readAgyRuntimeSnapshot, readAgySessionHistoryStats } from '@/lib/providers/agy/runtime-snapshot';
import { transcriptSource } from '@/lib/path-validation';
import {
  agyRunState,
  detectActiveSession as detectAgySession,
  watchSessions as watchAgySessions,
} from '@/lib/providers/agy/session-detection';
import { isValidAgySessionId } from '@/lib/providers/agy/session-store';
import { AGY_PROVIDER_ID } from '@/lib/session-parser-agy';
import type { IAgentLaunchCommandOptions, IAgentPreflight, IAgentProvider } from '@/lib/providers/types';
import type { IAgentState, ITab } from '@/types/terminal';

export { AGY_PROVIDER_ID };

type TAgentField = 'sessionId' | 'jsonlPath' | 'summary';

const ensureAgentState = (tab: ITab): IAgentState => {
  if (tab.agentState?.providerId === AGY_PROVIDER_ID) return tab.agentState;
  const seeded: IAgentState = {
    providerId: AGY_PROVIDER_ID,
    sessionId: null,
    jsonlPath: null,
    summary: null,
  };
  tab.agentState = seeded;
  return seeded;
};

const readField = (tab: ITab, field: TAgentField): string | null => {
  if (tab.agentState?.providerId !== AGY_PROVIDER_ID) return null;
  return tab.agentState[field] ?? null;
};

const writeField = (tab: ITab, field: TAgentField, value: string | null | undefined) => {
  ensureAgentState(tab)[field] = value ?? null;
};

export const AGY_FILE_TOKEN_ENV = "SSH_CONNECTION='127.0.0.1 0 127.0.0.1 22'";

const shellSingleQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

const agyBinary = async (): Promise<string> => {
  const { binaryPath } = await runAgyPreflight();
  return binaryPath ? shellSingleQuote(binaryPath) : shellSingleQuote(AGY_LOCAL_BIN_PATH);
};

export interface IAgyComposeOptions extends Pick<IAgentLaunchCommandOptions, 'model' | 'effort'> {
  remoteControl?: boolean;
}

export const composeAgyLaunchCommand = async (
  resumeSessionId?: string,
  options: IAgyComposeOptions = {},
): Promise<string> => {
  const parts = [await agyBinary()];
  if (await agyNeedsFileTokenStorage()) parts.unshift(AGY_FILE_TOKEN_ENV);
  if (await getDangerouslySkipPermissions()) parts.push('--dangerously-skip-permissions');
  if (options.model && isValidModelName(options.model)) {
    parts.push('--model', shellSingleQuote(options.model));
  }
  if (options.effort && isValidAgyEffort(options.effort)) {
    parts.push('--effort', shellSingleQuote(options.effort));
  }
  if (options.remoteControl || process.env.PMUX_AGY_REMOTE_CONTROL === '1') {
    parts.push('--remote-control');
  }
  if (resumeSessionId) parts.push('--resume', shellSingleQuote(resumeSessionId));
  return parts.join(' ');
};

const agyAgentPreflight = async (): Promise<IAgentPreflight> => {
  const status = await runAgyPreflight();
  return {
    installed: status.installed,
    version: status.version,
    binaryPath: status.binaryPath,
    ...(status.installed ? loginFields(await checkAgyLogin()) : { loggedIn: false }),
  };
};

export const agyProvider: IAgentProvider = {
  id: AGY_PROVIDER_ID,
  displayName: 'Antigravity',
  panelType: 'agy-cli',

  matchesProcess: (commandName, args) => {
    if (commandName === 'agy') return true;
    return Boolean(args?.some((arg) => arg === AGY_LOCAL_BIN_PATH || arg.endsWith('/.local/bin/agy') || arg.endsWith('/bin/agy')));
  },
  isValidSessionId: isValidAgySessionId,

  detectActiveSession: (panePid, childPids, options) => detectAgySession(panePid, childPids, options),
  agentRunState: (panePid, childPids) => agyRunState(panePid, childPids),
  watchSessions: (panePid, onChange, options) => watchAgySessions(panePid, onChange, options),

  buildLaunchCommand: ({ model, effort } = {}) => composeAgyLaunchCommand(undefined, { model, effort }),
  buildResumeCommand: (sessionId, { model, effort } = {}) => {
    if (!isValidAgySessionId(sessionId)) {
      throw new Error(`Invalid agy session ID format: ${sessionId}`);
    }
    return composeAgyLaunchCommand(sessionId, { model, effort });
  },

  readSessionId: (tab) => readField(tab, 'sessionId'),
  writeSessionId: (tab, sessionId) => writeField(tab, 'sessionId', sessionId),
  readJsonlPath: (tab) => readField(tab, 'jsonlPath'),
  writeJsonlPath: (tab, jsonlPath) => writeField(tab, 'jsonlPath', jsonlPath),
  readSummary: (tab) => readField(tab, 'summary'),
  writeSummary: (tab, summary) => writeField(tab, 'summary', summary),

  parsePaneTitle: () => null,
  sessionIdFromJsonlPath: agySessionIdFromJsonlPath,
  readRuntimeSnapshot: (jsonlPath, options) => readAgyRuntimeSnapshot(transcriptSource(jsonlPath), options),
  readSessionHistoryStats: (jsonlPath) => readAgySessionHistoryStats(transcriptSource(jsonlPath)),
  preflight: agyAgentPreflight,
};
