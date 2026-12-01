import { describe, expect, it } from 'vitest';
import { GithubReadError, parseBoardAnswers } from '@/lib/github-board/parse';
import type { IGraphqlAnswer } from '@/lib/github-board/parse';
import { SLICE_BOUNDS_DAYS } from '@/lib/github-board/metrics';
import { COUNT_METRICS, buildBoardQueries } from '@/lib/github-board/query';
import { GITHUB_WINDOWS } from '@/types/github-board';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 22, 45);
const iso = (ms: number) => new Date(ms).toISOString();
const REPOS = ['NomuPay/treasury-management', 'mattdone01/purplemux-mobile', 'mattdone01/purplemux'];
const { plan } = buildBoardQueries({ repos: REPOS, ownerLogin: 'mattdone01', now: NOW });

const COUNTS: Record<string, number> = { io: 0, ic: 0, po: 0, pm: 0, pu: 0 };
const counts = (alias: string, byWindow: Record<string, Partial<typeof COUNTS>>) => Object.fromEntries(GITHUB_WINDOWS.flatMap((w) =>
  COUNT_METRICS.map((m) => [`${alias}_${m}_${w}`, { issueCount: { ...COUNTS, ...byWindow[w] }[m] }])));

const row = (repo: string, number: number, kind: 'PullRequest' | 'Issue', createdAt: number, updatedAt: number) => ({
  __typename: kind, number, title: `Item ${number}`, url: `https://github.com/${repo}/${kind === 'Issue' ? 'issues' : 'pull'}/${number}`,
  createdAt: iso(createdAt), updatedAt: iso(updatedAt), repository: { nameWithOwner: repo },
});

const repoProbe = (repo: string, milestones: unknown[] = [], totalCount = milestones.length, hasIssuesEnabled = true) => ({
  nameWithOwner: repo, hasIssuesEnabled, issues: { totalCount: 166 }, pullRequests: { totalCount: 42 }, milestones: { totalCount, nodes: milestones },
});

/** One duration sample per slice: [count, durations]; each item ends one hour into its slice (slice i ends at bound i, i / 2 days back). */
const slices = (alias: string, kind: 'sm' | 'sc', bySlice: Record<number, [number, number[]]> = {}) => Object.fromEntries(
  SLICE_BOUNDS_DAYS.slice(0, -1).map((toDays, i) => {
    const [count, durations] = bySlice[i] ?? [0, []];
    const end = NOW - toDays * DAY - HOUR;
    const field = kind === 'sm' ? 'mergedAt' : 'closedAt';
    return [`${alias}_${kind}${i}`, { issueCount: count, nodes: durations.map((d) => ({ createdAt: iso(end - d), [field]: iso(end) })) }];
  }));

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
    ...counts('r0', { '24h': { io: 28, ic: 22, po: 176, pm: 169, pu: 10 }, '7d': { io: 329, ic: 265 }, '30d': { io: 1083, ic: 917 } }),
    ...counts('r1', { '24h': {}, '7d': {}, '30d': {} }),
    ...counts('r2', { '24h': { io: 2, ic: 0, pm: 1 }, '7d': { io: 5, ic: 10 }, '30d': { io: 9, ic: 20 } }),
    r0_ipb: { issueCount: 102 },
    r0_ipl: { issueCount: 3, nodes: [linked(['team:delta', 'In Progress'], ['OPEN']), linked([], ['MERGED']), linked(['team:alpha'], ['MERGED', 'OPEN'])] },
    r1_ipb: { issueCount: 0 }, r1_ipl: { issueCount: 0, nodes: [] },
    r2_ipb: { issueCount: 0 }, r2_ipl: { issueCount: 0, nodes: [] },
    ...slices('r0', 'sm', { 0: [169, [2 * HOUR, 4 * HOUR]], 2: [400, [HOUR]] }),
    ...slices('r0', 'sc', { 0: [22, [10 * DAY - 2 * HOUR]] }),
    ...slices('r1', 'sm'), ...slices('r1', 'sc'),
    ...slices('r2', 'sm', { 0: [1, [4 * HOUR]] }), ...slices('r2', 'sc'),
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
  const board = parseBoardAnswers(answers(), plan);

  it('names the account it read as', () => {
    expect(board.readAs).toBe('mattdone-ai');
  });

  it('a repository the account cannot read is a refusal row with the reason, never zeros', () => {
    const refused = board.repos[1];
    expect(refused).toMatchObject({ repo: 'mattdone01/purplemux-mobile', state: 'refused', openIssues: null, openPrs: null, issuesInProgress: null, windows: null, milestones: null });
    expect(refused.reason).toBe("mattdone-ai cannot read mattdone01/purplemux-mobile: GitHub answered \"Could not resolve to a Repository with the name 'mattdone01/purplemux-mobile'.\" (missing, private, or no access)");
    expect(board.totalsExclude).toEqual(['mattdone01/purplemux-mobile']);
  });

  it('a readable repository carries its counts per window, the red flag and the durations', () => {
    const tm = board.repos[0];
    expect(tm).toMatchObject({ state: 'data', reason: null, issuesEnabled: true, openIssues: 166, openPrs: 42, issuesInProgress: 103, issuesInProgressAtLeast: false, readAt: NOW });
    const week = tm.windows!.find((w) => w.window === '7d')!;
    expect(week).toMatchObject({ issuesOpened: 329, issuesClosed: 265, redFlag: true, netChange: 64 });
    const day = tm.windows!.find((w) => w.window === '24h')!;
    expect(day).toMatchObject({ prsOpened: 176, prsMerged: 169, prsClosedUnmerged: 10 });
    expect(day.timeToMerge).toEqual({ sampleSize: 2, ofTotal: 169, medianMs: 2 * HOUR, p90Ms: 4 * HOUR });
    expect(day.timeToCloseIssue).toEqual({ sampleSize: 1, ofTotal: 22, medianMs: 10 * DAY - 2 * HOUR, p90Ms: 10 * DAY - 2 * HOUR });
    // The 400 merges of the 1-1.5 day slice weigh 400 against the last day's 169: the week's median is theirs.
    expect(week.timeToMerge).toMatchObject({ sampleSize: 3, medianMs: HOUR, p90Ms: 4 * HOUR });
  });

  it('a repository whose newest items cover less than a day does not set the 30 d median (review r1, finding 1)', () => {
    // 169 merges in the last 12 h took 2-4 h; 350 in each of the 7 half days after the first day took 1 h. The newest
    // 100 alone said 3 h.
    const older = Object.fromEntries([2, 3, 4, 5, 6, 7, 8].map((i) => [i, [350, Array(30).fill(HOUR)] as [number, number[]]]));
    const b = parseBoardAnswers(answers(slices('r0', 'sm', { 0: [169, [2 * HOUR, 4 * HOUR, 3 * HOUR]], ...older })), plan);
    const month = b.repos[0].windows!.find((w) => w.window === '30d')!;
    expect(month.timeToMerge).toMatchObject({ sampleSize: 213, medianMs: HOUR });
    expect(b.repos[0].windows!.find((w) => w.window === '24h')!.timeToMerge.medianMs).toBe(3 * HOUR);
  });

  it('in progress: labelled issues, plus linked ones with an open pull request and no such label; past the read it is a lower bound', () => {
    const b = parseBoardAnswers(answers({ r0_ipl: { issueCount: 80, nodes: [linked([], ['OPEN'])] } }), plan);
    expect(b.repos[0]).toMatchObject({ issuesInProgress: 103, issuesInProgressAtLeast: true });
  });

  it('a repository with issues turned off has no issue figures, never 0', () => {
    expect(board.repos[2]).toMatchObject({ repo: 'mattdone01/purplemux', state: 'data', issuesEnabled: false, openIssues: null, issuesInProgress: null, openPrs: 42 });
  });

  it('a repository with issues turned off serves null for every issue field of every window, in the JSON too (MC-1b)', () => {
    const b = parseBoardAnswers(answers(slices('r2', 'sc', { 0: [3, [HOUR]] })), plan);
    for (const w of b.repos[2].windows!) {
      expect(w).toMatchObject({ issuesOpened: null, issuesClosed: null, openCloseRatio: null, netChange: null, redFlag: null, timeToCloseIssue: null });
      expect(w.timeToMerge.ofTotal).toBeGreaterThanOrEqual(0);
    }
    const json = JSON.parse(JSON.stringify(b.repos[2].windows![0]));
    expect(json).toMatchObject({ issuesOpened: null, issuesClosed: null, netChange: null, redFlag: null, timeToCloseIssue: null });
    // Its closed-issue samples do not reach the totals' time to close.
    expect(b.totals!.find((w) => w.window === '24h')!.timeToCloseIssue).toMatchObject({ sampleSize: 1, ofTotal: 22 });
  });

  it('totals with no readable repository that has issues on serve null issue figures, not 0', () => {
    const b = parseBoardAnswers(answers({ r0: null }, [{ type: 'NOT_FOUND', path: ['r0'], message: 'Could not resolve' }]), plan);
    expect(b.repos.map((r) => r.state)).toEqual(['refused', 'refused', 'data']);
    expect(b.totals!.find((w) => w.window === '7d')).toMatchObject({ issuesOpened: null, issuesClosed: null, redFlag: null, netChange: null, timeToCloseIssue: null, prsMerged: 0 });
  });

  it('milestones: open and closed count issues and pull requests, % done, overdue only when past due with work open', () => {
    const [qa, later] = board.repos[0].milestones!;
    expect(qa).toEqual({ title: 'QA validation', url: 'https://github.com/NomuPay/treasury-management/milestone/5', dueOn: NOW - DAY, open: 18, closed: 42, percentDone: 70, overdue: true });
    expect(later).toMatchObject({ dueOn: null, open: 0, closed: 0, percentDone: null, overdue: false });
    expect(board.repos[0].milestonesMore).toBe(5);
  });

  it('totals sum the readable repositories and weigh each sampled item by its own slice\'s count, across repositories', () => {
    const day = board.totals!.find((w) => w.window === '24h')!;
    // purplemux has issues turned off: its issue searches (2 opened) are left out of the issue totals (MC-1b).
    expect(day).toMatchObject({ issuesOpened: 28, issuesClosed: 22, prsMerged: 170, redFlag: true });
    // 2 h and 4 h stand for 84.5 merges each, purplemux's 4 h for 1: the 85th of 170 is 4 h.
    expect(day.timeToMerge).toMatchObject({ sampleSize: 3, ofTotal: 170, medianMs: 4 * HOUR });
    expect(board.totals!.find((w) => w.window === '7d')!.timeToMerge).toMatchObject({ sampleSize: 4, medianMs: HOUR });
    const month = board.totals!.find((w) => w.window === '30d')!;
    expect(month).toMatchObject({ issuesOpened: 1083, issuesClosed: 917, netChange: 166 });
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
    const b = parseBoardAnswers(answers({ r2_pm_7d: null }, [{ type: 'SERVICE_UNAVAILABLE', path: ['r2_pm_7d'], message: 'Something went wrong' }]), plan);
    expect(b.repos[2]).toMatchObject({ state: 'failed', windows: null, reason: 'GitHub could not answer one of its searches (r2_pm_7d): Something went wrong' });
    expect(b.repos[0].state).toBe('data');
    expect(b.totalsExclude).toEqual(['mattdone01/purplemux-mobile', 'mattdone01/purplemux']);
  });

  it('an error on a list or a day empties that section with the reason, never an empty list', () => {
    const b = parseBoardAnswers(answers({ w_idle: null, d3_o: null }, [
      { type: 'TIMEOUT', path: ['w_idle'], message: 'timed out' },
      { type: 'TIMEOUT', path: ['d3_o'], message: 'timed out' },
    ]), plan);
    expect(b.noActivity).toEqual({ data: null, reason: 'GitHub could not answer the idle pull request search: timed out' });
    expect(b.daily).toEqual({ data: null, reason: 'GitHub could not answer the daily series (d3_o): timed out' });
    expect(b.waitingForMe.data).not.toBeNull();
  });

  it('an alias GitHub left out with no error is a failure, never a zero', () => {
    const b = parseBoardAnswers(answers({ r0_ic_30d: undefined }), plan);
    expect(b.repos[0]).toMatchObject({ state: 'failed', reason: 'GitHub sent no answer for r0_ic_30d' });
  });

  it('an error that names no alias, or no data at all, fails the whole read', () => {
    expect(() => parseBoardAnswers([{ data: null, errors: [{ type: 'INTERNAL', message: 'boom' }] }], plan)).toThrow(GithubReadError);
    expect(() => parseBoardAnswers([{ data: {}, errors: [{ message: 'Parse error on "}"' }] }], plan)).toThrow('Parse error on "}"');
  });

  it('a FORBIDDEN probe (SAML, an organisation policy) is a refusal with GitHub\'s words', () => {
    const b = parseBoardAnswers(answers({ r2: null }, [{ type: 'FORBIDDEN', path: ['r2'], message: 'Resource protected by organization SAML enforcement.' }]), plan);
    expect(b.repos[2]).toMatchObject({ state: 'refused', reason: 'GitHub refused mattdone-ai a read of mattdone01/purplemux: Resource protected by organization SAML enforcement.' });
  });
});
