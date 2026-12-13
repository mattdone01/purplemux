import { createHash } from 'crypto';
import type { TAgentWorkStateEvent } from '@/lib/providers/types';
import type { IToolActivity } from '@/types/signals';

export interface IAgyHookToolCall {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

export interface IAgyHookPayload {
  hookEventName?: string;
  conversationId?: string;
  transcriptPath?: string | null;
  artifactDirectoryPath?: string | null;
  cwd?: string | null;
  workspacePaths?: string[];
  modelName?: string;
  lastUserInput?: string | null;
  invocationNum?: number;
  executionNum?: number;
  terminationReason?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
  toolCall?: IAgyHookToolCall;
  error?: string | null;
}

export type TAgyHookEvent =
  | 'session_start'
  | 'pre_invocation'
  | 'post_tool_use'
  | 'stop';

const CANONICAL_EVENTS: Record<string, TAgyHookEvent> = {
  sessionstart: 'session_start',
  preinvocation: 'pre_invocation',
  posttooluse: 'post_tool_use',
  stop: 'stop',
};

export const agyHookEvent = (raw: unknown): TAgyHookEvent | null => {
  if (typeof raw !== 'string') return null;
  return CANONICAL_EVENTS[raw.toLowerCase().replace(/[^a-z]/g, '')] ?? null;
};

/**
 * `PreInvocation` fires before every model call in a turn (`invocationNum: 0, 1, ...`).
 * Only `invocationNum === 0` starts a new user turn; subsequent tool-loop invocations
 * carry `fromTool: true` so the tab stays `busy` without advancing turn counters.
 */
export const translateAgyHookEvent = (
  payload: IAgyHookPayload,
): TAgentWorkStateEvent | null => {
  switch (agyHookEvent(payload.hookEventName)) {
    case 'session_start':
      return { kind: 'session-start' };
    case 'pre_invocation':
      return (payload.invocationNum ?? 0) === 0
        ? { kind: 'prompt-submit' }
        : { kind: 'prompt-submit', fromTool: true };
    case 'stop':
      return payload.terminationReason === 'USER_CANCELED'
        ? { kind: 'interrupt' }
        : { kind: 'stop' };
    default:
      return null;
  }
};

export const agyPromptText = (payload: IAgyHookPayload): string | null => {
  const prompt = payload.lastUserInput;
  return typeof prompt === 'string' && prompt.trim() ? prompt.trim() : null;
};

const FILE_PATH_KEYS = ['Path', 'TargetFile', 'file_path', 'target_file', 'path', 'filePath'] as const;

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const unwrapString = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || !value) return undefined;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (typeof parsed === 'string' && parsed) return parsed;
    } catch {
      // keep raw string
    }
  }
  return value;
};

const collectPaths = (args: Record<string, unknown>): string[] => {
  const paths: string[] = [];
  for (const key of FILE_PATH_KEYS) {
    const value = unwrapString(args[key]);
    if (value) paths.push(value);
  }
  return [...new Set(paths)];
};

const commandKeyFor = (command: string): string =>
  createHash('sha256').update(command.trim().replace(/\s+/g, ' ')).digest('hex').slice(0, 16);

const previewFor = (command: string): string => {
  const flat = command.trim().replace(/\s+/g, ' ');
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
};

export const parseAgyToolActivity = (body: unknown): IToolActivity | null => {
  const payload = asRecord(body);
  const toolCall = asRecord(payload.toolCall);
  const tool = unwrapString(toolCall.name);
  if (!tool) return null;

  const args = asRecord(toolCall.args);
  const command = unwrapString(args.CommandLine) ?? unwrapString(args.command);
  const failed = typeof payload.error === 'string' && payload.error.trim().length > 0;

  return {
    tool,
    paths: collectPaths(args),
    failed,
    ...(command ? { commandKey: commandKeyFor(command), commandPreview: previewFor(command) } : {}),
  };
};
