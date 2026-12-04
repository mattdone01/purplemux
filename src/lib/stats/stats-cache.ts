import fs from 'fs/promises';
import path from 'path';
import dayjs from 'dayjs';
import { listClaudeProjectsDirs } from '@/lib/workspace-home';
import { readClaudeUsage } from '@/lib/stats/claude-usage-line';
import type {
  IStatsCache,
  IStatsCacheDailyActivity,
  IStatsCacheDailyTokens,
  IStatsCacheModelUsage,
  IStatsCacheLongestSession,
  ITokenBreakdown,
} from '@/types/stats';
import { serverHome } from '@/lib/homes';
import { agentDirEntries, agentStat, transcriptSource } from '@/lib/path-validation';
import {
  readTranscript, settleTranscriptReads, transcriptLines, type ITranscriptSource, type TTranscriptRead,
} from '@/lib/transcript-source';

const CACHE_VERSION = 3;
const CACHE_DIR = path.join(serverHome(), '.purplemux', 'stats');
const CACHE_PATH = path.join(CACHE_DIR, 'cache.json');
const CONCURRENCY_LIMIT = 10;

// --- Cache types ---

interface IDailyModelTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
  cacheCreation5m: number;
  cacheCreation1h: number;
}

const emptyModelTokens = (): IDailyModelTokens => ({
  input: 0, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation5m: 0, cacheCreation1h: 0,
});

interface IStatsDailyData {
  messageCount: number;
  sessionCount: number;
  toolCallCount: number;
  hourCounts: Record<string, number>;
  modelTokens: Record<string, IDailyModelTokens>;
  sessions: { id: string; start: string; end: string; messages: number }[];
}

interface IStatsFileCache {
  version: number;
  lastComputedDate: string;
  days: Record<string, IStatsDailyData>;
}

// --- JSONL parsing ---

/**
 * Every main Claude transcript, listed by the agent side (S5b2-2c): an absent folder has none; any other listing
 * failure rejects, so a listing the side cannot make never reads as no transcripts. A linked project folder counts
 * when it leads to a folder.
 */
export const collectJsonlFiles = async (): Promise<string[]> => {
  const result: string[] = [];
  for (const projectsRoot of await listClaudeProjectsDirs()) {
    for (const entry of await agentDirEntries(projectsRoot)) {
      const projectPath = path.join(projectsRoot, entry.name);
      const kind = entry.kind === 'symlink' ? (await agentStat(projectPath))?.kind : entry.kind;
      if (kind !== 'dir') continue;

      for (const { name: file } of await agentDirEntries(projectPath)) {
        if (file.endsWith('.jsonl') && !/^agent-/.test(file)) {
          result.push(path.join(projectPath, file));
        }
      }
    }
  }
  return result;
};

/** One transcript's day buckets for `targetDates`, read in full through its source (S5b2-2c consult ruling). */
const parseDaysFromFile = (
  filePath: string,
  targetDates: Set<string>,
): Promise<TTranscriptRead<Map<string, IStatsDailyData>>> =>
  readTranscript(transcriptSource(filePath), (source) => parseDays(source, targetDates));

const parseDays = async (
  source: ITranscriptSource,
  targetDates: Set<string>,
): Promise<Map<string, IStatsDailyData>> => {
  const days = new Map<string, IStatsDailyData>();
  const sessionsByDay = new Map<string, Map<string, { start: string; end: string; messages: number }>>();
  const countedUsageIds = new Set<string>();

  for await (const line of transcriptLines(source)) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const timestamp = String(entry.timestamp ?? '');
      if (!timestamp) continue;

      const date = timestamp.slice(0, 10);
      if (!targetDates.has(date)) continue;

      const type = String(entry.type ?? '');
      if (type !== 'user' && type !== 'assistant') continue;

      const sessionId = String(entry.sessionId ?? '');
      const hour = String(new Date(timestamp).getHours());

      let day = days.get(date);
      if (!day) {
        day = { messageCount: 0, sessionCount: 0, toolCallCount: 0, hourCounts: {}, modelTokens: {}, sessions: [] };
        days.set(date, day);
        sessionsByDay.set(date, new Map());
      }

      const daySessions = sessionsByDay.get(date)!;

      if (type === 'user') {
        day.messageCount++;
        day.hourCounts[hour] = (day.hourCounts[hour] ?? 0) + 1;

        if (sessionId) {
          const sess = daySessions.get(sessionId);
          if (sess) {
            sess.messages++;
            if (timestamp > sess.end) sess.end = timestamp;
            if (timestamp < sess.start) sess.start = timestamp;
          } else {
            daySessions.set(sessionId, { start: timestamp, end: timestamp, messages: 1 });
          }
        }
      }

      if (type === 'assistant') {
        const message = entry.message as Record<string, unknown> | undefined;
        if (!message) continue;

        const content = message.content as unknown[];
        if (Array.isArray(content)) {
          const toolUseCount = content.filter(
            (c) => typeof c === 'object' && c !== null && (c as Record<string, unknown>).type === 'tool_use',
          ).length;
          day.toolCallCount += toolUseCount;
        }

        const usage = readClaudeUsage(entry);
        if (usage && (!usage.messageId || !countedUsageIds.has(usage.messageId))) {
          if (usage.messageId) countedUsageIds.add(usage.messageId);
          if (!day.modelTokens[usage.model]) {
            day.modelTokens[usage.model] = emptyModelTokens();
          }
          const mt = day.modelTokens[usage.model];
          mt.input += usage.input;
          mt.output += usage.output;
          mt.cacheRead += usage.cacheRead;
          mt.cacheCreation += usage.cacheCreation;
          mt.cacheCreation5m += usage.cacheCreation5m;
          mt.cacheCreation1h += usage.cacheCreation1h;
        }

        if (sessionId) {
          const sess = daySessions.get(sessionId);
          if (sess) {
            if (timestamp > sess.end) sess.end = timestamp;
            if (timestamp < sess.start) sess.start = timestamp;
          } else {
            daySessions.set(sessionId, { start: timestamp, end: timestamp, messages: 0 });
          }
        }
      }
    } catch {
      // skip malformed lines
    }
  }

  for (const [date, daySessions] of sessionsByDay) {
    const day = days.get(date);
    if (!day) continue;
    day.sessionCount = daySessions.size;
    day.sessions = Array.from(daySessions.entries()).map(([id, s]) => ({
      id,
      start: s.start,
      end: s.end,
      messages: s.messages,
    }));
  }

  return days;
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

  const workers = Array.from({ length: Math.min(limit, tasks.length) }, () => runNext());
  await Promise.all(workers);
  return results;
};

const mergeDailyData = (target: IStatsDailyData, source: IStatsDailyData): void => {
  target.messageCount += source.messageCount;
  target.toolCallCount += source.toolCallCount;

  for (const [hour, count] of Object.entries(source.hourCounts)) {
    target.hourCounts[hour] = (target.hourCounts[hour] ?? 0) + count;
  }

  for (const [model, tokens] of Object.entries(source.modelTokens)) {
    if (!target.modelTokens[model]) {
      target.modelTokens[model] = emptyModelTokens();
    }
    const t = target.modelTokens[model];
    t.input += tokens.input;
    t.output += tokens.output;
    t.cacheRead += tokens.cacheRead;
    t.cacheCreation += tokens.cacheCreation;
    t.cacheCreation5m += tokens.cacheCreation5m;
    t.cacheCreation1h += tokens.cacheCreation1h;
  }

  const existingIds = new Set(target.sessions.map((s) => s.id));
  for (const sess of source.sessions) {
    if (existingIds.has(sess.id)) {
      const existing = target.sessions.find((s) => s.id === sess.id)!;
      existing.messages += sess.messages;
      if (sess.start < existing.start) existing.start = sess.start;
      if (sess.end > existing.end) existing.end = sess.end;
    } else {
      target.sessions.push(sess);
    }
  }
  target.sessionCount = target.sessions.length;
};

// --- Cache read/write ---

const readCache = async (): Promise<IStatsFileCache | null> => {
  try {
    const content = await fs.readFile(CACHE_PATH, 'utf-8');
    const raw = JSON.parse(content) as IStatsFileCache;
    if (raw.version !== CACHE_VERSION) return null;
    return raw;
  } catch {
    return null;
  }
};

const writeCache = async (cache: IStatsFileCache): Promise<void> => {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  await fs.writeFile(CACHE_PATH, JSON.stringify(cache), 'utf-8');
};

// --- In-memory cache for hot path ---

const MEMORY_TTL = 300_000;
let memoryCache: { data: IStatsCache; expiresAt: number } | null = null;

// --- Main: build or update cache, return IStatsCache ---

/** The date of a transcript's first timestamped line, read through its source until that line. */
const findFirstDateFromFile = (filePath: string): Promise<TTranscriptRead<string | null>> =>
  readTranscript(transcriptSource(filePath), async (source) => {
    for await (const line of transcriptLines(source)) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        const ts = String(entry.timestamp ?? '');
        if (ts) return ts.slice(0, 10);
      } catch {
        // skip
      }
    }
    return null;
  });

const findFirstDate = async (): Promise<string | null> => {
  const files = await collectJsonlFiles();
  if (files.length === 0) return null;

  const tasks = files.map((f) => () => findFirstDateFromFile(f));
  const results = settleTranscriptReads(await runWithConcurrency(tasks, CONCURRENCY_LIMIT));
  const dates = results.filter((d): d is string => d !== null);
  if (dates.length === 0) return null;
  dates.sort();
  return dates[0];
};

const computeMissingDays = async (targetDates: Set<string>): Promise<Map<string, IStatsDailyData>> => {
  if (targetDates.size === 0) return new Map();

  const files = await collectJsonlFiles();
  const tasks = files.map((f) => () => parseDaysFromFile(f, targetDates));
  const allResults = settleTranscriptReads(await runWithConcurrency(tasks, CONCURRENCY_LIMIT));

  const merged = new Map<string, IStatsDailyData>();
  for (const fileResult of allResults) {
    for (const [date, data] of fileResult) {
      const existing = merged.get(date);
      if (existing) {
        mergeDailyData(existing, data);
      } else {
        merged.set(date, data);
      }
    }
  }

  return merged;
};

/**
 * The stats of every past day and of today. An unreadable transcript rejects (S5b2-2c consult ruling): nothing is
 * written to the disk cache and nothing is kept in memory, so a stored past day is never replaced by a part of it.
 */
export const getStatsCache = async (): Promise<IStatsCache> => {
  if (memoryCache && Date.now() < memoryCache.expiresAt) {
    return memoryCache.data;
  }

  const yesterday = dayjs().subtract(1, 'day').format('YYYY-MM-DD');
  const today = dayjs().format('YYYY-MM-DD');

  let cache = await readCache();

  const missingDates = new Set<string>();
  missingDates.add(today);

  if (!cache) {
    cache = { version: CACHE_VERSION, lastComputedDate: '', days: {} };
    const firstDate = await findFirstDate();
    if (!firstDate) {
      return buildStatsCache(cache, today);
    }
    let d = dayjs(firstDate);
    const end = dayjs(yesterday);
    while (d.isBefore(end) || d.isSame(end)) {
      missingDates.add(d.format('YYYY-MM-DD'));
      d = d.add(1, 'day');
    }
  } else {
    if (cache.lastComputedDate < yesterday) {
      let d = dayjs(cache.lastComputedDate).add(1, 'day');
      const end = dayjs(yesterday);
      while (d.isBefore(end) || d.isSame(end)) {
        const dateStr = d.format('YYYY-MM-DD');
        if (!cache.days[dateStr]) {
          missingDates.add(dateStr);
        }
        d = d.add(1, 'day');
      }
    }
  }

  const newDays = await computeMissingDays(missingDates);

  for (const [date, data] of newDays) {
    if (date === today) continue;
    cache.days[date] = data;
  }

  cache.lastComputedDate = yesterday;
  await writeCache(cache);

  const todayData = newDays.get(today) ?? null;
  const result = buildStatsCache(cache, today, todayData);

  memoryCache = { data: result, expiresAt: Date.now() + MEMORY_TTL };
  return result;
};

const buildStatsCache = (
  cache: IStatsFileCache,
  today: string,
  todayData?: IStatsDailyData | null,
): IStatsCache => {
  const dailyActivity: IStatsCacheDailyActivity[] = [];
  const dailyModelTokens: IStatsCacheDailyTokens[] = [];
  const modelUsage: Record<string, IStatsCacheModelUsage> = {};
  const hourCounts: Record<string, number> = {};
  const dayHourCounts: Record<string, number> = {};
  let totalSessions = 0;
  let totalMessages = 0;
  let firstSessionDate = '';
  let longestSession: IStatsCacheLongestSession = { sessionId: '', duration: 0, messageCount: 0, timestamp: '' };

  const allDays: [string, IStatsDailyData][] = Object.entries(cache.days);
  if (todayData) {
    allDays.push([today, todayData]);
  }
  allDays.sort((a, b) => a[0].localeCompare(b[0]));

  for (const [date, day] of allDays) {
    if (!firstSessionDate && day.messageCount > 0) {
      firstSessionDate = date;
    }

    dailyActivity.push({
      date,
      messageCount: day.messageCount,
      sessionCount: day.sessionCount,
      toolCallCount: day.toolCallCount,
    });

    const tokensByModel: Record<string, ITokenBreakdown> = {};
    for (const [model, tokens] of Object.entries(day.modelTokens)) {
      tokensByModel[model] = {
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cacheRead,
        cacheCreation: tokens.cacheCreation,
        cacheCreation5m: tokens.cacheCreation5m,
        cacheCreation1h: tokens.cacheCreation1h,
      };

      if (!modelUsage[model]) {
        modelUsage[model] = {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheCreation5mInputTokens: 0,
          cacheCreation1hInputTokens: 0,
          webSearchRequests: 0,
          costUSD: 0,
          contextWindow: 0,
          maxOutputTokens: 0,
        };
      }
      const mu = modelUsage[model];
      mu.inputTokens += tokens.input;
      mu.outputTokens += tokens.output;
      mu.cacheReadInputTokens += tokens.cacheRead;
      mu.cacheCreationInputTokens += tokens.cacheCreation;
      mu.cacheCreation5mInputTokens += tokens.cacheCreation5m;
      mu.cacheCreation1hInputTokens += tokens.cacheCreation1h;
    }

    dailyModelTokens.push({ date, tokensByModel });

    const dow = new Date(date).getDay();
    for (const [hour, count] of Object.entries(day.hourCounts)) {
      hourCounts[hour] = (hourCounts[hour] ?? 0) + count;
      const dhKey = `${dow}-${hour}`;
      dayHourCounts[dhKey] = (dayHourCounts[dhKey] ?? 0) + count;
    }

    totalSessions += day.sessionCount;
    totalMessages += day.messageCount;

    for (const sess of day.sessions) {
      const duration = new Date(sess.end).getTime() - new Date(sess.start).getTime();
      if (duration > longestSession.duration) {
        longestSession = {
          sessionId: sess.id,
          duration,
          messageCount: sess.messages,
          timestamp: sess.start,
        };
      }
    }
  }

  return {
    version: CACHE_VERSION,
    lastComputedDate: today,
    dailyActivity,
    dailyModelTokens,
    modelUsage,
    totalSessions,
    totalMessages,
    longestSession,
    firstSessionDate,
    hourCounts,
    dayHourCounts,
    totalSpeculationTimeSavedMs: 0,
  };
};
