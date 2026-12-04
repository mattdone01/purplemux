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
  /** Of minutes7d, the minutes on a public repo's standard runner: free. */
  freeMinutes7d: number;
  usd24h: IMoney;
  usd7d: IMoney;
}

/**
 * Why the GitHub reader made no call (FC1): `floor`, the shared REST budget is under the reader's floor; `cap`, the
 * reader's own hourly cap is reached; `share`, the repos other than the pool repos used their share of the cap (the
 * rest is kept for the pool repos); `back-off`, GitHub answered rate-limited; `unsaved`, the count of calls could not
 * be saved before a call; `no-count`, there was no saved count to trust (a first start, or a lost or damaged file),
 * so the hour counts as spent; `no-rate`, the shared budget could not be read before the first call of its window.
 * The face maps it to words.
 */
export type TGhSkip = 'floor' | 'cap' | 'share' | 'back-off' | 'unsaved' | 'no-count' | 'no-rate';

/** The GitHub section when no repo has figures yet and the reader made no call: why, and when the next call can run. */
export interface IGhPaused {
  state: 'paused';
  reason: TGhSkip;
  until: number;
  readAt: number;
}

/** The GitHub section when no repo has figures: `reason` for the record, and each repo's row so the face words it. */
export interface IGhFailed extends IFleetFailure {
  repos: IGhRepoRow[];
}

export interface IGhRepoRow {
  repo: string;
  /** `read`: in the figures. A repo the last cycle did not list is `read` when an earlier listing is complete. */
  state: 'read' | 'refused' | 'failed';
  /** Null for a repo the last cycle read; else why not. */
  reason: string | null;
  /** When it was read; for a repo the last cycle did not list, when its last complete listing started. */
  readAt: number | null;
  /** Why the last cycle did not list this repo; null when it did, or when its read failed or was refused. */
  skip: TGhSkip | null;
  /** With `skip`: when the next call can run (for `unsaved` and `no-rate`, the next cycle). Null without a skip. */
  skipUntil: number | null;
  /** Runs created in the last 7 days that the reader tracks, and of those whose jobs it has read. */
  runs7d: number;
  runsWithJobs7d: number;
  /**
   * Runs queued or running whose read jobs show none queued or running (never read, or read for an earlier attempt):
   * their jobs may be on the pool, so in a pool repo the pool's jobs are not known while this is above 0.
   */
  activeRunsUnread: number;
  /** The oldest run creation time tracked without a gap; null before the first read. */
  coverSince: number | null;
  publicRepo: boolean;
}

/** How much of a window the hosted figures cover. */
export interface IGhCoverage {
  /** The window is covered only since then (the tracker started later); null: the whole window is covered. */
  since24h: number | null;
  since7d: number | null;
  /** Runs in the window whose jobs are not read yet: the figures are a lower bound. */
  unreadRuns: number;
  /** Watched repos left out of the figures, with why. */
  excluded: Array<{ repo: string; state: 'refused' | 'failed'; reason: string }>;
  /**
   * Runs created after this, in a repo in the figures that the last cycle did not list, are not counted: the figures
   * are a lower bound. Null when every repo in the figures was listed by the last cycle.
   */
  listedThrough: number | null;
  /** The last cycle stopped before it read everything: why, and when the reader may call again. */
  paused: { reason: TGhSkip; until: number } | null;
}

export interface IGhHostedView {
  repos: IGhRepoRow[];
  labels: IGhLabelRow[];
  /** Pool-label jobs queued or in progress now in the pool repos; null when a pool repo did not read. */
  poolJobsActive: number | null;
  /** Why poolJobsActive is null when no pool repo is set; null otherwise. */
  poolJobsWhy: string | null;
  /** The pool repos the last cycle did not read, when poolJobsActive is null for them: the face words each one. */
  poolJobsNotRead: IGhRepoRow[];
  coverage: IGhCoverage;
  totals: { usd24h: IMoney; usd7d: IMoney };
  basis: { usdPerMinute: Record<string, number>; poolLabels: string[]; freeOnPublic: string[] };
}

export interface IAgentTabGroup {
  providerId: string | null;
  model: string | null;
  effort: string | null;
  busy: number;
  idle: number;
}

export interface IAgentHostRow {
  host: string;
  local: boolean;
  /** Live agent tabs: the agent process runs (`isAgentRunning`). */
  tabs: number;
  busy: number;
  idle: number;
  /** Agent tabs whose agent exited, or whose state is not known: not counted as live. */
  notRunning: number;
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
  github: Exclude<TFleetSection<IGhHostedView>, IFleetFailure> | IGhFailed | IGhPaused;
  agents: TFleetSection<{ hosts: IAgentHostRow[] }>;
  ai: TFleetSection<IAiSpendView>;
  /** When the pool has had boxes up and no pool job active; null when not idle or not measured. */
  idleSince: number | null;
}
