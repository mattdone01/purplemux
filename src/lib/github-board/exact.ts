import type { IEnded, ISpan } from '@/lib/github-board/metrics';

// The exact read of what ended in the last 30 days (MC-1b review r3): every merged pull request and every closed
// issue, paged from `repository.pullRequests(states: MERGED)` and `repository.issues(states: CLOSED)` newest update
// first, with no search and no sample. A pull request's update follows its merge (median 0 min, p90 7 min, measured
// 1 Dec 2026), and an update is never before the end, so every item that ended in the window has an update in it: the
// read stops at the first item updated before its stop time.
//
// The first read of a repository reads the whole 30 days (treasury-management: about 27 pages of merged pull
// requests). Later reads stop at the newest update already held, less OVERLAP_MS, and merge by number: an item read
// again replaces the one held, so nothing is counted twice. Items that ended more than 30 days ago are dropped. A
// reopened issue leaves the closed list but nothing tells an incremental read; a full read every FULL_READ_MS drops it.

export const PAGE_SIZE = 100;
/** Connections paged in one request: each is one page of PAGE_SIZE light nodes. */
export const CONNECTIONS_PER_REQUEST = 6;
/** A full read of each repository this often; the reads between are incremental. */
export const FULL_READ_MS = 24 * 3_600_000;
/** An incremental read reads back this far past the newest update it holds. */
export const OVERLAP_MS = 60_000;
export const KEEP_MS = 30 * 24 * 3_600_000;
/** Pages of one connection in one read; past this the list fails and says so, never a cut figure. */
export const MAX_PAGES = 100;

export type TEndedKind = 'merged' | 'closed';

/** One item that ended: its number, and created, ended (merged or closed) and last updated times (ms). */
export interface IEndedItem {
  number: number;
  createdAt: number;
  endedAt: number;
  updatedAt: number;
}

export interface IEndedSet {
  items: IEndedItem[];
  /** The newest update held: an incremental read stops just past it. */
  newestUpdate: number | null;
  /** When the last full read of this set ran. */
  fullReadAt: number;
}

export interface IRepoEnded {
  /** null until a read of the list finishes. */
  merged: IEndedSet | null;
  /** null when the repository has issues turned off, or until a read of the list finishes. */
  closed: IEndedSet | null;
}

/** Keyed by the repository's name in lower case. */
export type TEndedStore = Record<string, IRepoEnded>;

export interface IEndedCursor {
  repo: string;
  kind: TEndedKind;
  /** Whole 30 days (a first or daily read), or only past the newest update held. */
  full: boolean;
  /** Items updated before this are not read. */
  stopAt: number;
  after: string | null;
  pages: number;
  items: IEndedItem[];
  done: boolean;
  /** Why this list failed; a failed list is done, and fails only its own repository (review r4). */
  error: string | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

const keyOf = (repo: string): string => repo.toLowerCase();

const cursorFor = (repo: string, kind: TEndedKind, held: IEndedSet | null, now: number): IEndedCursor => {
  const windowStart = now - KEEP_MS;
  const full = !held || now - held.fullReadAt >= FULL_READ_MS || held.newestUpdate === null;
  const stopAt = full ? windowStart : Math.max(windowStart, held!.newestUpdate! - OVERLAP_MS);
  return { repo, kind, full, stopAt, after: null, pages: 0, items: [], done: false, error: null };
};

/** One cursor per connection to read: merged for every readable repository, closed only where issues are on. */
export const planEndedRead = (repos: readonly { repo: string; issuesEnabled: boolean }[], store: TEndedStore, now: number): IEndedCursor[] =>
  repos.flatMap(({ repo, issuesEnabled }) => {
    const held = Object.hasOwn(store, keyOf(repo)) ? store[keyOf(repo)] : null;
    const merged = cursorFor(repo, 'merged', held?.merged ?? null, now);
    return issuesEnabled ? [merged, cursorFor(repo, 'closed', held?.closed ?? null, now)] : [merged];
  });

const CONNECTION: Readonly<Record<TEndedKind, { field: string; states: string; end: string }>> = {
  merged: { field: 'pullRequests', states: 'MERGED', end: 'mergedAt' },
  closed: { field: 'issues', states: 'CLOSED', end: 'closedAt' },
};

/** The request for the next page of each cursor given, aliased c0, c1, …; the repository names are checked upstream. */
export const pageRequest = (cursors: readonly IEndedCursor[]): string => `query { ${cursors.map((cursor, i) => {
  const [owner, name] = cursor.repo.split('/');
  const c = CONNECTION[cursor.kind];
  const after = cursor.after === null ? '' : `, after: ${JSON.stringify(cursor.after)}`;
  return `c${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${c.field}(states: ${c.states}, `
    + `orderBy: {field: UPDATED_AT, direction: DESC}, first: ${PAGE_SIZE}${after}) { pageInfo { hasNextPage endCursor } `
    + `nodes { number createdAt ${c.end} updatedAt } } }`;
}).join(' ')} }`;

const time = (value: unknown): number | null => {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

/** The next page of one list from its answer; throws ListError with the reason the list fails. */
class ListError extends Error {}

const applyPage = (cursor: IEndedCursor, connection: unknown, what: string): void => {
  if (!isRecord(connection) || !Array.isArray(connection.nodes) || !isRecord(connection.pageInfo)) throw new ListError(`GitHub sent no page of ${what}`);
  const page: IEndedItem[] = [];
  let older = false;
  for (const node of connection.nodes.filter(isRecord)) {
    const createdAt = time(node.createdAt);
    const endedAt = time(node[CONNECTION[cursor.kind].end]);
    const updatedAt = time(node.updatedAt);
    if (typeof node.number !== 'number' || createdAt === null || endedAt === null || updatedAt === null) {
      throw new ListError(`GitHub sent an item of ${what} without its number or times`);
    }
    if (updatedAt < cursor.stopAt) {
      older = true;
      continue;
    }
    page.push({ number: node.number, createdAt, endedAt, updatedAt });
  }
  cursor.items.push(...page);
  cursor.pages += 1;
  const next = connection.pageInfo.hasNextPage === true && typeof connection.pageInfo.endCursor === 'string' ? connection.pageInfo.endCursor : null;
  if (older || next === null) {
    cursor.done = true;
    return;
  }
  if (cursor.pages >= MAX_PAGES) throw new ListError(`${what} run past ${MAX_PAGES * PAGE_SIZE} items updated in 30 days; the board reads at most that`);
  cursor.after = next;
};

/**
 * Apply one answer to the cursors it was asked for (in order). An error on one connection, or a page the board cannot
 * read, fails that list only: it is done with its reason, and only its repository's row fails (review r4). A figure is
 * exact or it is not served.
 */
export const applyPages = (cursors: IEndedCursor[], answer: { data: Record<string, unknown> | null; errors?: { path?: (string | number)[]; message: string }[] }): void => {
  cursors.forEach((cursor, i) => {
    const alias = `c${i}`;
    const what = `the ${cursor.kind === 'merged' ? 'merged pull requests' : 'closed issues'} of ${cursor.repo}`;
    try {
      const error = (answer.errors ?? []).find((e) => e.path?.[0] === alias);
      if (error) throw new ListError(`GitHub could not answer ${what}: ${error.message}`);
      const repository = answer.data && Object.hasOwn(answer.data, alias) ? answer.data[alias] : null;
      applyPage(cursor, isRecord(repository) ? repository[CONNECTION[cursor.kind].field] : null, what);
    } catch (err) {
      if (!(err instanceof ListError)) throw err;
      cursor.error = err.message;
      cursor.done = true;
      cursor.items = [];
    }
  });
};

/** Why each repository's exact read failed, by repository name in lower case: the first failed list's reason. */
export const listFailures = (cursors: readonly IEndedCursor[]): Map<string, string> => {
  const failures = new Map<string, string>();
  for (const cursor of cursors) if (cursor.error !== null && !failures.has(keyOf(cursor.repo))) failures.set(keyOf(cursor.repo), cursor.error);
  return failures;
};

const setOf = (cursor: IEndedCursor, held: IEndedSet | null, now: number): IEndedSet => {
  const byNumber = new Map<number, IEndedItem>(cursor.full || !held ? [] : held.items.map((item) => [item.number, item]));
  for (const item of cursor.items) byNumber.set(item.number, item);
  const windowStart = now - KEEP_MS;
  const items = [...byNumber.values()].filter((item) => item.endedAt >= windowStart).sort((a, b) => b.updatedAt - a.updatedAt);
  const updates = [...items.map((item) => item.updatedAt), ...(cursor.full || !held || held.newestUpdate === null ? [] : [held.newestUpdate])];
  return { items, newestUpdate: updates.length ? Math.max(...updates) : null, fullReadAt: cursor.full ? now : held!.fullReadAt };
};

/**
 * The store after a read. A list that finished replaces what was held for it; a list that failed, or that a failed
 * request left unfinished, keeps what was held, so a retry does not read again what finished (review r4). `dropOthers`
 * (a read that finished) drops the repositories this read did not cover; a failed read keeps them.
 */
export const mergeEnded = (store: TEndedStore, cursors: readonly IEndedCursor[], now: number, dropOthers: boolean): TEndedStore => {
  // A repository this read covered gets a new entry; closed stays null when this read had no closed list (issues off).
  const covered = new Map<string, IRepoEnded>();
  for (const cursor of cursors) {
    const key = keyOf(cursor.repo);
    const held = Object.hasOwn(store, key) ? store[key] : null;
    const heldSet = cursor.kind === 'merged' ? held?.merged ?? null : held?.closed ?? null;
    const set = cursor.done && cursor.error === null ? setOf(cursor, heldSet, now) : heldSet;
    const entry = covered.get(key) ?? { merged: held?.merged ?? null, closed: null };
    if (cursor.kind === 'merged') entry.merged = set;
    else entry.closed = set;
    covered.set(key, entry);
  }
  const next: TEndedStore = dropOthers ? {} : { ...store };
  for (const [key, entry] of covered) next[key] = entry;
  return next;
};

const spansOf = (set: IEndedSet): ISpan[] => set.items.map((item) => ({ start: item.createdAt, end: item.endedAt }));

/** A repository's ended items as spans for the maths; null when the store holds no finished merged list for it. */
export const endedOf = (store: TEndedStore, repo: string): IEnded | null => {
  const key = keyOf(repo);
  if (!Object.hasOwn(store, key) || !store[key].merged) return null;
  const entry = store[key];
  return { merged: spansOf(entry.merged!), closed: entry.closed ? spansOf(entry.closed) : null };
};

const isItem = (v: unknown): v is IEndedItem => isRecord(v) && [v.number, v.createdAt, v.endedAt, v.updatedAt].every((n) => typeof n === 'number' && Number.isFinite(n));

const isSet = (v: unknown): v is IEndedSet => isRecord(v) && Array.isArray(v.items) && v.items.every(isItem)
  && (v.newestUpdate === null || typeof v.newestUpdate === 'number') && typeof v.fullReadAt === 'number';

/** A store read back from the cache file: a malformed one is empty, so the next read is a full one. */
export const storeFrom = (v: unknown): TEndedStore => {
  if (!isRecord(v)) return {};
  const out: TEndedStore = {};
  for (const [key, entry] of Object.entries(v)) {
    if (isRecord(entry) && (entry.merged === null || isSet(entry.merged)) && (entry.closed === null || isSet(entry.closed))) {
      out[key] = { merged: entry.merged, closed: entry.closed };
    }
  }
  return out;
};
