import { transcriptSource } from '@/lib/path-validation';
import { readTranscript, transcriptText } from '@/lib/transcript-source';
import { parseAgyContent, parseAgyStepLine } from '@/lib/session-parser-agy';
import { listAllAgySessions, readAgySummary } from '@/lib/providers/agy/session-store';
import { isWithinPeriod } from '@/lib/stats/period-filter';
import type { TPeriod } from '@/types/stats';

export interface IAgySessionUsage {
  sessionId: string;
  startedAt: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cost: number;
  costUsd: number | null;
  messageCount: number;
}

export interface IAgyUsageSummary {
  sessions: IAgySessionUsage[];
  messageTimestamps: number[];
}

interface IAgyModelPricing {
  input: number;
  cacheRead: number;
  output: number;
}

const MODEL_PRICING_PREFIXES: ReadonlyArray<{ prefix: string; pricing: IAgyModelPricing }> = [
  { prefix: 'gemini-4-neon', pricing: { input: 3, cacheRead: 0.15, output: 15 } },
  { prefix: 'gemini-pro-orchestrator-neon', pricing: { input: 3, cacheRead: 0.15, output: 15 } },
  { prefix: 'gemini-4-carbon', pricing: { input: 3, cacheRead: 0.3, output: 15 } },
  { prefix: 'gemini-4-hydrogen', pricing: { input: 0.5, cacheRead: 0.05, output: 3 } },
  { prefix: 'gemini-pro-orchestrator-argon', pricing: { input: 0.5, cacheRead: 0.05, output: 3 } },
  { prefix: 'gemini-pro-orchestrator', pricing: { input: 3, cacheRead: 0.3, output: 15 } },
  { prefix: 'claude-opus-5-5', pricing: { input: 5, cacheRead: 0.5, output: 25 } },
  { prefix: 'claude-sonnet-5-5', pricing: { input: 3, cacheRead: 0.3, output: 15 } },
];

export const estimateAgyStepCostUsd = (
  model: string | null,
  uncachedInputTokens: number,
  cacheReadTokens: number,
  outputTokens: number,
): number | null => {
  if (!model) return null;
  const normalized = model.toLowerCase().trim();
  const matched = MODEL_PRICING_PREFIXES.find(
    ({ prefix }) => normalized === prefix || normalized.startsWith(`${prefix}-`),
  );
  if (!matched) return null;
  const mtok = 1_000_000;
  return (
    (Math.max(0, uncachedInputTokens) / mtok) * matched.pricing.input
    + (Math.max(0, cacheReadTokens) / mtok) * matched.pricing.cacheRead
    + (Math.max(0, outputTokens) / mtok) * matched.pricing.output
  );
};

const EMPTY: IAgyUsageSummary = { sessions: [], messageTimestamps: [] };

export interface IAgyTurnTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costUsd: number | null;
  model: string | null;
  firstStepAt: string | null;
  userMessageTimestamps: number[];
}

export const readAgyTurnTotals = (content: string): IAgyTurnTotals => {
  const totals: IAgyTurnTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    model: null,
    firstStepAt: null,
    userMessageTimestamps: [],
  };

  let sawUnpricedTokens = false;

  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    const step = parseAgyStepLine(line);
    if (!step) continue;
    if (!totals.firstStepAt && step.createdAt) totals.firstStepAt = step.createdAt;
    if (step.type !== 'PLANNER_RESPONSE') continue;

    totals.inputTokens += step.inputTokens;
    totals.outputTokens += step.outputTokens;
    totals.cacheReadTokens += step.cacheReadTokens;
    if (step.model) totals.model = step.model;

    const stepTokens = step.inputTokens + step.outputTokens + step.cacheReadTokens;
    if (stepTokens === 0) continue;
    const stepCost = estimateAgyStepCostUsd(step.model, step.inputTokens, step.cacheReadTokens, step.outputTokens);
    if (stepCost === null) {
      sawUnpricedTokens = true;
    } else if (totals.costUsd !== null) {
      totals.costUsd += stepCost;
    }
  }

  if (sawUnpricedTokens) totals.costUsd = null;

  totals.userMessageTimestamps = parseAgyContent(content)
    .filter((entry) => entry.type === 'user-message')
    .map((entry) => entry.timestamp);

  return totals;
};

export const readAgyUsage = async (period: TPeriod): Promise<IAgyUsageSummary> => {
  const refs = await listAllAgySessions();
  if (refs.length === 0) return EMPTY;

  const sessions: IAgySessionUsage[] = [];
  const messageTimestamps: number[] = [];

  for (const ref of refs) {
    const read = await readTranscript(transcriptSource(ref.jsonlPath), transcriptText);
    const content = read.kind === 'read' ? read.value : '';
    const totals = readAgyTurnTotals(content);
    const summary = await readAgySummary(ref.sessionId);
    const startedAt = totals.firstStepAt ?? summary?.createdAt ?? new Date(ref.lastActivityMs).toISOString();
    if (!isWithinPeriod(startedAt, period)) continue;

    sessions.push({
      sessionId: ref.sessionId,
      startedAt: new Date(startedAt).toISOString(),
      model: totals.model ?? summary?.model ?? null,
      inputTokens: totals.inputTokens,
      outputTokens: totals.outputTokens,
      cacheReadTokens: totals.cacheReadTokens,
      cacheCreationTokens: 0,
      cost: totals.costUsd ?? 0,
      costUsd: totals.costUsd,
      messageCount: totals.userMessageTimestamps.length,
    });
    messageTimestamps.push(...totals.userMessageTimestamps);
  }

  return { sessions, messageTimestamps };
};
