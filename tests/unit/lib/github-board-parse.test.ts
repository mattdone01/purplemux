import { describe, expect, it } from 'vitest';
import { GithubReadError, parseBoardAnswers, readableRepos } from '@/lib/github-board/parse';
import type { IGraphqlAnswer } from '@/lib/github-board/parse';
import type { IEnded, ISpan } from '@/lib/github-board/metrics';
import { COUNT_METRICS, buildBoardQueries } from '@/lib/github-board/query';
import { GITHUB_WINDOWS } from '@/types/github-board';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 22, 45);
const iso = (ms: number) => new Date(ms).toISOString();
const REPOS = ['NomuPay/treasury-management', 'mattdone01/purplemux-mobile', 'mattdone01/purplemux'];
const { plan } = buildBoardQueries({ repos: REPOS, ownerLogin: 'mattdone01', now: NOW });

const COUNTS: Record<string, number> = { io: 0, po: 0, pu: 0 };
const counts = (alias: string, byWindow: Record<string, Partial<typeof COUNTS>>) => Object.fromEntries(GITHUB_WINDOWS.flatMap((w) =>
  COUNT_METRICS.map((m) => [`${alias}_${m}_${w}`, { issueCount: { ...COUNTS, ...byWindow[w] }[m] }])));

const row = (repo: string, number: number, kind: 'PullRequest' | 'Issue', createdAt: number, updatedAt: number) => ({
  __typename: kind, number, title: `Item ${number}`, url: `https://github.com/${repo}/${kind === 'Issue' ? 'issues' : 'pull'}/${number}`,
  createdAt: iso(createdAt), updatedAt: iso(updatedAt), repository: { nameWithOwner: repo },
});

const repoProbe = (repo: string, milestones: unknown[] = [], totalCount = milestones.length, hasIssuesEnabled = true) => ({
  nameWithOwner: repo, hasIssuesEnabled, issues: { totalCount: 166 }, pullRequests: { totalCount: 42 }, milestones: { totalCount, nodes: milestones },
});

/** Items that ended `endedAgo` before now, one per duration. */
const spans = (endedAgo: number, durations: number[]): ISpan[] => durations.map((d, k) => ({ start: NOW - endedAgo - k - d, end: NOW - endedAgo - k }));

/**
 * The exact read, by repository. treasury-management merged 3 in the last day (2 h, 4 h, 3 h), 4 two days ago (1 h each)
 * and 1 thirty-one days ago; it closed 2 issues in the last day (10 d - 2 h each) and 1 three days ago (1 h).
 * purplemux merged 1 in the last day (4 h); its closed list is ignored, because its issues are off.
 */
const ENDED: Record<string, IEnded> = {
  'NomuPay/treasury-management': {
    merged: [...spans(HOUR, [2 * HOUR, 4 * HOUR, 3 * HOUR]), ...spans(2 * DAY, [HOUR, HOUR, HOUR, HOUR]), ...spans(31 * DAY, [HOUR])],
    closed: [...spans(HOUR, [10 * DAY - 2 * HOUR, 10 * DAY - 2 * HOUR]), ...spans(3 * DAY, [HOUR])],
  },
  'mattdone01/purplemux': { merged: spans(HOUR, [4 * HOUR]), closed: spans(HOUR, [HOUR, HOUR, HOUR]) },
};
const endedOf = (over: Record<string, IEnded | null> = {}) => (repo: string): IEnded | null =>
  (Object.hasOwn(over, repo) ? over[repo] : Object.hasOwn(ENDED, repo) ? ENDED[repo] : null);

const linked = (labels: string[], states: string[]) => ({ labels: { nodes: labels.map((name) => ({ name })) }, closedByPullRequestsReferences: { nodes: states.map((state) => ({ state })) } });

const answers = (over: Record<string, unknown> = {}, errors: IGraphqlAnswer['errors'] = []): IGraphqlAnswer[] => {
  const data: Record<string, unknown> = {
    viewer: { login: 'mattdone-ai' },
    r0: repoProbe('NomuPay/treasury-management', [
      { title: 'QA validation', url: 'https://github.com/NomuPay/treasury-management/milestone/5', dueOn: iso(NOW - DAY),
        openIssues: { totalCount: 16 }, closedIssues: { totalCount: 27 }, openPrs: { totalCount: 2 }, closedPrs: { totalCount: 15 } },
      { title: 'Later', url: 'https://github.com/NomuPay/treasury-management/milestone/6', dueOn: null,
        openIssues: { totalCount: 0 }, closedIssues: { totalCount: 0 }, openPrs: { totalCount: 0 }, closedPrs: { totalCount: 0 } },
    ], 7),
    r1: null,
    r2: repoProbe('mattdone01/purplemux', [], 0, false),
    ...counts('r0', { '24h': { io: 1, po: 176, pu: 10 }, '7d': { io: 2 }, '30d': { io: 9 } }),
    ...counts('r1', { '24h': {}, '7d': {}, '30d': {} }),
    ...counts('r2', { '24h': { io: 2 }, '7d': { io: 5 }, '30d': { io: 9 } }),
    r0_ipb: { issueCount: 102 },
    r0_ipl: { issueCount: 3, nodes: [linked(['team:delta', 'In Progress'], ['OPEN']), linked([], ['MERGED']), linked(['team:alpha'], ['MERGED', 'OPEN'])] },
    r1_ipb: { issueCount: 0 }, r1_ipl: { issueCount: 0, nodes: [] },
    r2_ipb: { issueCount: 0 }, r2_ipl: { issueCount: 0, nodes: [] },
    w_rr: { issueCount: 1, nodes: [row('mattdone01/purplemux', 98, 'PullRequest', NOW - 2 * DAY, NOW - HOUR)] },
    w_pa: { issueCount: 2, nodes: [
      row('mattdone01/purplemux', 98, 'PullRequest', NOW - 2 * DAY, NOW - HOUR),
      row('NomuPay/treasury-management', 3001, 'PullRequest', NOW - 5 * DAY, NOW - 4 * DAY),
    ] },
    w_ia: { issueCount: 60, nodes: [row('NomuPay/treasury-management', 12, 'Issue', NOW - 9 * DAY, NOW - DAY)] },
    w_idle: { issueCount: 15, nodes: [
      row('mattdone01/purplemux', 55, 'PullRequest', NOW - 22 * DAY, NOW - 20 * DAY),
      row('NomuPay/treasury-management', 3001, 'PullRequest', NOW - 5 * DAY, NOW - 30 * HOUR),
    ] },
    ...Object.fromEntries(plan.days.flatMap((_, i) => [[`d${i}_o`, { issueCount: i }], [`d${i}_c`, { issueCount: 2 * i }]])),
    ...over,
  };
  return [{ data, errors: [{ type: 'NOT_FOUND', path: ['r1'], message: "Could not resolve to a Repository with the name 'mattdone01/purplemux-mobile'." }, ...(errors ?? [])] }];
};

describe('parseBoardAnswers', () => {
  const board = parseBoardAnswers(answers(), plan, endedOf());

  it('names the account it read as', () => {
    expect(board.readAs).toBe('mattdone-ai');
  });

  it('a repository the account cannot read is a refusal row with the reason, never zeros', () => {
    const refused = board.repos[1];
    expect(refused).toMatchObject({ repo: 'mattdone01/purplemux-mobile', state: 'refused', openIssues: null, openPrs: null, issuesInProgress: null, windows: null, milestones: null });
    expect(refused.reason).toBe("mattdone-ai cannot read mattdone01/purplemux-mobile: GitHub answered \"Could not resolve to a Repository with the name 'mattdone01/purplemux-mobile'.\" (missing, private, or no access)");
    expect(board.totalsExclude).toEqual(['mattdone01/purplemux-mobile']);
  });

  it('a readable repository carries its counts per window, the red flag and the exact durations (hand-computed)', () => {
    const tm = board.repos[0];
    expect(tm).toMatchObject({ state: 'data', reason: null, issuesEnabled: true, openIssues: 166, openPrs: 42, issuesInProgress: 103, issuesInProgressAtLeast: false, readAt: NOW });
    const day = tm.windows!.find((w) => w.window === '24h')!;
    // Merged and closed are counted from the exact read, so each count equals its durations' count.
    expect(day).toMatchObject({ prsOpened: 176, prsMerged: 3, prsClosedUnmerged: 10, issuesOpened: 1, issuesClosed: 2, redFlag: false, netChange: -1 });
    // 2 h, 3 h, 4 h: the median is rank 2, the p90 rank 3.
    expect(day.timeToMerge).toEqual({ count: 3, medianMs: 3 * HOUR, p90Ms: 4 * HOUR });
    expect(day.timeToCloseIssue).toEqual({ count: 2, medianMs: 10 * DAY - 2 * HOUR, p90Ms: 10 * DAY - 2 * HOUR });
    // 1, 1, 1, 1, 2, 3, 4 h: rank 4 is 1 h, rank 7 is 4 h. The merge 31 days ago is in no window.
    const week = tm.windows!.find((w) => w.window === '7d')!;
    expect(week).toMatchObject({ prsMerged: 7, issuesOpened: 2, issuesClosed: 3, redFlag: false });
    expect(week.timeToMerge).toEqual({ count: 7, medianMs: HOUR, p90Ms: 4 * HOUR });
    expect(tm.windows!.find((w) => w.window === '30d')!).toMatchObject({ prsMerged: 7, issuesOpened: 9, issuesClosed: 3, redFlag: true, netChange: 6 });
  });

  it('a readable repository whose exact read did not run fails, with the reason; never a zero', () => {
    const b = parseBoardAnswers(answers(), plan, endedOf({ 'NomuPay/treasury-management': null }));
    expect(b.repos[0]).toMatchObject({ state: 'failed', windows: null, reason: 'the exact read of what NomuPay/treasury-management merged and closed did not run' });
    const noClosed = parseBoardAnswers(answers(), plan, endedOf({ 'NomuPay/treasury-management': { merged: [], closed: null } }));
    expect(noClosed.repos[0]).toMatchObject({ state: 'failed', reason: 'the exact read of the issues NomuPay/treasury-management closed did not run' });
  });

  it('a list of the exact read that failed fails its repository with the reason; the others stay, and totals leave it out (review r4)', () => {
    const reason = 'GitHub could not answer the merged pull requests of NomuPay/treasury-management: Something went wrong';
    const b = parseBoardAnswers(answers(), plan, endedOf(), (repo) => (repo === 'NomuPay/treasury-management' ? reason : null));
    expect(b.repos[0]).toMatchObject({ state: 'failed', windows: null, reason });
    expect(b.repos[2]).toMatchObject({ repo: 'mattdone01/purplemux', state: 'data' });
    expect(b.totalsExclude).toEqual(['NomuPay/treasury-management', 'mattdone01/purplemux-mobile']);
    expect(b.totals).not.toBeNull();
  });

  it('the repositories to page: those GitHub answered, with whether their issues are on; not a refused or failed one', () => {
    expect(readableRepos(answers(), plan)).toEqual([
      { repo: 'NomuPay/treasury-management', issuesEnabled: true }, { repo: 'mattdone01/purplemux', issuesEnabled: false },
    ]);
    expect(readableRepos(answers({ r2_po_7d: null }, [{ type: 'TIMEOUT', path: ['r2_po_7d'], message: 'timed out' }]), plan))
      .toEqual([{ repo: 'NomuPay/treasury-management', issuesEnabled: true }]);
  });

  it('in progress: labelled issues, plus linked ones with an open pull request and no such label; past the read it is a lower bound', () => {
    const b = parseBoardAnswers(answers({ r0_ipl: { issueCount: 80, nodes: [linked([], ['OPEN'])] } }), plan, endedOf());
    expect(b.repos[0]).toMatchObject({ issuesInProgress: 103, issuesInProgressAtLeast: true });
  });

  it('a repository with issues turned off has no issue figures, never 0', () => {
    expect(board.repos[2]).toMatchObject({ repo: 'mattdone01/purplemux', state: 'data', issuesEnabled: false, openIssues: null, issuesInProgress: null, openPrs: 42 });
  });

  it('a repository with issues turned off serves null for every issue field of every window, in the JSON too (MC-1b)', () => {
    for (const w of board.repos[2].windows!) {
      expect(w).toMatchObject({ issuesOpened: null, issuesClosed: null, openCloseRatio: null, netChange: null, redFlag: null, timeToCloseIssue: null });
    }
    expect(board.repos[2].windows![0].timeToMerge).toEqual({ count: 1, medianMs: 4 * HOUR, p90Ms: 4 * HOUR });
    const json = JSON.parse(JSON.stringify(board.repos[2].windows![0]));
    expect(json).toMatchObject({ issuesOpened: null, issuesClosed: null, netChange: null, redFlag: null, timeToCloseIssue: null });
    // Its closed list (3 items in the fixture) does not reach the totals' time to close.
    expect(board.totals!.find((w) => w.window === '24h')!.timeToCloseIssue).toMatchObject({ count: 2 });
  });

  it('totals with no readable repository that has issues on serve null issue figures, not 0', () => {
    const b = parseBoardAnswers(answers({ r0: null }, [{ type: 'NOT_FOUND', path: ['r0'], message: 'Could not resolve' }]), plan, endedOf());
    expect(b.repos.map((r) => r.state)).toEqual(['refused', 'refused', 'data']);
    expect(b.totals!.find((w) => w.window === '7d')).toMatchObject({ issuesOpened: null, issuesClosed: null, redFlag: null, netChange: null, timeToCloseIssue: null, prsMerged: 1 });
  });

  it('milestones: open and closed count issues and pull requests, % done, overdue only when past due with work open', () => {
    const [qa, later] = board.repos[0].milestones!;
    expect(qa).toEqual({ title: 'QA validation', url: 'https://github.com/NomuPay/treasury-management/milestone/5', dueOn: NOW - DAY, open: 18, closed: 42, percentDone: 70, overdue: true });
    expect(later).toMatchObject({ dueOn: null, open: 0, closed: 0, percentDone: null, overdue: false });
    expect(board.repos[0].milestonesMore).toBe(5);
  });

  it('totals pool every item of the readable repositories, exact; issue figures only from those with issues on', () => {
    const day = board.totals!.find((w) => w.window === '24h')!;
    // purplemux has issues turned off: its issue searches (2 opened) are left out of the issue totals (MC-1b).
    expect(day).toMatchObject({ issuesOpened: 1, issuesClosed: 2, prsMerged: 4, redFlag: false });
    // 2, 3, 4 h and purplemux's 4 h: rank 2 is 3 h, rank ceil(3.6) = 4 is 4 h.
    expect(day.timeToMerge).toEqual({ count: 4, medianMs: 3 * HOUR, p90Ms: 4 * HOUR });
    expect(board.totals!.find((w) => w.window === '7d')!.timeToMerge).toEqual({ count: 8, medianMs: HOUR, p90Ms: 4 * HOUR });
    expect(board.totals!.find((w) => w.window === '30d')!).toMatchObject({ issuesOpened: 9, issuesClosed: 3, netChange: 6 });
  });

  it('waiting for me: one row per pull request with every reason; issues apart; a cut list says so', () => {
    const { prs, issues } = board.waitingForMe.data!;
    expect(prs.rows.map((r) => [r.repo, r.number, r.reasons])).toEqual([
      ['NomuPay/treasury-management', 3001, ['assigned']],
      ['mattdone01/purplemux', 98, ['review-requested', 'assigned']],
    ]);
    expect(prs).toMatchObject({ total: 2, truncated: false });
    expect(issues).toMatchObject({ total: 60, truncated: true });
    expect(issues.rows[0]).toMatchObject({ kind: 'issue', number: 12, createdAt: NOW - 9 * DAY });
  });

  it('no activity: the idle pull requests oldest first, with the count GitHub holds', () => {
    expect(board.noActivity.data!.rows.map((r) => r.number)).toEqual([55, 3001]);
    expect(board.noActivity.data).toMatchObject({ total: 15, truncated: true });
  });

  it('the daily series: one point per AEDT day, oldest first', () => {
    expect(board.daily.data).toHaveLength(30);
    expect(board.daily.data![29]).toEqual({ dayStart: plan.days[29], opened: 29, closed: 58 });
  });

  it('an error on one repository\'s search fails that repository only, with the reason', () => {
    const b = parseBoardAnswers(answers({ r2_po_7d: null }, [{ type: 'SERVICE_UNAVAILABLE', path: ['r2_po_7d'], message: 'Something went wrong' }]), plan, endedOf());
    expect(b.repos[2]).toMatchObject({ state: 'failed', windows: null, reason: 'GitHub could not answer one of its searches (r2_po_7d): Something went wrong' });
    expect(b.repos[0].state).toBe('data');
    expect(b.totalsExclude).toEqual(['mattdone01/purplemux-mobile', 'mattdone01/purplemux']);
  });

  it('an error on a list or a day empties that section with the reason, never an empty list', () => {
    const b = parseBoardAnswers(answers({ w_idle: null, d3_o: null }, [
      { type: 'TIMEOUT', path: ['w_idle'], message: 'timed out' },
      { type: 'TIMEOUT', path: ['d3_o'], message: 'timed out' },
    ]), plan, endedOf());
    expect(b.noActivity).toEqual({ data: null, reason: 'GitHub could not answer the idle pull request search: timed out' });
    expect(b.daily).toEqual({ data: null, reason: 'GitHub could not answer the daily series (d3_o): timed out' });
    expect(b.waitingForMe.data).not.toBeNull();
  });

  it('an alias GitHub left out with no error is a failure, never a zero', () => {
    const b = parseBoardAnswers(answers({ r0_io_30d: undefined }), plan, endedOf());
    expect(b.repos[0]).toMatchObject({ state: 'failed', reason: 'GitHub sent no answer for r0_io_30d' });
  });

  it('an error that names no alias, or no data at all, fails the whole read', () => {
    expect(() => parseBoardAnswers([{ data: null, errors: [{ type: 'INTERNAL', message: 'boom' }] }], plan, endedOf())).toThrow(GithubReadError);
    expect(() => parseBoardAnswers([{ data: {}, errors: [{ message: 'Parse error on "}"' }] }], plan, endedOf())).toThrow('Parse error on "}"');
  });

  it('a FORBIDDEN probe (SAML, an organisation policy) is a refusal with GitHub\'s words', () => {
    const b = parseBoardAnswers(answers({ r2: null }, [{ type: 'FORBIDDEN', path: ['r2'], message: 'Resource protected by organization SAML enforcement.' }]), plan, endedOf());
    expect(b.repos[2]).toMatchObject({ state: 'refused', reason: 'GitHub refused mattdone-ai a read of mattdone01/purplemux: Resource protected by organization SAML enforcement.' });
  });
});
