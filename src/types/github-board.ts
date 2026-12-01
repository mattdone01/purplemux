// The GitHub flow board (Mission Control, ticket MC-1): what the watched repositories did in a window, read by the
// server from GitHub's GraphQL search in one request and served with the time it was read. Every figure is a number
// GitHub answered or null with the reason it is absent; a repository the agent account cannot read is a refusal row,
// never a row of zeros.

export type TGithubWindow = '24h' | '7d' | '30d';

export const GITHUB_WINDOWS: readonly TGithubWindow[] = ['24h', '7d', '30d'];

/** One sample of durations (ms), with how many items GitHub counted and how many the sample holds. */
export interface IGithubDurationStat {
  /** Items in the sample that fall in the window. */
  sampleSize: number;
  /** Items GitHub counted in the window (the sample is at most this). */
  ofTotal: number;
  /** null when the sample is empty. */
  medianMs: number | null;
  p90Ms: number | null;
}

export interface IGithubWindowMetrics {
  window: TGithubWindow;
  since: number;
  /** The issue figures are null for a repository with issues turned off (MC-1b), and in totals with no such repository. */
  issuesOpened: number | null;
  issuesClosed: number | null;
  /** opened / closed; null when no issue closed (the red flag still says so when any opened). */
  openCloseRatio: number | null;
  netChange: number | null;
  /** More issues opened than closed in the window. */
  redFlag: boolean | null;
  prsOpened: number;
  prsMerged: number;
  prsClosedUnmerged: number;
  timeToMerge: IGithubDurationStat;
  timeToCloseIssue: IGithubDurationStat | null;
}

export interface IGithubMilestone {
  title: string;
  url: string;
  /** Epoch ms, or null when the milestone has no due date. */
  dueOn: number | null;
  open: number;
  closed: number;
  /** 0..100, null when the milestone holds nothing. */
  percentDone: number | null;
  overdue: boolean;
}

export type TGithubRepoState = 'data' | 'refused' | 'failed' | 'not-read';

export interface IGithubRepoBoard {
  repo: string;
  state: TGithubRepoState;
  /** Why the repository has no figures (refused, failed, not read yet); null with data. */
  reason: string | null;
  readAt: number | null;
  /** GitHub's `hasIssuesEnabled`; false: the issue figures are absent, never 0. Null with no read. */
  issuesEnabled: boolean | null;
  openIssues: number | null;
  openPrs: number | null;
  /** Open issues labelled in progress, or with an open linked pull request (see `IN_PROGRESS_RULE`). */
  issuesInProgress: number | null;
  /** More linked issues than were checked: `issuesInProgress` is a lower bound. */
  issuesInProgressAtLeast: boolean;
  windows: IGithubWindowMetrics[] | null;
  milestones: IGithubMilestone[] | null;
  /** Open milestones beyond the ones read. */
  milestonesMore: number;
}

export type TGithubWaitReason = 'review-requested' | 'assigned';

export interface IGithubItemRow {
  repo: string;
  number: number;
  title: string;
  url: string;
  kind: 'pr' | 'issue';
  createdAt: number;
  updatedAt: number;
  reasons: TGithubWaitReason[];
}

export interface IGithubList {
  rows: IGithubItemRow[];
  /** What GitHub counted; null when two cut lists were merged and the union is unknown. */
  total: number | null;
  /** GitHub holds more than the rows read. */
  truncated: boolean;
}

export interface IGithubDailyPoint {
  /** AEDT day start, epoch ms. */
  dayStart: number;
  opened: number;
  closed: number;
}

/** A section with no figures says why; null reason with data. */
export interface IGithubSection<T> {
  data: T | null;
  reason: string | null;
}

export interface IGithubBoard {
  /** When GitHub answered the read these figures come from, epoch ms; null when no read has succeeded. */
  readAt: number | null;
  /** The account the server read as (`viewer.login`), null before a read. */
  readAs: string | null;
  ownerLogin: string;
  watched: string[];
  repos: IGithubRepoBoard[];
  /** The readable repositories summed; refused ones are not counted and are named in `totalsExclude`. */
  totals: IGithubWindowMetrics[] | null;
  totalsExclude: string[];
  /** Why there are no totals (no readable repository, or the watched list changed after the read); null with totals. */
  totalsReason: string | null;
  /** The repositories the last read covered, which can differ from `watched` until the next read. */
  readCovers: string[];
  /** Open pull requests with a review requested of the owner or assigned to the owner (one row each), and open issues assigned to the owner. */
  waitingForMe: IGithubSection<{ prs: IGithubList; issues: IGithubList }>;
  noActivity: IGithubSection<IGithubList>;
  daily: IGithubSection<IGithubDailyPoint[]>;
  /** The last read that failed after `readAt`: the board shows the last answer and this. */
  lastError: { code: string; message: string; at: number; retryAt: number | null } | null;
  /** When the server will read GitHub next, epoch ms. */
  nextReadAt: number | null;
  /** The server clock when this answer was made, so the face reads ages against it. */
  servedAt: number;
}

export interface IGithubBoardResponse {
  board: IGithubBoard;
  /** The fleet-config version of the watched list, for an `expectedVersion` on the next change. */
  watchVersion: number;
}
