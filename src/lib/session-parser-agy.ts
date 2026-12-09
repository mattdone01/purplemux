import { EMPTY_PENDING, splitCompleteLines } from '@/lib/buffer-lines';
import { createLogger } from '@/lib/logger';
import { summarizeToolCall, summarizeToolResult } from '@/lib/session-parser';
import { agySessionIdFromJsonlPath } from '@/lib/providers/agy/paths';
import type { ITranscriptSource } from '@/lib/transcript-source';
import type {
  IChunkReadResult,
  IIncrementalResult,
  ITimelineAssistantMessage,
  ITimelineEntry,
  ITimelineToolCall,
  TToolName,
} from '@/types/timeline';

const log = createLogger('agy-parser');

export const AGY_PROVIDER_ID = 'agy';

const TOOL_NAME_ALIASES: Record<string, TToolName> = {
  read_file: 'Read',
  view_file: 'Read',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  write_file: 'Write',
  write_to_file: 'Write',
  create_file: 'Write',
  run_command: 'Bash',
  grep_search: 'Grep',
  find_by_name: 'Glob',
  list_dir: 'Glob',
  invoke_subagent: 'Agent',
};

const INPUT_KEY_ALIASES: Record<string, string> = {
  Path: 'file_path',
  TargetFile: 'file_path',
  Target: 'old_string',
  Replacement: 'new_string',
  CommandLine: 'command',
  Query: 'pattern',
  Pattern: 'pattern',
  SearchPath: 'path',
  DirectoryPath: 'path',
};

export interface IAgyToolCallRecord {
  name: string;
  args: Record<string, unknown>;
}

export interface IAgyStep {
  stepIndex: number;
  timestamp: number;
  createdAt: string | null;
  source: string;
  type: string;
  status: string;
  model: string | null;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  thinking: string;
  content: string;
  toolCalls: IAgyToolCallRecord[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const tryParse = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

const unwrapArgValue = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('{') && trimmed.endsWith('}'))
    || (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
};

export const normalizeAgyToolInput = (rawArgs: unknown): Record<string, unknown> => {
  if (!isRecord(rawArgs)) return {};
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    normalized[INPUT_KEY_ALIASES[key] ?? key] = unwrapArgValue(value);
  }
  return normalized;
};

const extractUserRequestText = (raw: string): string => {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (match) return match[1].trim();
  return raw.trim();
};

export const parseAgyStepLine = (line: string): IAgyStep | null => {
  const parsed = tryParse(line);
  if (!isRecord(parsed)) return null;
  const stepIndex = asNumber(parsed.step_index);
  const type = asString(parsed.type);
  if (stepIndex === null || !type) return null;

  const createdAt = typeof parsed.created_at === 'string' && parsed.created_at ? parsed.created_at : null;
  const parsedTs = createdAt ? Date.parse(createdAt) : NaN;
  const timestamp = Number.isFinite(parsedTs) ? parsedTs : 0;

  const toolCalls: IAgyToolCallRecord[] = [];
  if (Array.isArray(parsed.tool_calls)) {
    for (const item of parsed.tool_calls) {
      if (!isRecord(item)) continue;
      const name = asString(item.name);
      if (!name) continue;
      toolCalls.push({
        name,
        args: isRecord(item.args) ? item.args : {},
      });
    }
  }

  return {
    stepIndex,
    timestamp,
    createdAt,
    source: asString(parsed.source),
    type,
    status: asString(parsed.status),
    model: typeof parsed.model === 'string' && parsed.model ? parsed.model : null,
    inputTokens: asNumber(parsed.input_tokens) ?? 0,
    cacheReadTokens: asNumber(parsed.cache_read_tokens) ?? 0,
    outputTokens: asNumber(parsed.output_tokens) ?? 0,
    thinking: asString(parsed.thinking),
    content: asString(parsed.content),
    toolCalls,
  };
};

export interface IAgyParseState {
  sessionId: string;
  nextSeq: number;
  settledToolUseIds: Set<string>;
}

export const createAgyParseState = (sessionId: string): IAgyParseState => ({
  sessionId,
  nextSeq: 0,
  settledToolUseIds: new Set(),
});

export const agyEntryId = (sessionId: string, seq: number): string =>
  `${AGY_PROVIDER_ID}:${sessionId}:${seq}`;

export const agyToolUseId = (sessionId: string, stepIndex: number): string =>
  `${sessionId}:step:${stepIndex}`;

export interface IAgyParseOutcome {
  entries: ITimelineEntry[];
  errorCount: number;
}

export const parseAgyLines = (
  lines: string[],
  state: IAgyParseState,
): IAgyParseOutcome => {
  const entries: ITimelineEntry[] = [];
  let errorCount = 0;

  const allocSeq = (): number => {
    const seq = state.nextSeq;
    state.nextSeq += 1;
    return seq;
  };

  for (const line of lines) {
    if (!line.trim()) continue;
    const step = parseAgyStepLine(line);
    if (!step) {
      errorCount += 1;
      continue;
    }

    if (step.type === 'USER_INPUT') {
      const text = extractUserRequestText(step.content);
      if (!text) continue;
      const seq = allocSeq();
      entries.push({
        type: 'user-message',
        id: agyEntryId(state.sessionId, seq),
        seq,
        timestamp: step.timestamp,
        text,
      });
      continue;
    }

    if (step.type === 'CHECKPOINT') {
      const seq = allocSeq();
      entries.push({
        type: 'context-compacted',
        id: agyEntryId(state.sessionId, seq),
        seq,
        timestamp: step.timestamp,
      });
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (step.thinking.trim()) {
        const seq = allocSeq();
        entries.push({
          type: 'thinking',
          id: agyEntryId(state.sessionId, seq),
          seq,
          timestamp: step.timestamp,
          thinking: step.thinking.trim(),
        });
      }

      if (step.content.trim()) {
        const seq = allocSeq();
        const assistant: ITimelineAssistantMessage = {
          type: 'assistant-message',
          id: agyEntryId(state.sessionId, seq),
          seq,
          timestamp: step.timestamp,
          markdown: step.content.trim(),
          ...(step.model ? { model: step.model } : {}),
          usage: {
            input_tokens: step.inputTokens,
            output_tokens: step.outputTokens,
            cache_read_input_tokens: step.cacheReadTokens,
            cache_creation_input_tokens: 0,
          },
        };
        entries.push(assistant);
      }

      step.toolCalls.forEach((tc, idx) => {
        const seq = allocSeq();
        const toolName: TToolName = TOOL_NAME_ALIASES[tc.name] ?? tc.name;
        const input = normalizeAgyToolInput(tc.args);
        const filePath = typeof input.file_path === 'string' && input.file_path ? input.file_path : undefined;
        const toolUseId = agyToolUseId(state.sessionId, step.stepIndex + 1 + idx);
        const call: ITimelineToolCall = {
          type: 'tool-call',
          id: agyEntryId(state.sessionId, seq),
          seq,
          timestamp: step.timestamp,
          toolUseId,
          toolName,
          summary: summarizeToolCall(toolName, input),
          status: 'pending',
          ...(filePath ? { filePath } : {}),
        };
        entries.push(call);
      });
      continue;
    }

    if (step.type === 'GENERIC') {
      if (step.status !== 'DONE' && step.status !== 'ERROR') continue;
      const toolUseId = agyToolUseId(state.sessionId, step.stepIndex);
      if (state.settledToolUseIds.has(toolUseId)) continue;
      state.settledToolUseIds.add(toolUseId);
      const isError = step.status === 'ERROR';
      const seq = allocSeq();
      entries.push({
        type: 'tool-result',
        id: agyEntryId(state.sessionId, seq),
        seq,
        timestamp: step.timestamp,
        toolUseId,
        isError,
        summary: summarizeToolResult(step.content, isError),
      });
    }
  }

  return { entries, errorCount };
};

export const parseAgyContent = (content: string, sessionId = ''): ITimelineEntry[] => {
  const state = createAgyParseState(sessionId);
  return parseAgyLines(content.split('\n'), state).entries;
};

const emptyChunk = (): IChunkReadResult => ({
  entries: [],
  startByteOffset: 0,
  fileSize: 0,
  hasMore: false,
  errorCount: 0,
});

export class AgyParser {
  private readonly source: ITranscriptSource;
  private readonly sessionId: string;
  private lastOffset = 0;
  private pendingBuffer: Buffer = EMPTY_PENDING;
  private state: IAgyParseState;

  constructor(source: ITranscriptSource) {
    this.source = source;
    this.sessionId = agySessionIdFromJsonlPath(source.path) ?? '';
    this.state = createAgyParseState(this.sessionId);
  }

  reset(): void {
    this.lastOffset = 0;
    this.pendingBuffer = EMPTY_PENDING;
    this.state = createAgyParseState(this.sessionId);
  }

  dispose(): void {
    this.state.settledToolUseIds.clear();
    this.pendingBuffer = EMPTY_PENDING;
  }

  get offset(): number {
    return this.lastOffset;
  }

  get path(): string {
    return this.source.path;
  }

  async parseTail(maxEntries: number): Promise<IChunkReadResult> {
    this.reset();
    let bytes: Buffer;
    try {
      ({ data: bytes } = await this.source.range(0));
    } catch {
      return emptyChunk();
    }

    const fileSize = bytes.length;
    const complete = splitCompleteLines(bytes, (line) => tryParse(line) !== undefined);
    const { entries, errorCount } = parseAgyLines(complete.content.split('\n'), this.state);

    this.lastOffset = fileSize;
    this.pendingBuffer = complete.pending;

    const hasMore = entries.length > maxEntries;
    const delivered = hasMore ? entries.slice(-maxEntries) : entries;
    return {
      entries: delivered,
      startByteOffset: hasMore ? delivered[0]?.seq ?? 0 : 0,
      fileSize,
      hasMore,
      errorCount,
    };
  }

  async parseIncremental(): Promise<IIncrementalResult> {
    try {
      const next = await this.source.next(this.lastOffset);
      if (next.rewritten) {
        this.reset();
        return { newEntries: [], newOffset: 0, pendingBuffer: EMPTY_PENDING, rewritten: true };
      }
      if (next.data.length === 0) {
        return { newEntries: [], newOffset: this.lastOffset, pendingBuffer: this.pendingBuffer };
      }
      const bytes = this.pendingBuffer.length > 0 ? Buffer.concat([this.pendingBuffer, next.data]) : next.data;
      const { content, pending } = splitCompleteLines(bytes, (line) => tryParse(line) !== undefined);

      const { entries } = parseAgyLines(content.split('\n'), this.state);
      this.lastOffset = next.end;
      this.pendingBuffer = pending;
      return { newEntries: entries, newOffset: next.end, pendingBuffer: pending };
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : err, path: this.source.path }, 'agy incremental parse failed');
      return { newEntries: [], newOffset: this.lastOffset, pendingBuffer: this.pendingBuffer };
    }
  }
}

export const createAgyParser = (source: ITranscriptSource): AgyParser => new AgyParser(source);

export const readTailAgyEntries = async (
  source: ITranscriptSource,
  maxEntries: number,
): Promise<IChunkReadResult> => createAgyParser(source).parseTail(maxEntries);

export const readAgyEntriesBefore = async (
  source: ITranscriptSource,
  beforeSeq: number,
  maxEntries: number,
): Promise<IChunkReadResult> => {
  let bytes: Buffer;
  try {
    ({ data: bytes } = await source.range(0));
  } catch {
    return emptyChunk();
  }
  const { content } = splitCompleteLines(bytes, (line) => tryParse(line) !== undefined);
  const all = parseAgyContent(content, agySessionIdFromJsonlPath(source.path) ?? '');
  const older = all.filter((entry) => (entry.seq ?? 0) < beforeSeq);
  const entries = older.slice(-maxEntries);
  return {
    entries,
    startByteOffset: entries.length > 0 ? entries[0].seq ?? 0 : 0,
    fileSize: bytes.length,
    hasMore: older.length > entries.length,
    errorCount: 0,
  };
};
