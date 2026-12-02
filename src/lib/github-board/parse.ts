import { GithubReadError } from '@/lib/github-board/errors';
import { windowMetrics } from '@/lib/github-board/metrics';
import type { IEnded, ISpan, IWindowCounts } from '@/lib/github-board/metrics';
import { COUNT_METRICS, IN_PROGRESS_LABELS } from '@/lib/github-board/query';
import type { IBoardPlan, TCountMetric } from '@/lib/github-board/query';
import { GITHUB_WINDOWS } from '@/types/github-board';
import type {
  IGithubBoard, IGithubDailyPoint, IGithubItemRow, IGithubList, IGithubMilestone, IGithubRepoBoard, IGithubSection, IGithubWindowMetrics,
  TGithubWaitReason,
} from '@/types/github-board';

// The GraphQL answers → the board's figures (MC-1), pure. GitHub answers a partial read with data and an error per
// failed alias: a NOT_FOUND or FORBIDDEN probe is that repository's refusal row; an error on one search fails the
// repository or the section it belongs to, with GitHub's words; an error that names no alias fails the whole read.

export interface IGraphqlError {
  type?: string;
  path?: (string | number)[];
  message: string;
}

export interface IGraphqlAnswer {
  data: Record<string, unknown> | null;
  errors?: IGraphqlError[];
}

export { GithubReadError };

export type TParsedBoard = Pick<IGithubBoard, 'readAs' | 'repos' | 'totals' | 'totalsExclude' | 'waitingForMe' | 'noActivity' | 'daily'>;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A value GitHub did not send, or sent in a shape the board cannot read. */
class Missing extends Error {}

const at = (data: Record<string, unknown>, alias: string): Record<string, unknown> => {
  const value = Object.hasOwn(data, alias) ? data[alias] : undefined;
  if (!isRecord(value)) throw new Missing(`GitHub sent no answer for ${alias}`);
  return value;
};

const num = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Missing(`GitHub sent no count for ${what}`);
  return value;
};

const issueCount = (data: Record<string, unknown>, alias: string): number => num(at(data, alias).issueCount, alias);

const total = (parent: Record<string, unknown>, field: string, what: string): number => {
  const value = parent[field];
  return num(isRecord(value) ? value.totalCount : undefined, what);
};

const time = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const nodesOf = (data: Record<string, unknown>, alias: string): Record<string, unknown>[] => {
  const nodes = at(data, alias).nodes;
  if (!Array.isArray(nodes)) throw new Missing(`GitHub sent no rows for ${alias}`);
  return nodes.filter(isRecord);
};

/**
 * Open issues in progress: the ones labelled in progress (counted by GitHub), plus the linked ones with an open pull
 * request and no such label. Past LINKED_SIZE linked issues the rest are not checked: the count is a lower bound.
 */
const inProgressOf = (data: Record<string, unknown>, alias: string): { count: number; atLeast: boolean } => {
  const labelled = issueCount(data, `${alias}_ipb`);
  const linked = nodesOf(data, alias + '_ipl');
  const labels = new Set(IN_PROGRESS_LABELS);
  const extra = linked.filter((node) => {
    const names = isRecord(node.labels) && Array.isArray(node.labels.nodes) ? node.labels.nodes.filter(isRecord).map((l) => String(l.name ?? '').toLowerCase()) : [];
    const refs = isRecord(node.closedByPullRequestsReferences) && Array.isArray(node.closedByPullRequestsReferences.nodes)
      ? node.closedByPullRequestsReferences.nodes.filter(isRecord) : [];
    return !names.some((name) => labels.has(name)) && refs.some((ref) => ref.state === 'OPEN');
  }).length;
  return { count: labelled + extra, atLeast: issueCount(data, `${alias}_ipl`) > linked.length };
};

const milestoneOf = (node: Record<string, unknown>, now: number, what: string): IGithubMilestone => {
  const open = total(node, 'openIssues', what) + total(node, 'openPrs', what);
  const closed = total(node, 'closedIssues', what) + total(node, 'closedPrs', what);
  const dueOn = time(node.dueOn);
  return {
    title: String(node.title ?? ''), url: String(node.url ?? ''), dueOn, open, closed,
    percentDone: open + closed > 0 ? Math.round((closed / (open + closed)) * 100) : null,
    overdue: dueOn !== null && dueOn < now && open > 0,
  };
};

interface IRepoRead {
  board: IGithubRepoBoard;
  counts: Record<string, IWindowCounts> | null;
  merged: ISpan[];
  closed: ISpan[] | null;
}

const emptyRepo = (repo: string, state: IGithubRepoBoard['state'], reason: string): IGithubRepoBoard => ({
  repo, state, reason, readAt: null, issuesEnabled: null, openIssues: null, openPrs: null, issuesInProgress: null, issuesInProgressAtLeast: false,
  windows: null, milestones: null, milestonesMore: 0,
});

const countsOf = (data: Record<string, unknown>, alias: string): Record<string, IWindowCounts> => {
  const field: Record<TCountMetric, keyof IWindowCounts> = { io: 'issuesOpened', po: 'prsOpened', pu: 'prsClosedUnmerged' };
  return Object.fromEntries(GITHUB_WINDOWS.map((w) => [w, Object.fromEntries(COUNT_METRICS.map((m) => [field[m], issueCount(data, `${alias}_${m}_${w}`)])) as unknown as IWindowCounts]));
};

const readRepo = (
  data: Record<string, unknown>, errors: IGraphqlError[], alias: string, repo: string, plan: IBoardPlan, readAs: string, ended: IEnded | null,
  listFailure: string | null,
): IRepoRead => {
  const failed = (board: IGithubRepoBoard): IRepoRead => ({ board, counts: null, merged: [], closed: null });
  const probeError = errors.find((e) => e.path?.[0] === alias);
  if (probeError) {
    if (probeError.type === 'FORBIDDEN') return failed(emptyRepo(repo, 'refused', `GitHub refused ${readAs} a read of ${repo}: ${probeError.message}`));
    if (probeError.type === 'NOT_FOUND') {
      return failed(emptyRepo(repo, 'refused', `${readAs} cannot read ${repo}: GitHub answered ${JSON.stringify(probeError.message)} (missing, private, or no access)`));
    }
    return failed(emptyRepo(repo, 'failed', `GitHub could not answer the read of ${repo}: ${probeError.message}`));
  }
  const searchError = errors.find((e) => typeof e.path?.[0] === 'string' && (e.path[0] as string).startsWith(`${alias}_`));
  if (searchError) return failed(emptyRepo(repo, 'failed', `GitHub could not answer one of its searches (${searchError.path![0]}): ${searchError.message}`));
  // One of its exact lists failed: this repository's row says why; the others are served (review r4).
  if (listFailure !== null) return failed(emptyRepo(repo, 'failed', listFailure));
  try {
    const probe = at(data, alias);
    const issuesEnabled = probe.hasIssuesEnabled !== false;
    const read = countsOf(data, alias);
    // A repository with issues turned off answers 0 to every issue search: absent, not zero (MC-1b).
    const counts = issuesEnabled ? read : Object.fromEntries(Object.entries(read).map(([w, c]) => [w, { ...c, issuesOpened: null }]));
    if (!ended) throw new Missing(`the exact read of what ${repo} merged and closed did not run`);
    const merged = [...ended.merged];
    const closed = issuesEnabled && ended.closed ? [...ended.closed] : null;
    if (issuesEnabled && !closed) throw new Missing(`the exact read of the issues ${repo} closed did not run`);
    const inProgress = issuesEnabled ? inProgressOf(data, alias) : null;
    const milestones = probe.milestones;
    const milestoneNodes = isRecord(milestones) && Array.isArray(milestones.nodes) ? milestones.nodes.filter(isRecord) : null;
    if (!milestoneNodes || !isRecord(milestones)) throw new Missing(`GitHub sent no milestones for ${repo}`);
    const board: IGithubRepoBoard = {
      repo, state: 'data', reason: null, readAt: plan.now, issuesEnabled,
      openIssues: issuesEnabled ? total(probe, 'issues', `${repo} open issues`) : null,
      openPrs: total(probe, 'pullRequests', `${repo} open pull requests`),
      issuesInProgress: inProgress?.count ?? null,
      issuesInProgressAtLeast: inProgress?.atLeast ?? false,
      windows: GITHUB_WINDOWS.map((w) => windowMetrics(w, plan.now, counts[w], { merged, closed })),
      milestones: milestoneNodes.map((node) => milestoneOf(node, plan.now, `${repo} milestone`)),
      milestonesMore: Math.max(0, num(milestones.totalCount, `${repo} milestones`) - milestoneNodes.length),
    };
    return { board, counts, merged, closed };
  } catch (err) {
    if (err instanceof Missing) return failed(emptyRepo(repo, 'failed', err.message));
    throw err;
  }
};

/** The repositories summed; the issue counts of those with issues on only, null when none has them on. */
const sumCounts = (reads: IRepoRead[], window: string): IWindowCounts => {
  const sum: IWindowCounts = { issuesOpened: null, prsOpened: 0, prsClosedUnmerged: 0 };
  for (const read of reads) {
    const c = read.counts![window];
    if (c.issuesOpened !== null) sum.issuesOpened = (sum.issuesOpened ?? 0) + c.issuesOpened;
    sum.prsOpened += c.prsOpened;
    sum.prsClosedUnmerged += c.prsClosedUnmerged;
  }
  return sum;
};

/** The ended items of every repository summed; closed only from those with issues on, null when none has them on. */
const sumEnded = (reads: IRepoRead[]): IEnded => {
  const withIssues = reads.filter((read) => read.closed !== null);
  return { merged: reads.flatMap((read) => read.merged), closed: withIssues.length ? withIssues.flatMap((read) => read.closed!) : null };
};

const rowOf = (node: Record<string, unknown>, reasons: TGithubWaitReason[]): IGithubItemRow | null => {
  const repository = node.repository;
  const createdAt = time(node.createdAt);
  const updatedAt = time(node.updatedAt);
  if (!isRecord(repository) || typeof repository.nameWithOwner !== 'string' || typeof node.number !== 'number' || createdAt === null || updatedAt === null) return null;
  return {
    repo: repository.nameWithOwner, number: node.number, title: String(node.title ?? ''), url: String(node.url ?? ''),
    kind: node.__typename === 'Issue' ? 'issue' : 'pr', createdAt, updatedAt, reasons,
  };
};

const listOf = (data: Record<string, unknown>, alias: string, reasons: TGithubWaitReason[]): IGithubList => {
  const rows = nodesOf(data, alias).map((node) => rowOf(node, reasons)).filter((r): r is IGithubItemRow => r !== null);
  const count = issueCount(data, alias);
  return { rows, total: count, truncated: count > rows.length };
};

/** One row per pull request, its reasons in the order the lists are given; oldest first. */
const mergeLists = (lists: IGithubList[]): IGithubList => {
  const byUrl = new Map<string, IGithubItemRow>();
  for (const list of lists) {
    for (const row of list.rows) {
      const seen = byUrl.get(row.url);
      byUrl.set(row.url, seen ? { ...seen, reasons: [...seen.reasons, ...row.reasons.filter((r) => !seen.reasons.includes(r))] } : row);
    }
  }
  const rows = [...byUrl.values()].sort((a, b) => a.createdAt - b.createdAt);
  const truncated = lists.some((list) => list.truncated);
  return { rows, total: truncated ? null : rows.length, truncated };
};

const section = <T,>(errors: IGraphqlError[], match: (alias: string) => boolean, what: string, read: () => T, named = false): IGithubSection<T> => {
  const error = errors.find((e) => typeof e.path?.[0] === 'string' && match(e.path[0] as string));
  if (error) return { data: null, reason: `GitHub could not answer ${what}${named ? ` (${error.path![0]})` : ''}: ${error.message}` };
  try {
    return { data: read(), reason: null };
  } catch (err) {
    if (err instanceof Missing) return { data: null, reason: err.message };
    throw err;
  }
};


/** The answers of every request as one: an error that names no alias, or an answer with no data, fails the read. */
const joinAnswers = (answers: readonly IGraphqlAnswer[]): { data: Record<string, unknown>; errors: IGraphqlError[] } => {
  const data: Record<string, unknown> = {};
  const errors: IGraphqlError[] = [];
  for (const answer of answers) {
    const unplaced = (answer.errors ?? []).find((e) => !Array.isArray(e.path) || typeof e.path[0] !== 'string');
    if (unplaced) throw new GithubReadError(unplaced.message);
    if (!isRecord(answer.data)) throw new GithubReadError('GitHub sent no data');
    Object.assign(data, answer.data);
    errors.push(...(answer.errors ?? []));
  }
  return { data, errors };
};

/**
 * The repositories the exact read should page: each one whose probe and searches GitHub answered, with whether its
 * issues are on. A refused or failed repository is not paged; its row says why.
 */
export const readableRepos = (answers: readonly IGraphqlAnswer[], plan: IBoardPlan): { repo: string; issuesEnabled: boolean }[] => {
  const { data, errors } = joinAnswers(answers);
  return plan.repos.flatMap(({ alias, repo }) => {
    const errored = errors.some((e) => e.path?.[0] === alias || (typeof e.path?.[0] === 'string' && (e.path[0] as string).startsWith(`${alias}_`)));
    const probe = Object.hasOwn(data, alias) ? data[alias] : null;
    return errored || !isRecord(probe) ? [] : [{ repo, issuesEnabled: probe.hasIssuesEnabled !== false }];
  });
};

export const parseBoardAnswers = (
  answers: readonly IGraphqlAnswer[], plan: IBoardPlan, endedOf: (repo: string) => IEnded | null, listFailure: (repo: string) => string | null = () => null,
): TParsedBoard => {
  const { data, errors } = joinAnswers(answers);
  const viewer = data.viewer;
  const readAs = isRecord(viewer) && typeof viewer.login === 'string' ? viewer.login : 'the agent account';

  const reads = plan.repos.map(({ alias, repo }) => readRepo(data, errors, alias, repo, plan, readAs, endedOf(repo), listFailure(repo)));
  const readable = reads.filter((read) => read.board.state === 'data');
  const ended = sumEnded(readable);
  const totals: IGithubWindowMetrics[] | null = readable.length
    ? GITHUB_WINDOWS.map((w) => windowMetrics(w, plan.now, sumCounts(readable, w), ended))
    : null;

  return {
    readAs: isRecord(viewer) && typeof viewer.login === 'string' ? viewer.login : null,
    repos: reads.map((read) => read.board),
    totals,
    totalsExclude: reads.filter((read) => read.board.state !== 'data').map((read) => read.board.repo),
    waitingForMe: section(errors, (a) => a === 'w_rr' || a === 'w_pa' || a === 'w_ia', 'the waiting-for-you searches', () => ({
      prs: mergeLists([listOf(data, 'w_rr', ['review-requested']), listOf(data, 'w_pa', ['assigned'])]),
      issues: listOf(data, 'w_ia', ['assigned']),
    })),
    noActivity: section(errors, (a) => a === 'w_idle', 'the idle pull request search', () => listOf(data, 'w_idle', [])),
    daily: section(errors, (a) => /^d\d+_[oc]$/.test(a), 'the daily series', (): IGithubDailyPoint[] => plan.days.map((dayStart, i) => ({
      dayStart, opened: issueCount(data, `d${i}_o`), closed: issueCount(data, `d${i}_c`),
    })), true),
  };
};
