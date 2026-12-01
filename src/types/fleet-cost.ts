// The Mission Control fleet & cost view (MC-2): the CI runner pool on EC2, the GitHub-hosted jobs, the agent tabs per
// machine and the AI spend, each with the time it was read. Every money figure is an estimate from configured prices;
// a figure the server could not read is a refusal or a failure with its reason, never 0.

/** A read the account is not allowed to make (403, a denied IAM action, a 404 repo). */
export interface IFleetRefusal {
  state: 'refused';
  reason: string;
  readAt: number;
}

/** A read that failed for another reason; the face offers Retry. */
export interface IFleetFailure {
  state: 'failed';
  reason: string;
  readAt: number;
}

/** No read has finished yet since the server started. */
export interface IFleetPending {
  state: 'pending';
}

export type TFleetSection<T> = ({ state: 'read'; readAt: number } & T) | IFleetRefusal | IFleetFailure | IFleetPending;

export type TRunnerBoxState = 'pending' | 'running' | 'stopping' | 'stopped' | 'shutting-down' | 'terminated';

export interface IRunnerBox {
  id: string;
  name: string | null;
  type: string;
  /** The EC2 state name as served; the face maps it through a label map. */
  state: string;
  tier: string | null;
  role: string | null;
  /** EC2 `LaunchTime`: the box's last start, epoch ms. */
  launchedAt: number | null;
  /** When a stopped or terminated box stopped, from its state transition reason; null when it does not say. */
  stoppedAt: number | null;
  drain: boolean;
}

export interface IMoney {
  /** null: not estimated; `why` says why. */
  usd: number | null;
  why: string | null;
}

export interface IRunnerPoolTotals {
  running: number;
  /** Boxes the owner's cap counts: not tier=retired, in pending, running, stopping or stopped (RC-038, launch.sh). */
  inService: number;
  cap: number;
  overCap: boolean;
  boxHoursToday: number;
  boxHours7d: number;
  usdPerHourNow: IMoney;
  usdToday: IMoney;
  projectedUsdPerDay: IMoney;
  projectedUsdPerMonth: IMoney;
}

export interface IRunnerPoolView {
  boxes: IRunnerBox[];
  totals: IRunnerPoolTotals;
  /** The prices the estimate used, for the face's basis line. */
  basis: { instanceUsdPerHour: Record<string, number>; ebsGbPerBox: number; gp3UsdPerGbMonth: number; hoursPerMonth: number };
  /** Actual billed cost: always a refusal or failure today (the agent role holds no ce:GetCostAndUsage). */
  billed: IFleetRefusal | IFleetFailure | { state: 'read'; usdMonthToDate: number; readAt: number };
}

export interface IGhLabelRow {
  label: string;
  selfHosted: boolean;
  inProgress: number;
  queued: number;
  minutes24h: number;
  minutes7d: number;
  usd24h: IMoney;
  usd7d: IMoney;
}

export interface IGhRepoRow {
  repo: string;
  state: 'read' | 'refused' | 'failed';
  reason: string | null;
  readAt: number | null;
  /** Runs created in the last 7 days that the reader listed, and of those whose jobs it has read. */
  runs7d: number;
  runsWithJobs7d: number;
  /** The oldest run creation time listed so far; the 7-day list is complete once it reaches 7 days back. */
  listedSince: number | null;
  listComplete: boolean;
}

export interface IGhHostedView {
  repos: IGhRepoRow[];
  labels: IGhLabelRow[];
  /** Pool-label jobs queued or in progress now, across the readable repos; null when no repo read. */
  poolJobsActive: number | null;
  totals: { usd24h: IMoney; usd7d: IMoney };
  basis: { usdPerMinute: Record<string, number>; poolLabels: string[] };
}

export interface IAgentTabGroup {
  providerId: string | null;
  model: string | null;
  effort: string | null;
  busy: number;
  idle: number;
  unknown: number;
}

export interface IAgentHostRow {
  host: string;
  local: boolean;
  tabs: number;
  busy: number;
  idle: number;
  unknown: number;
  groups: IAgentTabGroup[];
  metrics: { state: 'measured'; threads: number; load1: number; memTotalBytes: number; memAvailableBytes: number; readAt: number }
    | { state: 'not-measured'; reason: string };
}

export interface IAiSpendView {
  todayUsd: number | null;
  weekUsd: number | null;
  todayTokens: number;
  weekTokens: number;
  index: 'ready' | 'indexing' | 'unavailable';
  error: string | null;
}

export type TFleetAlert = 'over-cap' | 'idle-spend';

export interface IFleetHeadline {
  boxesUp: number | null;
  usdPerHour: IMoney;
  usdToday: IMoney;
  agentTabs: number | null;
  machines: number | null;
  alerts: Array<{ alert: TFleetAlert; reason: string }>;
}

export interface IFleetCostView {
  generatedAt: number;
  headline: IFleetHeadline;
  pool: TFleetSection<IRunnerPoolView>;
  github: TFleetSection<IGhHostedView>;
  agents: TFleetSection<{ hosts: IAgentHostRow[] }>;
  ai: TFleetSection<IAiSpendView>;
  /** When the pool has had boxes up and no pool job active; null when not idle or not measured. */
  idleSince: number | null;
}
