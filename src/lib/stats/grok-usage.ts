import { isAgentSideDown } from '@/lib/agent-side/refusing';
import { transcriptSource } from '@/lib/path-validation';
import {
  readTranscript, settleTranscriptReads, transcriptText, TranscriptsUnreadableError, type TTranscriptRead,
} from '@/lib/transcript-source';
import { GROK_COST_TICKS_PER_USD, parseGrokContent, parseGrokUpdateLine } from '@/lib/session-parser-grok';
import { listAllGrokSessions, readGrokSummary } from '@/lib/providers/grok/session-store';
import { isWithinPeriod } from '@/lib/stats/period-filter';
import type { TPeriod } from '@/types/stats';

export interface IGrokSessionUsage {
  sessionId: string;
  /** ISO timestamp of the session's creation. */
  startedAt: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cost: number;
  messageCount: number;
}

export interface IGrokUsageSummary {
  sessions: IGrokSessionUsage[];
  /** One epoch-ms timestamp per user message, for the hour and day histograms. */
  messageTimestamps: number[];
}

const EMPTY: IGrokUsageSummary = { sessions: [], messageTimestamps: [] };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

interface ITurnTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costTicks: number;
  model: string | null;
  userMessageTimestamps: number[];
}

/**
 * Token and cost truth for a grok session lives in the `turn_completed` updates
 * (`usage.{inputTokens,outputTokens,cachedReadTokens,cacheCreationTokens,
 * costUsdTicks,modelUsage}`), not in `signals.json` — that file carries counts
 * and context-window figures but no per-turn token or spend totals. Verified
 * against two recorded sessions; `costUsdTicks / 1e10` reproduced the
 * `total_cost_usd` the same run printed.
 */
export const readGrokTurnTotals = (content: string): ITurnTotals => {
  const totals: ITurnTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costTicks: 0,
    model: null,
    userMessageTimestamps: [],
  };

  content.split('\n').forEach((line, ordinal) => {
    if (!line.trim()) return;
    const update = parseGrokUpdateLine(line, ordinal);
    if (!update) return;

    if (update.kind !== 'turn_completed') return;
    const usage = isRecord(update.update.usage) ? update.update.usage : null;
    if (!usage) return;

    totals.inputTokens += num(usage.inputTokens);
    totals.outputTokens += num(usage.outputTokens);
    totals.cacheReadTokens += num(usage.cachedReadTokens);
    totals.cacheCreationTokens += num(usage.cacheCreationTokens);
    totals.costTicks += num(usage.costUsdTicks);

    const modelUsage = isRecord(usage.modelUsage) ? usage.modelUsage : {};
    const model = Object.keys(modelUsage)[0];
    if (model) totals.model = model;
  });

  // A message is what the transcript renders as one, so the count comes from
  // the parser's own coalescing rather than a second guess at where a streamed
  // run ends. A gap heuristic disagrees with it in both directions: a slow
  // multi-chunk prompt counts twice, two fast prompts count once.
  totals.userMessageTimestamps = parseGrokContent(content)
    .filter((entry) => entry.type === 'user-message')
    .map((entry) => entry.timestamp);

  return totals;
};

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unreadable';
};

type TGrokSessionRead = { session: IGrokSessionUsage; timestamps: number[] } | null;

/** One session's usage: its summary and its whole transcript, each read through the agent side. */
const readSessionUsage = async (
  ref: Awaited<ReturnType<typeof listAllGrokSessions>>[number], period: TPeriod,
): Promise<TTranscriptRead<TGrokSessionRead>> => {
  let summary: Awaited<ReturnType<typeof readGrokSummary>>;
  try {
    summary = await readGrokSummary(ref.sessionDir);
  } catch (error) {
    if (isAgentSideDown(error)) throw new TranscriptsUnreadableError(codeOf(error), 1, 1);
    return { kind: 'unreadable', code: codeOf(error) };
  }
  const startedAt = summary?.createdAt ?? new Date(ref.lastActivityMs).toISOString();
  if (!isWithinPeriod(startedAt, period)) return { kind: 'read', value: null };

  const read = await readTranscript(transcriptSource(ref.jsonlPath), transcriptText);
  if (read.kind !== 'read') return read;
  const totals = readGrokTurnTotals(read.value);
  return {
    kind: 'read',
    value: {
      session: {
        sessionId: ref.sessionId,
        startedAt: new Date(startedAt).toISOString(),
        model: totals.model ?? summary?.model ?? null,
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        cacheCreationTokens: totals.cacheCreationTokens,
        cost: totals.costTicks / GROK_COST_TICKS_PER_USD,
        messageCount: totals.userMessageTimestamps.length,
      },
      timestamps: totals.userMessageTimestamps,
    },
  };
};

/**
 * Usage across every grok home — the unscoped `~/.grok` and each workspace's
 * own. Each session lives in exactly one home, so walking all of them cannot
 * double-count. A session whose transcript is gone after the listing drops out;
 * any unreadable summary or transcript rejects with a TranscriptsUnreadableError
 * (S5b2-2c consult ruling), never a partial sum.
 */
export const readGrokUsage = async (period: TPeriod): Promise<IGrokUsageSummary> => {
  const refs = await listAllGrokSessions();
  if (refs.length === 0) return EMPTY;

  const reads: TTranscriptRead<TGrokSessionRead>[] = [];
  for (const ref of refs) reads.push(await readSessionUsage(ref, period));

  const sessions: IGrokSessionUsage[] = [];
  const messageTimestamps: number[] = [];
  for (const read of settleTranscriptReads(reads)) {
    if (!read) continue;
    sessions.push(read.session);
    messageTimestamps.push(...read.timestamps);
  }
  return { sessions, messageTimestamps };
};
