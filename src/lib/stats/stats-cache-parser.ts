import dayjs from 'dayjs';
import type {
  IStatsCache,
  IStatsCacheDailyActivity,
  IStatsCacheDailyTokens,
  IOverviewResponse,
  TPeriod,
} from '@/types/stats';
import { isDateStringWithinPeriod } from './period-filter';
import { calculateCostByFullId } from '@/lib/claude-tokens';
import { addProviderUsage, createEmptyByProvider, sumProviderModelTokens } from './provider-usage';

const estimateCostFromUsage = (
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  cacheCreation5m: number,
  cacheCreation1h: number,
): number => calculateCostByFullId(model, input, output, cacheCreation5m, cacheCreation1h, cacheRead);

export const buildOverview = (cache: IStatsCache, period: TPeriod): IOverviewResponse => {
  const filteredDaily = cache.dailyActivity.filter((d) => isDateStringWithinPeriod(d.date, period));
  const filteredTokens = cache.dailyModelTokens.filter((d) => isDateStringWithinPeriod(d.date, period));

  const totalSessions = period === 'all'
    ? cache.totalSessions
    : filteredDaily.reduce((sum, d) => sum + d.sessionCount, 0);

  const totalMessages = period === 'all'
    ? cache.totalMessages
    : filteredDaily.reduce((sum, d) => sum + d.messageCount, 0);

  const totalToolCalls = filteredDaily.reduce((sum, d) => sum + d.toolCallCount, 0);

  const previousDaily = getPreviousPeriodDaily(cache.dailyActivity, period);
  const previousSessions = previousDaily.reduce((sum, d) => sum + d.sessionCount, 0);
  const previousMessages = previousDaily.reduce((sum, d) => sum + d.messageCount, 0);

  const modelTokens: Record<string, { input: number; output: number; cacheRead: number; cacheCreation: number; cacheCreation5m: number; cacheCreation1h: number; cost: number }> = {};
  if (period === 'all') {
    for (const [model, usage] of Object.entries(cache.modelUsage)) {
      modelTokens[model] = {
        input: usage.inputTokens,
        output: usage.outputTokens,
        cacheRead: usage.cacheReadInputTokens,
        cacheCreation: usage.cacheCreationInputTokens,
        cacheCreation5m: usage.cacheCreation5mInputTokens,
        cacheCreation1h: usage.cacheCreation1hInputTokens,
        cost: estimateCostFromUsage(
          model,
          usage.inputTokens,
          usage.outputTokens,
          usage.cacheReadInputTokens,
          usage.cacheCreation5mInputTokens,
          usage.cacheCreation1hInputTokens,
        ),
      };
    }
  } else {
    for (const day of filteredTokens) {
      for (const [model, breakdown] of Object.entries(day.tokensByModel)) {
        if (!modelTokens[model]) {
          modelTokens[model] = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation5m: 0, cacheCreation1h: 0, cost: 0 };
        }
        modelTokens[model].input += breakdown.input;
        modelTokens[model].output += breakdown.output;
        modelTokens[model].cacheRead += breakdown.cacheRead;
        modelTokens[model].cacheCreation += breakdown.cacheCreation;
        modelTokens[model].cacheCreation5m += breakdown.cacheCreation5m;
        modelTokens[model].cacheCreation1h += breakdown.cacheCreation1h;
      }
    }

    for (const [model, tokens] of Object.entries(modelTokens)) {
      tokens.cost = estimateCostFromUsage(
        model,
        tokens.input,
        tokens.output,
        tokens.cacheRead,
        tokens.cacheCreation5m,
        tokens.cacheCreation1h,
      );
    }
  }

  const dailyTokens = filteredTokens.map((d) => {
    let input = 0, output = 0, cacheRead = 0, cacheCreation = 0;
    for (const breakdown of Object.values(d.tokensByModel)) {
      input += breakdown.input;
      output += breakdown.output;
      cacheRead += breakdown.cacheRead;
      cacheCreation += breakdown.cacheCreation;
    }
    return { date: d.date, input, output, cacheRead, cacheCreation };
  });

  const today = dayjs().format('YYYY-MM-DD');
  const startOfMonth = dayjs().startOf('month').format('YYYY-MM-DD');
  const todayMessages = cache.dailyActivity.find((d) => d.date === today)?.messageCount ?? 0;
  const thisMonthMessages = cache.dailyActivity
    .filter((d) => d.date >= startOfMonth)
    .reduce((sum, d) => sum + d.messageCount, 0);

  const totalCost = Object.values(modelTokens).reduce((sum, m) => sum + m.cost, 0);

  const estimateCostForDates = (dates: IStatsCacheDailyTokens[]): number => {
    let cost = 0;
    for (const day of dates) {
      for (const [model, breakdown] of Object.entries(day.tokensByModel)) {
        cost += estimateCostFromUsage(
          model,
          breakdown.input,
          breakdown.output,
          breakdown.cacheRead,
          breakdown.cacheCreation5m,
          breakdown.cacheCreation1h,
        );
      }
    }
    return cost;
  };

  const todayCost = estimateCostForDates(
    cache.dailyModelTokens.filter((d) => d.date === today),
  );
  const thisMonthCost = estimateCostForDates(
    cache.dailyModelTokens.filter((d) => d.date >= startOfMonth),
  );
  const previousCost = estimateCostForDates(
    getPreviousPeriodTokens(cache.dailyModelTokens, period),
  );

  const byProvider = addProviderUsage(createEmptyByProvider(), 'claude', {
    ...sumProviderModelTokens(modelTokens, 'claude'),
    totalCost,
    sessions: totalSessions,
    messages: totalMessages,
  });

  return {
    byProvider,
    totalSessions,
    totalMessages,
    previousSessions,
    previousMessages,
    totalToolCalls,
    dailyActivity: filteredDaily,
    modelTokens,
    dailyTokens,
    todayMessages,
    thisMonthMessages,
    totalCost,
    todayCost,
    thisMonthCost,
    previousCost,
    hourlyDistribution: cache.hourCounts,
    dayHourDistribution: cache.dayHourCounts,
    firstSessionDate: cache.firstSessionDate,
    lastComputedDate: cache.lastComputedDate,
    computedAt: new Date().toISOString(),
  };
};

const getPreviousPeriodRange = (period: TPeriod): { prevStart: dayjs.Dayjs; prevEnd: dayjs.Dayjs } | null => {
  if (period === 'all' || period === 'today') return null;
  const days = period === '7d' ? 7 : 30;
  return {
    prevStart: dayjs().subtract(days * 2, 'day').startOf('day'),
    prevEnd: dayjs().subtract(days, 'day').startOf('day'),
  };
};

const isInPreviousPeriod = (dateStr: string, period: TPeriod): boolean => {
  const range = getPreviousPeriodRange(period);
  if (!range) return false;
  const date = dayjs(dateStr);
  return (date.isAfter(range.prevStart) || date.isSame(range.prevStart)) && date.isBefore(range.prevEnd);
};

const getPreviousPeriodDaily = (
  allDaily: IStatsCacheDailyActivity[],
  period: TPeriod,
): IStatsCacheDailyActivity[] => {
  return allDaily.filter((d) => isInPreviousPeriod(d.date, period));
};

const getPreviousPeriodTokens = (
  allTokens: IStatsCacheDailyTokens[],
  period: TPeriod,
): IStatsCacheDailyTokens[] => {
  return allTokens.filter((d) => isInPreviousPeriod(d.date, period));
};
