import path from 'path';
import { parseAgyContentHydrated } from '@/lib/session-parser-agy';
import { agySessionIdFromJsonlPath } from '@/lib/providers/agy/paths';
import { isAgyNotFullyIdle } from '@/lib/providers/agy/session-store';
import type { IAgentRuntimeSnapshot, IAgentSessionHistoryStats, IRuntimeSnapshotOptions } from '@/lib/providers/types';
import type { ICurrentAction } from '@/types/status';
import { TURN_TAIL_CHARS } from '@/lib/turn-end';
import type { ITranscriptSource } from '@/lib/transcript-source';
import type { ITimelineEntry } from '@/types/timeline';

const MAX_SNIPPET_LENGTH = 200;
const STALE_MS = 90_000;
const MAX_CACHE = 256;

interface ICacheEntry {
  mtimeMs: number;
  entries: ITimelineEntry[];
}

const g = globalThis as unknown as { __ptAgyEntryCache?: Map<string, ICacheEntry> };
if (!g.__ptAgyEntryCache) g.__ptAgyEntryCache = new Map();
const cache = g.__ptAgyEntryCache;

const compact = (text: string, limit = MAX_SNIPPET_LENGTH): string => {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed;
};

export const emptyAgySnapshot = (): IAgentRuntimeSnapshot => ({
  idle: false,
  stale: false,
  lastAssistantSnippet: null,
  currentAction: null,
  reset: false,
  lastEntryTs: null,
  staleMs: 0,
  interrupted: false,
});

const readEntries = async (source: ITranscriptSource): Promise<ITimelineEntry[] | null> => {
  const jsonlPath = source.path;
  let mtimeMs: number;
  try {
    mtimeMs = (await source.tail(0, 0)).mtimeMs;
  } catch {
    return null;
  }

  const cached = cache.get(jsonlPath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.entries;

  let content: string;
  try {
    content = (await source.range(0)).data.toString('utf-8');
  } catch {
    return null;
  }

  const entries = await parseAgyContentHydrated(content, source, { onlyLatestPerKind: true });
  cache.set(jsonlPath, { mtimeMs, entries });
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return entries;
};

export const summarizeAgyEntries = (
  entries: ITimelineEntry[],
  now: number,
): IAgentRuntimeSnapshot => {
  if (entries.length === 0) return emptyAgySnapshot();

  const resolved = new Set<string>();
  for (const entry of entries) {
    if (entry.type === 'tool-result') resolved.add(entry.toolUseId);
  }

  let currentAction: ICurrentAction | null = null;
  let lastAssistantSnippet: string | null = null;
  let lastAssistantTail: string | null = null;
  let turnOpen = true;
  let lastEntryTs: number | null = null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (lastEntryTs === null && 'timestamp' in entry && entry.timestamp) lastEntryTs = entry.timestamp;
    if (!currentAction && entry.type === 'tool-call' && !resolved.has(entry.toolUseId)) {
      currentAction = { toolName: entry.toolName, summary: entry.summary };
    }
    if (entry.type === 'user-message') turnOpen = false;
    if (!lastAssistantSnippet && entry.type === 'assistant-message') {
      lastAssistantSnippet = compact(entry.markdown);
      if (turnOpen) lastAssistantTail = entry.markdown.trimEnd().slice(-TURN_TAIL_CHARS);
    }
    if (currentAction && lastAssistantSnippet) break;
  }

  const last = entries[entries.length - 1];
  const idle = !currentAction && (last.type === 'assistant-message' || last.type === 'context-compacted');
  const staleMs = lastEntryTs === null ? 0 : Math.max(0, now - lastEntryTs);

  return {
    idle,
    stale: staleMs > STALE_MS,
    lastAssistantSnippet: lastAssistantSnippet || null,
    lastAssistantTail,
    currentAction,
    reset: last.type === 'context-compacted',
    lastEntryTs,
    staleMs,
    interrupted: false,
    transcriptRead: true,
  };
};

export const readAgyRuntimeSnapshot = async (
  source: ITranscriptSource,
  options?: IRuntimeSnapshotOptions,
): Promise<IAgentRuntimeSnapshot> => {
  const entries = await readEntries(source);
  if (entries === null) return { ...emptyAgySnapshot(), transcriptRead: false };
  const snapshot = summarizeAgyEntries(entries, Date.now());
  if (!options?.withBackground) return snapshot;

  const sessionId = agySessionIdFromJsonlPath(source.path);
  const notFullyIdle = sessionId ? await isAgyNotFullyIdle(sessionId) : false;
  return {
    ...snapshot,
    openBackgroundTasks: notFullyIdle ? 1 : 0,
    ...(options.withActivity && notFullyIdle ? { backgroundActivityAt: snapshot.lastEntryTs } : {}),
  };
};

const EMPTY_STATS: IAgentSessionHistoryStats = {
  toolUsage: {},
  touchedFiles: [],
  lastAssistantText: null,
  lastUserText: null,
  firstUserTs: null,
  lastAssistantTs: null,
  turnDurationMs: null,
};

const PATH_IN_SUMMARY = /(?:^|\s)((?:\/|\.{0,2}\/)?[\w.@/-]+\.[\w]+)(?=\s|$|\))/;

export const readAgySessionHistoryStats = async (
  source: ITranscriptSource,
): Promise<IAgentSessionHistoryStats> => {
  const entries = await readEntries(source);
  if (!entries || entries.length === 0) return EMPTY_STATS;

  const toolUsage: Record<string, number> = {};
  const touchedFiles = new Set<string>();
  let lastAssistantText: string | null = null;
  let lastUserText: string | null = null;
  let firstUserTs: number | null = null;
  let lastAssistantTs: number | null = null;

  for (const entry of entries) {
    if (entry.type === 'tool-call') {
      toolUsage[entry.toolName] = (toolUsage[entry.toolName] ?? 0) + 1;
      const filePath = entry.filePath ?? entry.summary.match(PATH_IN_SUMMARY)?.[1];
      if (filePath) touchedFiles.add(path.normalize(filePath));
    } else if (entry.type === 'user-message') {
      lastUserText = entry.text;
      if (firstUserTs === null) firstUserTs = entry.timestamp;
    } else if (entry.type === 'assistant-message') {
      lastAssistantText = entry.markdown;
      lastAssistantTs = entry.timestamp;
    }
  }

  return {
    toolUsage,
    touchedFiles: [...touchedFiles],
    lastAssistantText,
    lastUserText,
    firstUserTs,
    lastAssistantTs,
    turnDurationMs: firstUserTs !== null && lastAssistantTs !== null ? lastAssistantTs - firstUserTs : null,
  };
};
