import type { IFleetCostConfig } from '@/lib/fleet-cost/config';
import { HOURS_PER_MONTH, STANDARD_FREE_ON_PUBLIC } from '@/lib/fleet-cost/config';
import type {
  IFleetHeadline, IGhLabelRow, IMoney, IRunnerBox, IRunnerPoolTotals, TFleetAlert,
} from '@/types/fleet-cost';

// The fleet & cost view's arithmetic (MC-2). Pure: every figure here is an estimate from configured prices, and a
// figure it cannot price is null with the reason, never 0.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60_000;
export const IDLE_SPEND_MS = 30 * MINUTE_MS;

const SYDNEY = 'Australia/Sydney';

/** The Sydney wall clock at `ms`, read as if it were UTC: its difference from `ms` is the zone's offset there. */
const sydneyWallAsUtc = (ms: number): number => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-AU', {
    timeZone: SYDNEY, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
};

/** Midnight of the owner's day (AEDT/AEST) that holds `now`, epoch ms. */
export const aedtDayStart = (now: number): number => {
  const wall = sydneyWallAsUtc(now);
  const wallMidnight = wall - (((wall % DAY_MS) + DAY_MS) % DAY_MS);
  // The offset at the guess, not at `now`: a day that changes zone at 02:00 has a different offset at midnight.
  const guess = wallMidnight - (wall - now);
  return wallMidnight - (sydneyWallAsUtc(guess) - guess);
};

const UP_STATES = new Set(['pending', 'running']);
const DOWN_STATES = new Set(['stopping', 'stopped', 'shutting-down', 'terminated']);

export const isUp = (box: IRunnerBox): boolean => UP_STATES.has(box.state);

/** The one stretch of a box this read can see: its last start to now, or to when it stopped; null when unknown. */
export const boxInterval = (box: IRunnerBox, now: number): [number, number] | null => {
  if (box.launchedAt === null) return null;
  if (UP_STATES.has(box.state)) return [box.launchedAt, now];
  if (DOWN_STATES.has(box.state) && box.stoppedAt !== null && box.stoppedAt >= box.launchedAt) return [box.launchedAt, box.stoppedAt];
  return null;
};

export const overlapHours = ([start, end]: [number, number], from: number, to: number): number =>
  Math.max(0, Math.min(end, to) - Math.max(start, from)) / HOUR_MS;

/** "Up" for a running box: hours since its last start. */
export const hoursUp = (box: IRunnerBox, now: number): number | null =>
  (isUp(box) && box.launchedAt !== null ? Math.max(0, now - box.launchedAt) / HOUR_MS : null);

const round2 = (n: number): number => Math.round(n * 100) / 100;
const money = (usd: number): IMoney => ({ usd: round2(usd), why: null });
const noMoney = (why: string): IMoney => ({ usd: null, why });

/** A volume exists until its box is terminated: it bills while the box is stopped too. */
const holdsVolume = (box: IRunnerBox): boolean => box.state !== 'terminated' && box.state !== 'shutting-down';

/** In service as the owner's cap counts it (launch.sh, RC-038): not retired, and pending, running, stopping or stopped. */
export const inService = (box: IRunnerBox): boolean =>
  box.tier !== 'retired' && ['pending', 'running', 'stopping', 'stopped'].includes(box.state);

export const poolTotals = (boxes: readonly IRunnerBox[], config: IFleetCostConfig, now: number): IRunnerPoolTotals => {
  const todayStart = aedtDayStart(now);
  const weekStart = now - 7 * DAY_MS;
  const up = boxes.filter(isUp);
  const unpriced = [...new Set(boxes.filter((box) => !Object.hasOwn(config.instanceUsdPerHour, box.type)).map((box) => box.type))];
  const price = (box: IRunnerBox): number => config.instanceUsdPerHour[box.type] ?? 0;
  const ebsPerBoxHour = (config.ebsGbPerBox * config.gp3UsdPerGbMonth) / HOURS_PER_MONTH;
  const volumes = boxes.filter(holdsVolume).length;

  let boxHoursToday = 0;
  let boxHours7d = 0;
  let computeToday = 0;
  for (const box of boxes) {
    const interval = boxInterval(box, now);
    if (!interval) continue;
    const today = overlapHours(interval, todayStart, now);
    boxHoursToday += today;
    boxHours7d += overlapHours(interval, weekStart, now);
    computeToday += today * price(box);
  }
  const perHour = up.reduce((sum, box) => sum + price(box), 0) + volumes * ebsPerBoxHour;
  const why = unpriced.length ? `no hourly price for ${unpriced.join(', ')} (set cost.aws.price.<type>)` : null;
  const priced = (usd: number): IMoney => (why ? noMoney(why) : money(usd));
  const inServiceCount = boxes.filter(inService).length;
  return {
    running: up.length,
    inService: inServiceCount,
    cap: config.poolCap,
    overCap: inServiceCount > config.poolCap,
    boxHoursToday: round2(boxHoursToday),
    boxHours7d: round2(boxHours7d),
    usdPerHourNow: priced(perHour),
    usdToday: priced(computeToday + (volumes * ebsPerBoxHour * (now - todayStart)) / HOUR_MS),
    projectedUsdPerDay: priced(perHour * 24),
    projectedUsdPerMonth: priced(perHour * HOURS_PER_MONTH),
  };
};

/** One job as the GitHub reader keeps it. */
export interface IGhJob {
  runId: number;
  labels: string[];
  status: string;
  createdAt: number | null;
  startedAt: number | null;
  completedAt: number | null;
  /** The job's repo is public: its standard GitHub-hosted runners are free. */
  publicRepo: boolean;
}

/** GitHub bills each job rounded up to the whole minute; a job that never ran (no start, or no end yet) is 0. */
export const jobMinutes = (job: IGhJob): number => {
  if (job.startedAt === null || job.completedAt === null || job.completedAt <= job.startedAt) return 0;
  return Math.ceil((job.completedAt - job.startedAt) / MINUTE_MS);
};

/** The label a job is billed under: its first label that is not `self-hosted`; `(no label)` when it names none. */
export const jobLabel = (job: IGhJob): string => job.labels.find((label) => label !== 'self-hosted') ?? job.labels[0] ?? '(no label)';

export const isSelfHosted = (job: IGhJob, poolLabels: readonly string[]): boolean =>
  job.labels.includes('self-hosted') || job.labels.some((label) => poolLabels.includes(label));

const ACTIVE = new Set(['in_progress']);
const WAITING = new Set(['queued', 'waiting', 'pending', 'requested']);

/** A job queued or running now. */
export const isJobActive = (job: IGhJob): boolean => ACTIVE.has(job.status) || WAITING.has(job.status);

/** A public repo's job on a standard runner costs nothing (GitHub's pricing page). */
export const isFreeJob = (job: IGhJob): boolean => job.publicRepo && STANDARD_FREE_ON_PUBLIC.includes(jobLabel(job));

interface ILabelAcc extends IGhLabelRow {
  billable24h: number;
  billable7d: number;
}

/** A job ends in the window when it completed in it; minutes count against the window the job ended in. */
export const labelRows = (jobs: readonly IGhJob[], config: IFleetCostConfig, now: number): IGhLabelRow[] => {
  const rows = new Map<string, ILabelAcc>();
  for (const job of jobs) {
    const label = jobLabel(job);
    let row = rows.get(label);
    if (!row) {
      row = {
        label, selfHosted: isSelfHosted(job, config.poolLabels), inProgress: 0, queued: 0, minutes24h: 0, minutes7d: 0, freeMinutes7d: 0,
        usd24h: money(0), usd7d: money(0), billable24h: 0, billable7d: 0,
      };
      rows.set(label, row);
    }
    if (ACTIVE.has(job.status)) row.inProgress += 1;
    else if (WAITING.has(job.status)) row.queued += 1;
    if (job.completedAt === null) continue;
    const minutes = jobMinutes(job);
    const free = isFreeJob(job);
    if (job.completedAt > now - DAY_MS) {
      row.minutes24h += minutes;
      if (!free) row.billable24h += minutes;
    }
    if (job.completedAt > now - 7 * DAY_MS) {
      row.minutes7d += minutes;
      if (free) row.freeMinutes7d += minutes;
      else row.billable7d += minutes;
    }
  }
  return [...rows.values()].map(({ billable24h, billable7d, ...row }): IGhLabelRow => {
    if (row.selfHosted) {
      const why = 'self-hosted: its cost is the EC2 pool above';
      return { ...row, usd24h: noMoney(why), usd7d: noMoney(why) };
    }
    const priced = Object.hasOwn(config.ghUsdPerMinute, row.label);
    const cost = (billable: number): IMoney => {
      if (billable === 0) return money(0);
      return priced ? money(billable * config.ghUsdPerMinute[row.label]) : noMoney(`no per-minute price for ${row.label} (set cost.gh.price.${row.label})`);
    };
    return { ...row, usd24h: cost(billable24h), usd7d: cost(billable7d) };
  }).sort((a, b) => b.minutes7d - a.minutes7d || a.label.localeCompare(b.label));
};

/** The GitHub-hosted total: the priced labels' sum; any unpriced hosted label makes it not estimated. */
export const hostedTotal = (rows: readonly IGhLabelRow[], key: 'usd24h' | 'usd7d'): IMoney => {
  const hosted = rows.filter((row) => !row.selfHosted);
  const missing = hosted.find((row) => row[key].usd === null);
  if (missing) return noMoney(missing[key].why ?? `no price for ${missing.label}`);
  return money(hosted.reduce((sum, row) => sum + (row[key].usd ?? 0), 0));
};

/**
 * The idle clock: when the pool was first seen with boxes up and no pool job queued or running. `poolJobsActive` null
 * (a pool repo's jobs could not be read) leaves the clock unknown. The clock starts at the first read that saw it, so a server
 * restart restarts it: the face says "for at least".
 */
export const nextIdleSince = (previous: number | null, boxesUp: number | null, poolJobsActive: number | null, now: number): number | null => {
  if (boxesUp === null || poolJobsActive === null || boxesUp === 0 || poolJobsActive > 0) return null;
  return previous ?? now;
};

export const headlineAlerts = (
  totals: IRunnerPoolTotals | null, idleSince: number | null, now: number,
): Array<{ alert: TFleetAlert; reason: string }> => {
  const alerts: Array<{ alert: TFleetAlert; reason: string }> = [];
  if (totals?.overCap) alerts.push({ alert: 'over-cap', reason: `${totals.inService} boxes in service, over the cap of ${totals.cap}` });
  if (totals && idleSince !== null && now - idleSince > IDLE_SPEND_MS) {
    const minutes = Math.floor((now - idleSince) / MINUTE_MS);
    alerts.push({ alert: 'idle-spend', reason: `${totals.running} boxes up with no pool job queued or running for at least ${minutes} min` });
  }
  return alerts;
};

export const buildHeadline = (input: {
  totals: IRunnerPoolTotals | null;
  poolWhy: string | null;
  agents: { tabs: number; machines: number } | null;
  idleSince: number | null;
  now: number;
}): IFleetHeadline => {
  const why = input.poolWhy ?? 'the runner pool is not read';
  return {
    boxesUp: input.totals?.running ?? null,
    usdPerHour: input.totals?.usdPerHourNow ?? noMoney(why),
    usdToday: input.totals?.usdToday ?? noMoney(why),
    agentTabs: input.agents?.tabs ?? null,
    machines: input.agents?.machines ?? null,
    alerts: headlineAlerts(input.totals, input.idleSince, input.now),
  };
};
