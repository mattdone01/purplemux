import { GITHUB_LOGIN, isRepoName } from '@/lib/github-board/config';
import { aedtDayStarts, windowSince } from '@/lib/github-board/metrics';
import { GITHUB_WINDOWS } from '@/types/github-board';
import type { TGithubWindow } from '@/types/github-board';

const DAY_MS = 86_400_000;

// The board's GraphQL read (MC-1). Every count is a `search(type: ISSUE){ issueCount }` alias with first: 0, so all
// repositories and all windows cost a few requests against the GraphQL budget (1 point each, measured), not one each
// against the REST search budget (30 a minute). One request with every alias (146 for four repositories) took GitHub
// past its 10 s limit (HTTP 502 at 10.8 s, measured 1 Dec 2026); 68 searches took 5.4 s. So the aliases go out in
// batches of at most SEARCHES_PER_REQUEST searches, one after the other, paced by the service. A `repository()` probe
// per repository tells a refusal apart: GitHub answers a search of a repository the account cannot read with 0, not an
// error. What merged and closed, and how long it took, is not searched: exact.ts pages it whole.

/** Open issues with a linked pull request read per repository to see whether one of the pull requests is open. */
export const LINKED_SIZE = 50;
/** Rows read for each owner list and the idle list. */
export const LIST_SIZE = 50;
/** Open milestones read per repository. */
export const MILESTONE_SIZE = 20;
/**
 * Searches in one request. Measured batches of 36 took up to 7.0 s (1 Dec 2026), so this is the ceiling under GitHub's
 * 10 s limit, not a comfortable margin: do not raise it without a new measurement.
 */
export const SEARCHES_PER_REQUEST = 36;
/** Days in the daily series. */
export const DAILY_DAYS = 30;

/** GitHub search reads a comma-separated label list as any of them (measured 1 Dec 2026). */
const IN_PROGRESS_LABEL_QUALIFIER = 'label:"in-progress","in progress",wip';
export const IN_PROGRESS_LABELS: readonly string[] = ['in-progress', 'in progress', 'wip'];
export const IN_PROGRESS_RULE = 'open issues labelled in-progress, in progress or wip, or with an open linked pull request';

/** `2026-12-01T22:45:17Z`: search qualifiers take whole seconds. */
export const searchStamp = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

/**
 * The counts read by search: issues opened, pull requests opened, pull requests closed unmerged. Merged pull requests
 * and closed issues are counted from the exact read (exact.ts), so a count and its durations agree (MC-1b review r3).
 */
export type TCountMetric = 'io' | 'po' | 'pu';
export const COUNT_METRICS: readonly TCountMetric[] = ['io', 'po', 'pu'];

export interface IBoardPlan {
  repos: { alias: string; repo: string }[];
  windows: Record<TGithubWindow, number>;
  days: number[];
  ownerLogin: string;
  now: number;
}

const count = (alias: string, text: string): string => `${alias}: search(type: ISSUE, query: ${JSON.stringify(text)}, first: 0) { issueCount }`;

// `closedByPullRequestsReferences` leaves out closed pull requests and keeps merged ones (measured 2 Dec 2026): the
// parser keeps state OPEN.
const LINKED_ISSUE = '... on Issue { labels(first: 10) { nodes { name } } closedByPullRequestsReferences(first: 5) { nodes { state } } }';
const ROW = 'number title url createdAt updatedAt repository { nameWithOwner }';
const LIST_NODES = `__typename ... on PullRequest { ${ROW} } ... on Issue { ${ROW} }`;

const nodes = (alias: string, text: string, size: number, fields: string): string =>
  `${alias}: search(type: ISSUE, query: ${JSON.stringify(text)}, first: ${size}) { issueCount nodes { ${fields} } }`;

const probe = (alias: string, repo: string): string => {
  const [owner, name] = repo.split('/');
  return `${alias}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { nameWithOwner hasIssuesEnabled `
    + 'issues(states: OPEN) { totalCount } pullRequests(states: OPEN) { totalCount } '
    + `milestones(states: OPEN, first: ${MILESTONE_SIZE}, orderBy: {field: DUE_DATE, direction: ASC}) { totalCount nodes { title url dueOn `
    + 'openIssues: issues(states: OPEN) { totalCount } closedIssues: issues(states: CLOSED) { totalCount } '
    + 'openPrs: pullRequests(states: OPEN) { totalCount } closedPrs: pullRequests(states: [CLOSED, MERGED]) { totalCount } } } }';
};

const countText = (scope: string, metric: TCountMetric, since: string): string => {
  switch (metric) {
    case 'io': return `${scope} is:issue created:>=${since}`;
    case 'po': return `${scope} is:pr created:>=${since}`;
    case 'pu': return `${scope} is:pr is:closed is:unmerged closed:>=${since}`;
  }
};

/** Pack the aliases into requests: the first carries the viewer and the probes; each holds at most SEARCHES_PER_REQUEST searches. */
const batch = (head: string[], searches: string[]): string[] => {
  const requests: string[][] = [[...head]];
  let used = 0;
  for (const search of searches) {
    if (used === SEARCHES_PER_REQUEST) {
      requests.push([]);
      used = 0;
    }
    requests[requests.length - 1].push(search);
    used += 1;
  }
  return requests.map((parts) => `query { ${parts.join(' ')} }`);
};

export const buildBoardQueries = (input: { repos: readonly string[]; ownerLogin: string; now: number }): { queries: string[]; plan: IBoardPlan } => {
  const { repos, ownerLogin, now } = input;
  if (!repos.length) throw new Error('the board watches no repository');
  const bad = repos.find((repo) => !isRepoName(repo));
  if (bad !== undefined) throw new Error(`${JSON.stringify(bad)} is not owner/name`);
  if (!GITHUB_LOGIN.test(ownerLogin)) throw new Error(`${JSON.stringify(ownerLogin)} is not a GitHub login`);

  const windows = Object.fromEntries(GITHUB_WINDOWS.map((w) => [w, windowSince(w, now)])) as Record<TGithubWindow, number>;
  const days = aedtDayStarts(now, DAILY_DAYS);
  const plan: IBoardPlan = { repos: repos.map((repo, i) => ({ alias: `r${i}`, repo })), windows, days, ownerLogin, now };
  const head: string[] = ['viewer { login }'];
  const parts: string[] = [];

  for (const { alias, repo } of plan.repos) {
    const scope = `repo:${repo}`;
    head.push(probe(alias, repo));
    for (const w of GITHUB_WINDOWS) for (const metric of COUNT_METRICS) parts.push(count(`${alias}_${metric}_${w}`, countText(scope, metric, searchStamp(windows[w]))));
    parts.push(count(`${alias}_ipb`, `${scope} is:issue is:open ${IN_PROGRESS_LABEL_QUALIFIER}`));
    parts.push(nodes(`${alias}_ipl`, `${scope} is:issue is:open linked:pr`, LINKED_SIZE, LINKED_ISSUE));
  }

  const all = repos.map((repo) => `repo:${repo}`).join(' ');
  parts.push(nodes('w_rr', `${all} is:open is:pr review-requested:${ownerLogin} sort:created-asc`, LIST_SIZE, LIST_NODES));
  parts.push(nodes('w_pa', `${all} is:open is:pr assignee:${ownerLogin} sort:created-asc`, LIST_SIZE, LIST_NODES));
  parts.push(nodes('w_ia', `${all} is:open is:issue assignee:${ownerLogin} sort:created-asc`, LIST_SIZE, LIST_NODES));
  parts.push(nodes('w_idle', `${all} is:open is:pr updated:<${searchStamp(now - DAY_MS)} sort:updated-asc`, LIST_SIZE, LIST_NODES));

  days.forEach((start, i) => {
    const end = searchStamp(i + 1 < days.length ? days[i + 1] - 1000 : now);
    parts.push(count(`d${i}_o`, `${all} is:issue created:${searchStamp(start)}..${end}`));
    parts.push(count(`d${i}_c`, `${all} is:issue is:closed closed:${searchStamp(start)}..${end}`));
  });

  return { queries: batch(head, parts), plan };
};
