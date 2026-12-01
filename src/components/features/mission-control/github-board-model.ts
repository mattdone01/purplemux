import { aedtTime, ageText } from '@/components/features/mission-control/board-model';
import { ratioText } from '@/lib/github-board/metrics';
import type { IGithubBoard, IGithubDurationStat, IGithubRepoBoard, IGithubWindowMetrics, TGithubWindow } from '@/types/github-board';

// The GitHub board's words (MC-1), pure. Every served token reaches the face through a label map with a neutral
// fallback; every absent figure says "not available" with its reason, never 0.

const own = <T,>(map: Readonly<Record<string, T>>, key: string): T | null => (Object.hasOwn(map, key) ? map[key] : null);

const WINDOW_LABELS: Readonly<Record<TGithubWindow, string>> = { '24h': 'Last 24 h', '7d': 'Last 7 days', '30d': 'Last 30 days' };
export const windowLabel = (window: string): string => own(WINDOW_LABELS, window) ?? 'Window not in the label map';

const REPO_STATE_LABELS: Readonly<Record<IGithubRepoBoard['state'], string>> = {
  data: 'Read', refused: 'Not readable', failed: 'Read failed', 'not-read': 'Not read yet',
};
export const repoStateLabel = (state: string): string => own(REPO_STATE_LABELS, state) ?? 'State not in the label map';

const WAIT_REASON_LABELS: Readonly<Record<string, string>> = { 'review-requested': 'review requested', assigned: 'assigned' };
export const waitReasonLabel = (reason: string): string => own(WAIT_REASON_LABELS, reason) ?? 'other reason';

const ERROR_LABELS: Readonly<Record<string, string>> = {
  'rate-limited': 'GitHub rate limit', timeout: 'GitHub did not answer in time', 'gh-missing': 'gh is not installed',
  auth: 'gh is not signed in', 'http-403': 'GitHub refused the read', 'http-404': 'GitHub could not find a repository',
  'invalid-answer': 'GitHub sent an answer the board cannot read', 'config-unreadable': 'the fleet config is unreadable', other: 'the read failed',
};
export const readErrorLabel = (code: string): string => own(ERROR_LABELS, code) ?? 'the read failed';

/** `3h 05m`; a duration under a minute is `<1m`. */
export const durationText = (ms: number): string => (ms < 60_000 ? '<1m' : ageText(ms));

/** `median 3h 05m · p90 9h 10m (sample 42 of 169)`, or why there is no figure. */
export const durationStatText = (stat: IGithubDurationStat): string => {
  if (stat.medianMs === null || stat.p90Ms === null) {
    return stat.ofTotal === 0 ? 'none in the window' : `not available: no sampled item in the window (${stat.ofTotal} counted)`;
  }
  return `median ${durationText(stat.medianMs)} · p90 ${durationText(stat.p90Ms)} (sample ${stat.sampleSize} of ${stat.ofTotal})`;
};

export const ISSUES_OFF_TEXT = 'not available: no repository read has issues turned on';

/** The opened-vs-closed line; null counts (issues turned off everywhere read) are not available, never 0. */
export const flowText = (m: IGithubWindowMetrics): string =>
  (m.issuesOpened === null || m.issuesClosed === null ? ISSUES_OFF_TEXT : ratioText(m));

export const netText = (net: number | null): string => {
  if (net === null) return '—';
  return net > 0 ? `+${net}` : String(net);
};

/** The time-to-close line; null when the issue counts are absent (issues turned off). */
export const closeTimeText = (stat: IGithubDurationStat | null): string => (stat === null ? ISSUES_OFF_TEXT : durationStatText(stat));

/** `Tue 2 Dec`: a milestone's due day in AEDT. */
export const aedtDay = (ms: number): string => aedtTime(ms).split(' ').slice(0, 3).join(' ');

export interface IReadAge {
  text: string;
  stale: boolean;
}

/** "read <time> (<age> ago)"; a failed later read makes it stale with the reason. */
export const readAgeText = (board: Pick<IGithubBoard, 'readAt' | 'lastError' | 'servedAt'>): IReadAge => {
  if (board.readAt === null) {
    return board.lastError
      ? { text: `not read: ${readErrorLabel(board.lastError.code)} (${board.lastError.message})`, stale: true }
      : { text: 'first read of GitHub in progress', stale: false };
  }
  const base = `read ${aedtTime(board.readAt)} (${ageText(board.servedAt - board.readAt)} ago)`;
  if (!board.lastError) return { text: base, stale: false };
  return { text: `${base}; the read at ${aedtTime(board.lastError.at)} failed: ${readErrorLabel(board.lastError.code)} (${board.lastError.message})`, stale: true };
};

export const windowOf = (windows: IGithubWindowMetrics[] | null, window: TGithubWindow): IGithubWindowMetrics | null =>
  windows?.find((w) => w.window === window) ?? null;

/**
 * The readable repositories' in-progress counts summed, as text: `≥ N` when one repository's count is a lower bound;
 * null when no repository with issues turned on was read.
 */
export const inProgressTotal = (repos: readonly IGithubRepoBoard[]): string | null => {
  const read = repos.filter((r) => r.state === 'data' && r.issuesInProgress !== null);
  if (!read.length) return null;
  const sum = read.reduce((total, r) => total + (r.issuesInProgress ?? 0), 0);
  return read.some((r) => r.issuesInProgressAtLeast) ? `≥ ${sum}` : String(sum);
};

/** One repository's in-progress cell: the count, `≥ N` for a lower bound, or a dash when there is none. */
export const inProgressText = (repo: IGithubRepoBoard): string => {
  if (repo.issuesInProgress === null) return '—';
  return repo.issuesInProgressAtLeast ? `≥ ${repo.issuesInProgress}` : String(repo.issuesInProgress);
};
