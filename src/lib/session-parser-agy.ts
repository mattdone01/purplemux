import { AGENT_TAIL_MAX_BYTES } from '@/lib/agent-side/types';
import { EMPTY_PENDING, splitCompleteLines } from '@/lib/buffer-lines';
import { createLogger } from '@/lib/logger';
import { isAgyJsonlPath, transcriptSource } from '@/lib/path-validation';
import { summarizeToolCall, summarizeToolResult } from '@/lib/session-parser';
import { agyFullTranscriptPathFor, agySessionIdFromJsonlPath } from '@/lib/providers/agy/paths';
import { transcriptLines, type ITranscriptSource } from '@/lib/transcript-source';
import type {
  IChunkReadResult,
  IIncrementalResult,
  ITimelineAssistantMessage,
  ITimelineEntry,
  ITimelineToolCall,
  ITimelineUserMessage,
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
  contentTruncated: boolean;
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

  const contentTruncated = Array.isArray(parsed.truncated_fields)
    && parsed.truncated_fields.includes('content');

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
    contentTruncated,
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

interface IAgyTruncatedTarget {
  stepIndex: number;
  stepType: 'PLANNER_RESPONSE' | 'USER_INPUT';
  entry: ITimelineAssistantMessage | ITimelineUserMessage;
}

interface IAgyParseOutcomeWithTruncated extends IAgyParseOutcome {
  truncated: IAgyTruncatedTarget[];
}

const STEP_INDEX_HEAD_RE = /"step_index"\s*:\s*(\d+)\b/;
const FULL_TAIL_WINDOW_BYTES = AGENT_TAIL_MAX_BYTES;
const INCREMENTAL_RETRY_DELAYS_MS = [40, 80] as const;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const resolveFullSource = (
  compactSource: ITranscriptSource,
  override?: ITranscriptSource | null,
): ITranscriptSource | null => {
  if (override !== undefined) return override;
  const fullPath = agyFullTranscriptPathFor(compactSource.path);
  if (!fullPath || !isAgyJsonlPath(fullPath)) return null;
  return transcriptSource(fullPath);
};

const extractStepIndexFast = (line: string): number | null => {
  const match = line.slice(0, 64).match(STEP_INDEX_HEAD_RE);
  if (match) return Number(match[1]);
  if (!line.includes('"step_index"')) return null;
  const parsed = tryParse(line);
  return isRecord(parsed) ? asNumber(parsed.step_index) : null;
};

const tryCaptureFullLine = (
  line: string,
  idx: number,
  wanted: Map<number, IAgyTruncatedTarget[]>,
  found: Map<number, string>,
): void => {
  const expected = wanted.get(idx);
  if (!expected || found.has(idx)) return;
  const parsed = tryParse(line);
  if (!isRecord(parsed)) return;
  if (asNumber(parsed.step_index) !== idx) return;
  const type = asString(parsed.type);
  if (!expected.some((target) => target.stepType === type)) return;
  const content = asString(parsed.content);
  if (content) found.set(idx, content);
};

interface ITailScanRange {
  offset: number;
  minStep: number | null;
  maxStep: number | null;
}

const scanFullTail = async (
  source: ITranscriptSource,
  wanted: Map<number, IAgyTruncatedTarget[]>,
  found: Map<number, string>,
): Promise<ITailScanRange> => {
  const tail = await source.tail('end', FULL_TAIL_WINDOW_BYTES);
  let text = tail.data.toString('utf-8');
  if (tail.offset > 0) {
    const firstNewline = text.indexOf('\n');
    if (firstNewline === -1) return { offset: tail.offset, minStep: null, maxStep: null };
    text = text.slice(firstNewline + 1);
  }
  let minStep: number | null = null;
  let maxStep: number | null = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) continue;
    const idx = extractStepIndexFast(line);
    if (idx === null) continue;
    if (minStep === null || idx < minStep) minStep = idx;
    if (maxStep === null || idx > maxStep) maxStep = idx;
    tryCaptureFullLine(line, idx, wanted, found);
  }
  return { offset: tail.offset, minStep, maxStep };
};

const scanFullStream = async (
  source: ITranscriptSource,
  wanted: Map<number, IAgyTruncatedTarget[]>,
  found: Map<number, string>,
): Promise<void> => {
  for await (const line of transcriptLines(source, 0)) {
    if (found.size >= wanted.size) break;
    if (!line) continue;
    const idx = extractStepIndexFast(line);
    if (idx === null) continue;
    tryCaptureFullLine(line, idx, wanted, found);
  }
};

export interface IAgyHydrateOptions {
  fullSource?: ITranscriptSource | null;
  preferTail?: boolean;
  retryOnMiss?: boolean;
  onlyLatestPerKind?: boolean;
}

const applyHydratedContent = (targets: IAgyTruncatedTarget[], found: Map<number, string>): void => {
  for (const target of targets) {
    const full = found.get(target.stepIndex);
    if (!full) continue;
    if (target.stepType === 'PLANNER_RESPONSE' && target.entry.type === 'assistant-message') {
      const trimmed = full.trim();
      if (trimmed) target.entry.markdown = trimmed;
    } else if (target.stepType === 'USER_INPUT' && target.entry.type === 'user-message') {
      const extracted = extractUserRequestText(full);
      if (extracted) target.entry.text = extracted;
    }
  }
};

/**
 * Hydrates only truncated `PLANNER_RESPONSE` (assistant output) and `USER_INPUT` entries from sibling
 * `transcript_full.jsonl`, leaving tool results (`GENERIC`), checkpoints, and system messages compact.
 * Fails open to compact text if `transcript_full.jsonl` is absent or unreadable.
 */
const hydrateAgyTruncated = async (
  targets: IAgyTruncatedTarget[],
  compactSource: ITranscriptSource,
  options: IAgyHydrateOptions = {},
): Promise<void> => {
  if (targets.length === 0) return;
  const resolved = resolveFullSource(compactSource, options.fullSource);
  if (!resolved) return;

  const wanted = new Map<number, IAgyTruncatedTarget[]>();
  for (const target of targets) {
    const list = wanted.get(target.stepIndex);
    if (list) list.push(target);
    else wanted.set(target.stepIndex, [target]);
  }

  const found = new Map<number, string>();
  const preferTail = options.preferTail ?? true;
  const retryOnMiss = options.retryOnMiss ?? false;
  const readSource = options.fullSource !== undefined ? resolved.fork() : resolved;

  try {
    if (!preferTail) {
      await scanFullStream(readSource, wanted, found);
    } else {
      const tryTail = async (): Promise<ITailScanRange | null> => {
        try {
          return await scanFullTail(readSource, wanted, found);
        } catch (err) {
          if (retryOnMiss && (err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
            return null;
          }
          throw err;
        }
      };

      let range = await tryTail();
      let missing = [...wanted.keys()].filter((idx) => !found.has(idx));

      if (
        missing.length > 0
        && retryOnMiss
        && (range === null || range.maxStep === null || missing.some((idx) => idx >= range!.maxStep!))
      ) {
        for (const delayMs of INCREMENTAL_RETRY_DELAYS_MS) {
          await sleep(delayMs);
          range = await tryTail();
          missing = [...wanted.keys()].filter((idx) => !found.has(idx));
          if (missing.length === 0) break;
        }
      }

      if (
        missing.length > 0
        && range !== null
        && range.offset > 0
        && (range.minStep === null || missing.some((idx) => idx <= range.minStep!))
      ) {
        await scanFullStream(readSource, wanted, found);
      }
    }
  } catch (err) {
    log.debug(
      { err: err instanceof Error ? err.message : err, path: readSource.path },
      'agy full transcript hydration fell back to compact content',
    );
  }

  applyHydratedContent(targets, found);
};

const filterLatestPerKind = (
  entries: ITimelineEntry[],
  truncated: IAgyTruncatedTarget[],
): IAgyTruncatedTarget[] => {
  if (truncated.length === 0) return [];
  let latestAssistant: ITimelineEntry | null = null;
  let latestUser: ITimelineEntry | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!latestAssistant && entry.type === 'assistant-message') latestAssistant = entry;
    if (!latestUser && entry.type === 'user-message') latestUser = entry;
    if (latestAssistant && latestUser) break;
  }
  return truncated.filter((target) => target.entry === latestAssistant || target.entry === latestUser);
};

const parseAgyLinesWithTruncated = (
  lines: string[],
  state: IAgyParseState,
): IAgyParseOutcomeWithTruncated => {
  const entries: ITimelineEntry[] = [];
  const truncated: IAgyTruncatedTarget[] = [];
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
      const userEntry: ITimelineUserMessage = {
        type: 'user-message',
        id: agyEntryId(state.sessionId, seq),
        seq,
        timestamp: step.timestamp,
        text,
      };
      entries.push(userEntry);
      if (step.contentTruncated) {
        truncated.push({ stepIndex: step.stepIndex, stepType: 'USER_INPUT', entry: userEntry });
      }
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
        if (step.contentTruncated) {
          truncated.push({ stepIndex: step.stepIndex, stepType: 'PLANNER_RESPONSE', entry: assistant });
        }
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

  return { entries, errorCount, truncated };
};

export const parseAgyLines = (
  lines: string[],
  state: IAgyParseState,
): IAgyParseOutcome => {
  const { entries, errorCount } = parseAgyLinesWithTruncated(lines, state);
  return { entries, errorCount };
};

export const parseAgyContent = (content: string, sessionId = ''): ITimelineEntry[] => {
  const state = createAgyParseState(sessionId);
  return parseAgyLinesWithTruncated(content.split('\n'), state).entries;
};

/**
 * Parses compact `transcript.jsonl` content and selectively hydrates truncated user/assistant messages from
 * sibling `transcript_full.jsonl` via `source`.
 */
export const parseAgyContentHydrated = async (
  content: string,
  source: ITranscriptSource,
  options: IAgyHydrateOptions = {},
): Promise<ITimelineEntry[]> => {
  const state = createAgyParseState(agySessionIdFromJsonlPath(source.path) ?? '');
  const { entries, truncated } = parseAgyLinesWithTruncated(content.split('\n'), state);
  const targets = options.onlyLatestPerKind ? filterLatestPerKind(entries, truncated) : truncated;
  await hydrateAgyTruncated(targets, source, {
    ...options,
    preferTail: options.preferTail ?? Boolean(options.onlyLatestPerKind),
  });
  return entries;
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
  private readonly fullSourceOverride?: ITranscriptSource | null;
  private readonly sessionId: string;
  private lastOffset = 0;
  private pendingBuffer: Buffer = EMPTY_PENDING;
  private state: IAgyParseState;

  constructor(source: ITranscriptSource, fullSourceOverride?: ITranscriptSource | null) {
    this.source = source;
    this.fullSourceOverride = fullSourceOverride;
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
    const { entries, errorCount, truncated } = parseAgyLinesWithTruncated(complete.content.split('\n'), this.state);

    this.lastOffset = fileSize;
    this.pendingBuffer = complete.pending;

    const hasMore = entries.length > maxEntries;
    const delivered = hasMore ? entries.slice(-maxEntries) : entries;
    if (truncated.length > 0) {
      const deliveredSet = new Set<ITimelineEntry>(delivered);
      const visibleTruncated = truncated.filter((target) => deliveredSet.has(target.entry));
      await hydrateAgyTruncated(visibleTruncated, this.source, {
        fullSource: this.fullSourceOverride,
        preferTail: true,
      });
    }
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

      const { entries, truncated } = parseAgyLinesWithTruncated(content.split('\n'), this.state);
      await hydrateAgyTruncated(truncated, this.source, {
        fullSource: this.fullSourceOverride,
        preferTail: true,
        retryOnMiss: true,
      });
      this.lastOffset = next.end;
      this.pendingBuffer = pending;
      return { newEntries: entries, newOffset: next.end, pendingBuffer: pending };
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : err, path: this.source.path }, 'agy incremental parse failed');
      return { newEntries: [], newOffset: this.lastOffset, pendingBuffer: this.pendingBuffer };
    }
  }
}

export const createAgyParser = (
  source: ITranscriptSource,
  fullSourceOverride?: ITranscriptSource | null,
): AgyParser => new AgyParser(source, fullSourceOverride);

export const readTailAgyEntries = async (
  source: ITranscriptSource,
  maxEntries: number,
  fullSourceOverride?: ITranscriptSource | null,
): Promise<IChunkReadResult> => createAgyParser(source, fullSourceOverride).parseTail(maxEntries);

export const readAgyEntriesBefore = async (
  source: ITranscriptSource,
  beforeSeq: number,
  maxEntries: number,
  fullSourceOverride?: ITranscriptSource | null,
): Promise<IChunkReadResult> => {
  let bytes: Buffer;
  try {
    ({ data: bytes } = await source.range(0));
  } catch {
    return emptyChunk();
  }
  const { content } = splitCompleteLines(bytes, (line) => tryParse(line) !== undefined);
  const state = createAgyParseState(agySessionIdFromJsonlPath(source.path) ?? '');
  const { entries: all, truncated } = parseAgyLinesWithTruncated(content.split('\n'), state);
  const older = all.filter((entry) => (entry.seq ?? 0) < beforeSeq);
  const entries = older.slice(-maxEntries);
  if (truncated.length > 0) {
    const pageSet = new Set<ITimelineEntry>(entries);
    const pageTruncated = truncated.filter((target) => pageSet.has(target.entry));
    await hydrateAgyTruncated(pageTruncated, source, {
      fullSource: fullSourceOverride,
      preferTail: true,
    });
  }
  return {
    entries,
    startByteOffset: entries.length > 0 ? entries[0].seq ?? 0 : 0,
    fileSize: bytes.length,
    hasMore: older.length > entries.length,
    errorCount: 0,
  };
};
