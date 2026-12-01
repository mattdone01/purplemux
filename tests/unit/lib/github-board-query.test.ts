import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OWNER_LOGIN, DEFAULT_WATCHED_REPOS, GITHUB_OWNER_LOGIN_KEY, GITHUB_WATCH_REPOS_KEY, addWatchedRepo, checkOwnerLoginValue,
  checkWatchedReposValue, parseWatchedRepos, removeWatchedRepo,
} from '@/lib/github-board/config';
import {
  IN_PROGRESS_RULE, LINKED_SIZE, LIST_SIZE, SEARCHES_PER_REQUEST, SLICE_SAMPLE_SIZE, buildBoardQueries, searchStamp, sliceRanges,
} from '@/lib/github-board/query';

const NOW = Date.UTC(2026, 11, 1, 22, 45, 17, 456);
const REPOS = ['NomuPay/treasury-management', 'mattdone01/purplemux-mobile'];

/** Every `alias: search(... query: "...")` in the query, as alias → search text. */
const searches = (query: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const m of query.matchAll(/(\w+): search\(type: ISSUE, query: ("(?:[^"\\]|\\.)*")/g)) out.set(m[1], JSON.parse(m[2]) as string);
  return out;
};

describe('the watched repositories (fleet config)', () => {
  it('the keys and the defaults the brief names', () => {
    expect(GITHUB_WATCH_REPOS_KEY).toBe('github.watch.repos');
    expect(GITHUB_OWNER_LOGIN_KEY).toBe('github.owner.login');
    expect(DEFAULT_OWNER_LOGIN).toBe('mattdone01');
    expect(DEFAULT_WATCHED_REPOS).toEqual(['NomuPay/treasury-management', 'NomuPay/engineering', 'mattdone01/purplemux', 'mattdone01/purplemux-mobile']);
  });

  it('unset is the default list; a set value is split on commas, trimmed, and de-duplicated without case', () => {
    expect(parseWatchedRepos(undefined)).toEqual(DEFAULT_WATCHED_REPOS);
    expect(parseWatchedRepos(' a/b , C/d,c/D ,')).toEqual(['a/b', 'C/d']);
  });

  it('a stored value with a malformed name keeps only the valid ones', () => {
    expect(parseWatchedRepos('a/b,not a repo,x/y"z')).toEqual(['a/b']);
  });

  it('a write is refused for a malformed name, a duplicate, an empty list or more than 12 repos', () => {
    expect(() => checkWatchedReposValue('a/b,c/d')).not.toThrow();
    expect(() => checkWatchedReposValue('a/b,nope')).toThrow('"nope" is not owner/name');
    expect(() => checkWatchedReposValue('a/b,A/B')).toThrow('"A/B" is listed twice');
    expect(() => checkWatchedReposValue(' , ')).toThrow('names no repository');
    expect(() => checkWatchedReposValue(Array.from({ length: 13 }, (_, i) => `o/r${i}`).join(','))).toThrow('13 repositories; the limit is 12');
    expect(() => checkOwnerLoginValue('mattdone01')).not.toThrow();
    expect(() => checkOwnerLoginValue('bad login')).toThrow('is not a GitHub login');
  });

  it('add and remove: the result list, or a refusal the face shows', () => {
    expect(addWatchedRepo(['a/b'], ' c/d ')).toEqual({ ok: true, repos: ['a/b', 'c/d'] });
    expect(addWatchedRepo(['a/b'], 'A/B')).toEqual({ ok: false, reason: 'a/b is already watched' });
    expect(addWatchedRepo(['a/b'], 'https://github.com/c/d')).toEqual({ ok: true, repos: ['a/b', 'c/d'] });
    expect(addWatchedRepo(['a/b'], 'c')).toEqual({ ok: false, reason: '"c" is not owner/name' });
    expect(removeWatchedRepo(['a/b', 'c/d'], 'C/D')).toEqual({ ok: true, repos: ['a/b'] });
    expect(removeWatchedRepo(['a/b'], 'c/d')).toEqual({ ok: false, reason: 'c/d is not watched' });
    expect(removeWatchedRepo(['a/b'], 'a/b')).toEqual({ ok: false, reason: 'the board watches at least one repository' });
  });

  it('a list longer than one fleet value (256 characters) is refused before the store refuses it', () => {
    const long = Array.from({ length: 11 }, (_, i) => `organisation-${i}/repository-name-${i}`);
    expect(addWatchedRepo(long, 'o/r')).toEqual({ ok: false, reason: expect.stringContaining('the watched list would be') });
  });
});

describe('the GraphQL read', () => {
  const { queries, plan } = buildBoardQueries({ repos: REPOS, ownerLogin: 'mattdone01', now: NOW });
  const query = queries.join(' ');
  const all = searches(query);

  it('batches the searches: at most SEARCHES_PER_REQUEST a request, the viewer and the probes in the first', () => {
    expect(SEARCHES_PER_REQUEST).toBe(36);
    // 2 repositories × (15 counts + 2 in-progress + 60 half-day slices × 2 samples) + 4 lists + 60 days = 338
    // searches: 10 requests (MC-1b). Four repositories are 612 searches, 17 requests.
    expect(all.size).toBe(338);
    expect(queries).toHaveLength(10);
    expect(buildBoardQueries({ repos: [...REPOS, 'NomuPay/engineering', 'mattdone01/purplemux'], ownerLogin: 'mattdone01', now: NOW }).queries).toHaveLength(17);
    for (const q of queries) {
      expect(q.startsWith('query { ')).toBe(true);
      expect(searches(q).size).toBeLessThanOrEqual(SEARCHES_PER_REQUEST);
    }
    expect(queries[0]).toContain('viewer { login }');
    expect(queries[0]).toContain('r1: repository(');
    expect(queries.slice(1).join(' ')).not.toContain('repository(owner');
  });

  it('search times drop the milliseconds', () => {
    expect(searchStamp(NOW)).toBe('2026-12-01T22:45:17Z');
  });

  it('asks who it reads as, and probes each repository with its open counts and milestones', () => {
    expect(query).toContain('viewer { login }');
    expect(query).toContain('r0: repository(owner: "NomuPay", name: "treasury-management")');
    expect(query).toContain('r1: repository(owner: "mattdone01", name: "purplemux-mobile") { nameWithOwner hasIssuesEnabled ');
    expect(query).toMatch(/milestones\(states: OPEN, first: \d+, orderBy: \{field: DUE_DATE, direction: ASC\}\)/);
    expect(plan.repos).toEqual([{ alias: 'r0', repo: REPOS[0] }, { alias: 'r1', repo: REPOS[1] }]);
  });

  it('counts every window of every repository with first: 0, so counts cost no nodes', () => {
    const since7 = searchStamp(NOW - 7 * 86_400_000);
    expect(all.get('r0_io_7d')).toBe(`repo:NomuPay/treasury-management is:issue created:>=${since7}`);
    expect(all.get('r0_ic_7d')).toBe(`repo:NomuPay/treasury-management is:issue is:closed closed:>=${since7}`);
    expect(all.get('r0_po_7d')).toBe(`repo:NomuPay/treasury-management is:pr created:>=${since7}`);
    expect(all.get('r0_pm_7d')).toBe(`repo:NomuPay/treasury-management is:pr is:merged merged:>=${since7}`);
    expect(all.get('r0_pu_7d')).toBe(`repo:NomuPay/treasury-management is:pr is:closed is:unmerged closed:>=${since7}`);
    for (const w of ['24h', '7d', '30d']) for (const m of ['io', 'ic', 'po', 'pm', 'pu']) for (const r of ['r0', 'r1']) expect(all.has(`${r}_${m}_${w}`)).toBe(true);
    expect(query).toMatch(/r0_io_24h: search\(type: ISSUE, query: "[^"]*", first: 0\) \{ issueCount \}/);
  });

  it('in progress: the labelled count, and the linked issues read with their labels and the state of their pull requests', () => {
    expect(all.get('r0_ipb')).toBe('repo:NomuPay/treasury-management is:issue is:open label:"in-progress","in progress",wip');
    expect(all.get('r0_ipl')).toBe('repo:NomuPay/treasury-management is:issue is:open linked:pr');
    expect(query).toContain(`r0_ipl: search(type: ISSUE, query: ${JSON.stringify(all.get('r0_ipl'))}, first: ${LINKED_SIZE}) { issueCount nodes { ... on Issue { labels(first: 10) { nodes { name } } closedByPullRequestsReferences(first: 5) { nodes { state } } } } }`);
    expect(IN_PROGRESS_RULE).toBe('open issues labelled in-progress, in progress or wip, or with an open linked pull request');
  });

  it('samples durations in one slice per 12 hours, 60 slices that tile the 30 days with no gap and no overlap (MC-1b)', () => {
    const ranges = sliceRanges(NOW);
    expect(ranges).toHaveLength(60);
    expect(SLICE_SAMPLE_SIZE).toBe(9);
    expect(ranges[0]).toEqual({ from: searchStamp(NOW - 43_200_000), to: searchStamp(NOW) });
    expect(ranges[1]).toEqual({ from: searchStamp(NOW - 86_400_000), to: searchStamp(NOW - 43_200_000 - 1000) });
    expect(ranges[59].from).toBe(searchStamp(NOW - 30 * 86_400_000));
    for (let i = 0; i + 1 < ranges.length; i++) expect(Date.parse(ranges[i + 1].to) + 1000).toBe(Date.parse(ranges[i].from));
    expect(all.get('r0_sm2')).toBe(`repo:NomuPay/treasury-management is:pr is:merged merged:${ranges[2].from}..${ranges[2].to} sort:updated-desc`);
    expect(all.get('r0_sc59')).toBe(`repo:NomuPay/treasury-management is:issue is:closed closed:${ranges[59].from}..${ranges[59].to} sort:updated-desc`);
    expect(all.has('r0_sm60')).toBe(false);
    expect(query).toContain(`r0_sm0: search(type: ISSUE, query: ${JSON.stringify(all.get('r0_sm0'))}, first: ${SLICE_SAMPLE_SIZE})`);
    expect(all.has('r0_sm')).toBe(false);
  });

  it('the owner lists and the idle list span every watched repository in one search each', () => {
    const scope = 'repo:NomuPay/treasury-management repo:mattdone01/purplemux-mobile';
    expect(all.get('w_rr')).toBe(`${scope} is:open is:pr review-requested:mattdone01 sort:created-asc`);
    expect(all.get('w_pa')).toBe(`${scope} is:open is:pr assignee:mattdone01 sort:created-asc`);
    expect(all.get('w_ia')).toBe(`${scope} is:open is:issue assignee:mattdone01 sort:created-asc`);
    expect(all.get('w_idle')).toBe(`${scope} is:open is:pr updated:<${searchStamp(NOW - 86_400_000)} sort:updated-asc`);
    expect(query).toContain(`w_idle: search(type: ISSUE, query: ${JSON.stringify(all.get('w_idle'))}, first: ${LIST_SIZE})`);
  });

  it('30 AEDT days of opened and closed issues across the watched repositories, the last day up to now', () => {
    expect(plan.days).toHaveLength(30);
    const last = plan.days[29];
    expect(all.get('d29_o')).toBe(`repo:NomuPay/treasury-management repo:mattdone01/purplemux-mobile is:issue created:${searchStamp(last)}..${searchStamp(NOW)}`);
    expect(all.get('d0_c')).toBe(`repo:NomuPay/treasury-management repo:mattdone01/purplemux-mobile is:issue is:closed closed:${searchStamp(plan.days[0])}..${searchStamp(plan.days[1] - 1000)}`);
  });

  it('builds nothing from a name that could break out of the query', () => {
    expect(() => buildBoardQueries({ repos: ['a/b") { x }'], ownerLogin: 'mattdone01', now: NOW })).toThrow('not owner/name');
    expect(() => buildBoardQueries({ repos: ['a/b'], ownerLogin: 'x" y', now: NOW })).toThrow('not a GitHub login');
    expect(() => buildBoardQueries({ repos: [], ownerLogin: 'mattdone01', now: NOW })).toThrow('no repository');
  });
});
