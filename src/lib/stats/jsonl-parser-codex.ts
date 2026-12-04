import path from 'path';
import { isWithinPeriod } from './period-filter';
import { calculateOpenAICost } from '@/lib/openai-tokens';
import { shortenCwd } from './daily-report-builder';
import type { IProjectStats, ISessionStats, TPeriod } from '@/types/stats';
import type { ISessionStats as ITimelineSessionStats } from '@/types/timeline';
import { agentHome } from '@/lib/homes';
import { agentDirEntries, agentStat, transcriptSource } from '@/lib/path-validation';
import {
  readTranscript, settleTranscriptReads, transcriptLines, TranscriptsUnreadableError, type ITranscriptSource,
  type TTranscriptRead,
} from '@/lib/transcript-source';

/** The Codex sessions folder, from the agent home as it is now. */
const sessionsRoot = (): string => path.join(agentHome(), '.codex', 'sessions');
const TAIL_BYTES = 1024 * 1024;
const CACHE_TTL_MS = 30_000;
const CONCURRENCY_LIMIT = 10;

export interface ICodexRateLimitsBucket {
  usedPercent: number;
  windowMinutes?: number;
  resetsInSeconds?: number;
}

export interface ICodexRateLimits {
  primary?: ICodexRateLimitsBucket;
  secondary?: ICodexRateLimitsBucket;
}

export interface ICodexExtras {
  rateLimits: ICodexRateLimits | null;
  modelContextWindow: number | null;
  cachedInputTokens: number | null;
  reasoningOutputTokens: number | null;
  capturedAt: number;
}

export interface ICodexSessionStats {
  sessionId: string;
  jsonlPath: string;
  startedAt: number;
  cwd: string | null;
  model: string | null;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  currentContextTokens: number;
  contextWindowSize: number;
  usedPercentage: number | null;
  cost: number | null;
  extras: ICodexExtras | null;
}

interface ICacheEntry {
  stats: ICodexSessionStats | null;
  mtimeMs: number;
  cachedAt: number;
}

interface ICodexSessionActivity {
  sessionId: string | null;
  cwd: string | null;
  startedAt: number;
  lastActivityAt: number;
  messageCount: number;
  userMessages: { timestamp: number; text: string }[];
}

const g = globalThis as unknown as { __ptCodexStatsCache?: Map<string, ICacheEntry> };
if (!g.__ptCodexStatsCache) g.__ptCodexStatsCache = new Map();
const cache = g.__ptCodexStatsCache;

const dayDirPath = (date: Date): string =>
  path.join(
    sessionsRoot(),
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  );

const dateFromString = (date: string): Date | null => {
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!year || !month || !day) return null;
  return new Date(year, month - 1, day);
};

const runWithConcurrency = async <T>(tasks: (() => Promise<T>)[], limit: number): Promise<T[]> => {
  const results: T[] = [];
  let index = 0;

  const runNext = async (): Promise<void> => {
    while (index < tasks.length) {
      const current = index++;
      results[current] = await tasks[current]();
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, () => runNext()));
  return results;
};

/**
 * Every transcript below `dir`, listed by the agent side (S5b2-2c): an absent folder has none; any other listing
 * failure rejects, so a listing the side cannot make never reads as no transcripts. A link counts as what it leads to.
 */
const collectAllCodexJsonlPaths = async (dir = sessionsRoot()): Promise<string[]> => {
  const paths: string[] = [];
  for (const entry of await agentDirEntries(dir)) {
    const entryPath = path.join(dir, entry.name);
    const kind = entry.kind === 'symlink' ? (await agentStat(entryPath))?.kind : entry.kind;
    if (kind === 'dir') {
      paths.push(...await collectAllCodexJsonlPaths(entryPath));
    } else if (kind === 'file' && entry.name.endsWith('.jsonl')) {
      paths.push(entryPath);
    }
  }
  return paths;
};

const collectCodexJsonlPathsForDates = async (dates: Iterable<string>): Promise<string[]> => {
  const allPaths: string[] = [];
  for (const date of dates) {
    const parsed = dateFromString(date);
    if (!parsed) continue;
    for (const { name } of await agentDirEntries(dayDirPath(parsed))) {
      if (name.endsWith('.jsonl')) allPaths.push(path.join(dayDirPath(parsed), name));
    }
  }
  return allPaths;
};

const collectCodexJsonlPathsForPeriod = async (period: TPeriod): Promise<string[]> => {
  if (period === 'all') return collectAllCodexJsonlPaths();

  const dates: string[] = [];
  const today = new Date();
  const daysBack = period === 'today' ? 1 : period === '7d' ? 7 : 30;
  for (let i = 0; i < daysBack; i++) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    dates.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  }
  return collectCodexJsonlPathsForDates(dates);
};

interface ICodexTokenUsage {
  total_tokens?: number;
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

interface ITokenCountInfo {
  total_token_usage?: {
    total_tokens?: number;
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
  };
  last_token_usage?: ICodexTokenUsage;
  model_context_window?: number;
}

interface ITokenCountRateLimits {
  primary?: { used_percent?: number; window_minutes?: number; resets_at?: number; resets_in_seconds?: number };
  secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number; resets_in_seconds?: number };
}

interface ITokenCountRecord {
  info: ITokenCountInfo;
  rateLimits: ITokenCountRateLimits | null;
}

const num = (raw: unknown): number | null =>
  typeof raw === 'number' && Number.isFinite(raw) ? raw : null;

/** The first non-empty line, when it is the `session_meta` record; read through the source until that line ends. */
const readSessionMetaLine = async (source: ITranscriptSource): Promise<{ sessionId: string | null; startedAt: number; cwd: string | null }> => {
  let result = { sessionId: null as string | null, startedAt: 0, cwd: null as string | null };
  for await (const line of transcriptLines(source)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { type?: string; payload?: { id?: string; timestamp?: string; cwd?: string }; timestamp?: string };
      if (parsed.type !== 'session_meta' || !parsed.payload) break;
      result = {
        sessionId: parsed.payload.id ?? null,
        startedAt: parsed.payload.timestamp ? Date.parse(parsed.payload.timestamp) : (parsed.timestamp ? Date.parse(parsed.timestamp) : 0),
        cwd: parsed.payload.cwd ?? null,
      };
    } catch {}
    break;
  }
  return result;
};

/** The lines of the last `sizeBytes` of the file (its size `fileSize`), without the cut first line. */
const readTailLines = async (source: ITranscriptSource, sizeBytes: number, fileSize: number): Promise<string[]> => {
  const start = Math.max(0, fileSize - sizeBytes);
  const lines = (await source.range(start, fileSize)).data.toString('utf-8').split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (lines.at(-1) === '') lines.pop();
  if (start > 0 && lines.length > 0) lines.shift();
  return lines;
};

/** One transcript's activity, read in full through its source (S5b2-2c consult ruling: a failed read is no activity). */
const parseCodexActivityFile = (jsonlPath: string): Promise<TTranscriptRead<ICodexSessionActivity>> =>
  readTranscript(transcriptSource(jsonlPath), parseCodexActivity);

const parseCodexActivity = async (source: ITranscriptSource): Promise<ICodexSessionActivity> => {
  const activity: ICodexSessionActivity = {
    sessionId: null,
    cwd: null,
    startedAt: 0,
    lastActivityAt: 0,
    messageCount: 0,
    userMessages: [],
  };

  for await (const line of transcriptLines(source)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        timestamp?: string;
        type?: string;
        payload?: {
          id?: string;
          timestamp?: string;
          cwd?: string;
          type?: string;
          message?: string;
        };
      };
      const timestampMs = parsed.timestamp ? Date.parse(parsed.timestamp) : 0;
      if (timestampMs && timestampMs > activity.lastActivityAt) {
        activity.lastActivityAt = timestampMs;
      }

      if (parsed.type === 'session_meta' && parsed.payload) {
        activity.sessionId = parsed.payload.id ?? activity.sessionId;
        activity.cwd = parsed.payload.cwd ?? activity.cwd;
        const startedAt = parsed.payload.timestamp ? Date.parse(parsed.payload.timestamp) : timestampMs;
        if (startedAt) activity.startedAt = startedAt;
        continue;
      }

      if (parsed.type === 'event_msg' && parsed.payload?.type === 'user_message') {
        const text = typeof parsed.payload.message === 'string' ? parsed.payload.message : '';
        const ts = timestampMs || activity.startedAt;
        if (text && ts) {
          activity.messageCount++;
          activity.userMessages.push({ timestamp: ts, text });
        }
      }
    } catch {
      // skip malformed lines
    }
  }

  if (!activity.startedAt && activity.userMessages.length > 0) {
    activity.startedAt = activity.userMessages[0].timestamp;
  }
  if (!activity.lastActivityAt) {
    activity.lastActivityAt = activity.userMessages.at(-1)?.timestamp ?? activity.startedAt;
  }
  return activity;
};

const extractTailInfo = (lines: string[]): { tokenCount: ITokenCountRecord | null; model: string | null } => {
  let tokenCount: ITokenCountRecord | null = null;
  let model: string | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as {
        type?: string;
        payload?: {
          type?: string;
          model?: string;
          info?: ITokenCountInfo;
          rate_limits?: ITokenCountRateLimits;
        };
      };
      const payload = parsed.payload;
      if (!payload) continue;
      if (!model && parsed.type === 'turn_context' && typeof payload.model === 'string') {
        model = payload.model;
      }
      if (!tokenCount && parsed.type === 'event_msg' && payload.type === 'token_count' && payload.info) {
        tokenCount = {
          info: payload.info,
          rateLimits: payload.rate_limits ?? null,
        };
      }
      if (tokenCount && model) break;
    } catch {}
  }
  return { tokenCount, model };
};

const resetSeconds = (window: { resets_at?: number; resets_in_seconds?: number } | undefined, capturedAt: number): number | undefined => {
  if (!window) return undefined;
  if (typeof window.resets_in_seconds === 'number') return window.resets_in_seconds;
  if (typeof window.resets_at === 'number') {
    return Math.max(0, Math.round(window.resets_at - capturedAt / 1000));
  }
  return undefined;
};

const buildExtras = (record: ITokenCountRecord, capturedAt: number): ICodexExtras => {
  const { info, rateLimits: rl } = record;
  const rateLimits: ICodexRateLimits | null = rl
    ? {
        primary: rl.primary && typeof rl.primary.used_percent === 'number'
          ? {
              usedPercent: rl.primary.used_percent,
              windowMinutes: rl.primary.window_minutes,
              resetsInSeconds: resetSeconds(rl.primary, capturedAt),
            }
          : undefined,
        secondary: rl.secondary && typeof rl.secondary.used_percent === 'number'
          ? {
              usedPercent: rl.secondary.used_percent,
              windowMinutes: rl.secondary.window_minutes,
              resetsInSeconds: resetSeconds(rl.secondary, capturedAt),
            }
          : undefined,
      }
    : null;

  return {
    rateLimits,
    modelContextWindow: num(info.model_context_window),
    cachedInputTokens: num(info.total_token_usage?.cached_input_tokens),
    reasoningOutputTokens: num(info.total_token_usage?.reasoning_output_tokens),
    capturedAt,
  };
};

const parseCodexJsonlFile = async (
  source: ITranscriptSource, stat: { size: number; mtimeMs: number },
): Promise<ICodexSessionStats | null> => {
  const jsonlPath = source.path;
  const meta = await readSessionMetaLine(source);
  if (!meta.sessionId || !meta.startedAt) return null;

  const tailLines = await readTailLines(source, TAIL_BYTES, stat.size);
  const { tokenCount, model } = extractTailInfo(tailLines);
  const info = tokenCount?.info;
  const usage = info?.total_token_usage ?? info?.last_token_usage;

  const inputTokens = usage?.input_tokens ?? 0;
  const cachedInputTokens = usage?.cached_input_tokens ?? 0;
  const outputTokens = usage?.output_tokens ?? 0;
  const reasoningOutputTokens = usage?.reasoning_output_tokens ?? 0;
  const rawTotalTokens = info?.total_token_usage?.total_tokens
    ?? info?.last_token_usage?.total_tokens
    ?? 0;
  const totalTokens = Math.max(0, inputTokens - cachedInputTokens) + outputTokens;
  const currentContextTokens = info?.last_token_usage?.total_tokens ?? rawTotalTokens;
  const contextWindowSize = info?.model_context_window ?? 0;
  const usedPercentage = contextWindowSize > 0
    ? Math.round((currentContextTokens / contextWindowSize) * 100)
    : null;
  const extras = tokenCount ? buildExtras(tokenCount, stat.mtimeMs) : null;
  const cost = calculateOpenAICost(model, inputTokens, cachedInputTokens, outputTokens, contextWindowSize);

  return {
    sessionId: meta.sessionId,
    jsonlPath,
    startedAt: meta.startedAt,
    cwd: meta.cwd,
    model,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
    currentContextTokens,
    contextWindowSize,
    usedPercentage,
    cost,
    extras,
  };
};

/**
 * One transcript's stats, read through one source (S5b2-2c consult ruling): the stat is a tail of no bytes, so every
 * read sees the one file. The cache keeps only a read that succeeded; a failed read is never stored.
 */
const readSessionStats = (jsonlPath: string): Promise<TTranscriptRead<ICodexSessionStats | null>> =>
  readTranscript(transcriptSource(jsonlPath), async (source) => {
    const stat = await source.tail(0, 0);
    const cached = cache.get(jsonlPath);
    if (cached && cached.mtimeMs === stat.mtimeMs && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
      return cached.stats;
    }
    const stats = await parseCodexJsonlFile(source, stat);
    cache.set(jsonlPath, { stats, mtimeMs: stat.mtimeMs, cachedAt: Date.now() });
    return stats;
  });

/** The value of one read: null for an absent file; an unreadable file throws a TranscriptsUnreadableError. */
const valueOrThrow = <T>(read: TTranscriptRead<T>): T | null => {
  if (read.kind === 'read') return read.value;
  if (read.kind === 'absent') return null;
  throw new TranscriptsUnreadableError(read.code, 1, 1);
};

/** A session's stats: null when the file is absent or holds no session; rejects when the file is unreadable. */
export const readCodexSessionStats = async (jsonlPath: string): Promise<ICodexSessionStats | null> =>
  valueOrThrow(await readSessionStats(jsonlPath));

export const readCodexTimelineSessionStats = async (jsonlPath: string): Promise<ITimelineSessionStats | null> => {
  const stats = await readCodexSessionStats(jsonlPath);
  if (!stats) return null;

  return {
    sessionId: stats.sessionId,
    transcriptPath: stats.jsonlPath,
    inputTokens: stats.inputTokens,
    cachedInputTokens: stats.cachedInputTokens,
    outputTokens: stats.outputTokens,
    reasoningOutputTokens: stats.reasoningOutputTokens,
    cost: stats.cost,
    currentContextTokens: stats.currentContextTokens,
    contextWindowSize: stats.contextWindowSize,
    usedPercentage: stats.usedPercentage,
    model: stats.model,
    exceeds200k: stats.currentContextTokens > 200_000,
    receivedAt: Date.now(),
  };
};

export interface ICodexProviderStats {
  daily: { date: string; tokens: number; sessions: number }[];
  totals: { tokens: number; tokensWithCached: number; sessions: number; cachedInputTokens: number };
  extras: ICodexExtras | null;
  sessions: ICodexSessionStats[];
}

export interface ICodexHistoryEntry {
  text: string;
  timestamp: number;
}

const formatDate = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export const parseCodexJsonl = async (period: TPeriod): Promise<ICodexProviderStats> => {
  const jsonlPaths = await collectCodexJsonlPathsForPeriod(period);
  if (jsonlPaths.length === 0) {
    return { daily: [], totals: { tokens: 0, tokensWithCached: 0, sessions: 0, cachedInputTokens: 0 }, extras: null, sessions: [] };
  }

  const results = settleTranscriptReads(await runWithConcurrency(
    jsonlPaths.map((jsonlPath) => () => readSessionStats(jsonlPath)), CONCURRENCY_LIMIT,
  ));
  const sessions: ICodexSessionStats[] = [];
  for (const r of results) {
    if (!r) continue;
    if (!isWithinPeriod(r.startedAt, period)) continue;
    sessions.push(r);
  }

  const dailyMap = new Map<string, { tokens: number; sessions: number }>();
  let totalTokens = 0;
  let cachedInputTokens = 0;
  let tokensWithCached = 0;
  for (const s of sessions) {
    const dateKey = formatDate(s.startedAt);
    const day = dailyMap.get(dateKey) ?? { tokens: 0, sessions: 0 };
    day.tokens += s.totalTokens;
    day.sessions += 1;
    dailyMap.set(dateKey, day);
    totalTokens += s.totalTokens;
    cachedInputTokens += s.cachedInputTokens;
    tokensWithCached += s.totalTokens + s.cachedInputTokens;
  }

  const daily = Array.from(dailyMap.entries())
    .map(([date, v]) => ({ date, tokens: v.tokens, sessions: v.sessions }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const latest = sessions
    .filter((s) => s.extras !== null)
    .sort((a, b) => (b.extras!.capturedAt) - (a.extras!.capturedAt))[0];

  return {
    daily,
    totals: { tokens: totalTokens, tokensWithCached, sessions: sessions.length, cachedInputTokens },
    extras: latest?.extras ?? null,
    sessions,
  };
};

/** Every Codex transcript under `~/.codex/sessions`, for readers that index all of them (spend). */
export const listAllCodexJsonlFiles = (): Promise<string[]> => collectAllCodexJsonlPaths();

export const countCodexJsonlFiles = async (): Promise<number> => {
  const paths = await collectAllCodexJsonlPaths();
  return paths.length;
};

export const parseCodexSessions = async (period: TPeriod): Promise<ISessionStats[]> => {
  const jsonlPaths = await collectCodexJsonlPathsForPeriod(period);
  if (jsonlPaths.length === 0) return [];

  const tasks = jsonlPaths.map((jsonlPath) => async (): Promise<TTranscriptRead<ISessionStats | null>> => {
    const [statsRead, activityRead] = await Promise.all([
      readSessionStats(jsonlPath),
      parseCodexActivityFile(jsonlPath),
    ]);
    if (statsRead.kind === 'unreadable') return statsRead;
    if (activityRead.kind === 'unreadable') return activityRead;
    if (statsRead.kind === 'absent' || activityRead.kind === 'absent') return { kind: 'absent' };
    return { kind: 'read', value: sessionStatsOf(statsRead.value, activityRead.value, period) };
  });

  const results = settleTranscriptReads(await runWithConcurrency(tasks, CONCURRENCY_LIMIT));
  return results
    .filter((s): s is ISessionStats => s !== null)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
};

const sessionStatsOf = (
  stats: ICodexSessionStats | null, activity: ICodexSessionActivity, period: TPeriod,
): ISessionStats | null => {
  if (!stats) return null;
  if (!isWithinPeriod(stats.startedAt, period)) return null;

  const startedAt = stats.startedAt || activity.startedAt;
  const lastActivityAt = Math.max(activity.lastActivityAt, startedAt);
  return {
    sessionId: stats.sessionId,
    project: stats.cwd ? shortenCwd(stats.cwd) : (activity.cwd ? shortenCwd(activity.cwd) : ''),
    startedAt: new Date(startedAt).toISOString(),
    lastActivityAt: new Date(lastActivityAt).toISOString(),
    messageCount: activity.messageCount,
    totalTokens: stats.totalTokens,
    totalTokensWithCached: stats.totalTokens + stats.cachedInputTokens,
    model: stats.model ?? '',
  };
};

export const parseCodexProjects = async (period: TPeriod): Promise<IProjectStats[]> => {
  const sessions = await parseCodexSessions(period);
  const projectMap = new Map<string, IProjectStats>();

  for (const s of sessions) {
    const project = s.project || '(unknown)';
    const existing = projectMap.get(project);
    if (existing) {
      existing.sessionCount++;
      existing.messageCount += s.messageCount;
      existing.totalTokens += s.totalTokens;
    } else {
      projectMap.set(project, {
        project,
        sessionCount: 1,
        messageCount: s.messageCount,
        totalTokens: s.totalTokens,
      });
    }
  }

  return Array.from(projectMap.values()).sort((a, b) => b.totalTokens - a.totalTokens);
};

export const parseCodexTimestampsByDay = async (
  targetDates: Set<string>,
): Promise<Map<string, Map<string, number[]>>> => {
  const jsonlPaths = await collectCodexJsonlPathsForDates(targetDates);
  if (jsonlPaths.length === 0) return new Map();

  const tasks = jsonlPaths.map((jsonlPath) => () => parseCodexActivityFile(jsonlPath));
  const activities = settleTranscriptReads(await runWithConcurrency(tasks, CONCURRENCY_LIMIT));
  const days = new Map<string, Map<string, number[]>>();

  for (const activity of activities) {
    const sessionId = activity.sessionId ? `codex:${activity.sessionId}` : `codex:${activity.startedAt}`;
    for (const message of activity.userMessages) {
      const date = formatDate(message.timestamp);
      if (!targetDates.has(date)) continue;
      let daySessions = days.get(date);
      if (!daySessions) {
        daySessions = new Map();
        days.set(date, daySessions);
      }
      const timestamps = daySessions.get(sessionId);
      if (timestamps) {
        timestamps.push(message.timestamp);
      } else {
        daySessions.set(sessionId, [message.timestamp]);
      }
    }
  }

  return days;
};

export const parseCodexHistory = async (period: TPeriod): Promise<ICodexHistoryEntry[]> => {
  const jsonlPaths = await collectCodexJsonlPathsForPeriod(period);
  if (jsonlPaths.length === 0) return [];

  const tasks = jsonlPaths.map((jsonlPath) => () => parseCodexActivityFile(jsonlPath));
  const activities = settleTranscriptReads(await runWithConcurrency(tasks, CONCURRENCY_LIMIT));
  return activities
    .flatMap((activity) => activity.userMessages)
    .filter((entry) => isWithinPeriod(entry.timestamp, period))
    .sort((a, b) => b.timestamp - a.timestamp);
};

export const clearCodexStatsCache = (): void => cache.clear();
