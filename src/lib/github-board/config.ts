import { FLEET_VALUE_MAX } from '@/lib/fleet-config-limits';

// The board's two fleet-config keys (ADR-0019 pattern; MC-1). `github.watch.repos` is a comma-separated list of
// owner/name; unset means the default list. `github.owner.login` is whose waiting work "Waiting for me" lists.

export const GITHUB_WATCH_REPOS_KEY = 'github.watch.repos';
export const GITHUB_OWNER_LOGIN_KEY = 'github.owner.login';

export const DEFAULT_OWNER_LOGIN = 'mattdone01';
export const DEFAULT_WATCHED_REPOS: readonly string[] = [
  'NomuPay/treasury-management', 'NomuPay/engineering', 'mattdone01/purplemux', 'mattdone01/purplemux-mobile',
];

/** One request holds every repository's searches; past this the request grows past what one read should cost. */
export const WATCHED_REPOS_MAX = 12;

// GitHub's own rules: a login is 1-39 letters, digits or single hyphens; a repository name is letters, digits, `.`,
// `-` and `_`. Neither allows a quote, a space or a brace, so a name is safe inside a GraphQL string.
export const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
export const GITHUB_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/[A-Za-z0-9._-]{1,100}$/;

export const isRepoName = (value: string): boolean => GITHUB_REPO.test(value) && !/\/\.{1,2}$/.test(value);

const split = (raw: string): string[] => raw.split(',').map((part) => part.trim()).filter(Boolean);

const dedupe = (repos: readonly string[]): string[] => {
  const seen = new Set<string>();
  return repos.filter((repo) => {
    const key = repo.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** The stored list, or the default when unset; a malformed name in a hand-edited value is dropped, never queried. */
export const parseWatchedRepos = (raw: string | null | undefined): string[] =>
  (raw === null || raw === undefined ? [...DEFAULT_WATCHED_REPOS] : dedupe(split(raw).filter(isRepoName)));

export const parseOwnerLogin = (raw: string | null | undefined): string =>
  (raw && GITHUB_LOGIN.test(raw.trim()) ? raw.trim() : DEFAULT_OWNER_LOGIN);

/** The write-time check of `github.watch.repos`: every name valid, none twice, 1..WATCHED_REPOS_MAX. */
export const checkWatchedReposValue = (value: string): void => {
  const repos = split(value);
  if (!repos.length) throw new Error(`${GITHUB_WATCH_REPOS_KEY} names no repository; unset it for the default list`);
  const bad = repos.find((repo) => !isRepoName(repo));
  if (bad !== undefined) throw new Error(`${GITHUB_WATCH_REPOS_KEY}: ${JSON.stringify(bad)} is not owner/name`);
  const seen = new Set<string>();
  for (const repo of repos) {
    if (seen.has(repo.toLowerCase())) throw new Error(`${GITHUB_WATCH_REPOS_KEY}: ${JSON.stringify(repo)} is listed twice`);
    seen.add(repo.toLowerCase());
  }
  if (repos.length > WATCHED_REPOS_MAX) throw new Error(`${GITHUB_WATCH_REPOS_KEY} names ${repos.length} repositories; the limit is ${WATCHED_REPOS_MAX}`);
};

export const checkOwnerLoginValue = (value: string): void => {
  if (!GITHUB_LOGIN.test(value)) throw new Error(`${GITHUB_OWNER_LOGIN_KEY}: ${JSON.stringify(value)} is not a GitHub login`);
};

export type TWatchChange = { ok: true; repos: string[] } | { ok: false; reason: string };

/** `owner/name`, or a github.com URL of one, trimmed. */
const normalise = (raw: string): string => raw.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');

const fits = (repos: string[]): TWatchChange => {
  const value = repos.join(',');
  if ([...value].length > FLEET_VALUE_MAX) {
    return { ok: false, reason: `the watched list would be ${[...value].length} characters; one fleet value holds ${FLEET_VALUE_MAX}` };
  }
  if (repos.length > WATCHED_REPOS_MAX) return { ok: false, reason: `the board watches at most ${WATCHED_REPOS_MAX} repositories` };
  return { ok: true, repos };
};

export const addWatchedRepo = (current: readonly string[], raw: string): TWatchChange => {
  const repo = normalise(raw);
  if (!isRepoName(repo)) return { ok: false, reason: `${JSON.stringify(raw.trim())} is not owner/name` };
  const existing = current.find((r) => r.toLowerCase() === repo.toLowerCase());
  if (existing !== undefined) return { ok: false, reason: `${existing} is already watched` };
  return fits([...current, repo]);
};

export const removeWatchedRepo = (current: readonly string[], raw: string): TWatchChange => {
  const repo = normalise(raw);
  const kept = current.filter((r) => r.toLowerCase() !== repo.toLowerCase());
  if (kept.length === current.length) return { ok: false, reason: `${repo} is not watched` };
  if (!kept.length) return { ok: false, reason: 'the board watches at least one repository' };
  return { ok: true, repos: kept };
};
