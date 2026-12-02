import { describe, expect, it } from 'vitest';
import {
  FULL_READ_MS, KEEP_MS, MAX_PAGES, OVERLAP_MS, PAGE_SIZE, applyPages, endedOf, listFailures, mergeEnded, pageRequest, planEndedRead, storeFrom,
} from '@/lib/github-board/exact';
import type { IEndedCursor, IEndedItem, TEndedStore } from '@/lib/github-board/exact';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 22, 45);
const iso = (ms: number) => new Date(ms).toISOString();

const item = (number: number, endedAgo: number, took = HOUR, updatedAgo = endedAgo): IEndedItem => ({
  number, createdAt: NOW - endedAgo - took, endedAt: NOW - endedAgo, updatedAt: NOW - updatedAgo,
});

/** A page as GitHub answers it for alias c<i>: the nodes newest update first. */
const page = (kind: 'merged' | 'closed', items: IEndedItem[], next: string | null) => ({
  [kind === 'merged' ? 'pullRequests' : 'issues']: {
    pageInfo: { hasNextPage: next !== null, endCursor: next },
    nodes: items.map((i) => ({ number: i.number, createdAt: iso(i.createdAt), [kind === 'merged' ? 'mergedAt' : 'closedAt']: iso(i.endedAt), updatedAt: iso(i.updatedAt) })),
  },
});

describe('planning the exact read', () => {
  it('a repository with nothing held is read whole, back to the 30 d window start; closed issues only where issues are on', () => {
    const cursors = planEndedRead([{ repo: 'A/b', issuesEnabled: true }, { repo: 'c/d', issuesEnabled: false }], {}, NOW);
    expect(cursors.map((c) => [c.repo, c.kind, c.full, c.stopAt])).toEqual([
      ['A/b', 'merged', true, NOW - KEEP_MS], ['A/b', 'closed', true, NOW - KEEP_MS], ['c/d', 'merged', true, NOW - KEEP_MS],
    ]);
  });

  it('a set read whole less than a day ago is read again only past its newest update, less the overlap', () => {
    const held = { items: [item(1, HOUR)], newestUpdate: NOW - HOUR, fullReadAt: NOW - 2 * HOUR };
    const [merged] = planEndedRead([{ repo: 'a/b', issuesEnabled: false }], { 'a/b': { merged: held, closed: null } }, NOW);
    expect(merged).toMatchObject({ full: false, stopAt: NOW - HOUR - OVERLAP_MS });
  });

  it('a set read whole a day ago is read whole again, so an issue reopened since leaves it', () => {
    const held = { items: [], newestUpdate: NOW - HOUR, fullReadAt: NOW - FULL_READ_MS };
    expect(planEndedRead([{ repo: 'a/b', issuesEnabled: false }], { 'a/b': { merged: held, closed: null } }, NOW)[0].full).toBe(true);
  });

  it('a page request asks each connection newest update first, 100 at a time, after its cursor', () => {
    const cursors = planEndedRead([{ repo: 'NomuPay/treasury-management', issuesEnabled: true }], {}, NOW);
    cursors[1].after = 'Y3Vyc29y';
    expect(pageRequest(cursors)).toBe('query { '
      + 'c0: repository(owner: "NomuPay", name: "treasury-management") { pullRequests(states: MERGED, orderBy: {field: UPDATED_AT, direction: DESC}, '
      + `first: ${PAGE_SIZE}) { pageInfo { hasNextPage endCursor } nodes { number createdAt mergedAt updatedAt } } } `
      + 'c1: repository(owner: "NomuPay", name: "treasury-management") { issues(states: CLOSED, orderBy: {field: UPDATED_AT, direction: DESC}, '
      + `first: ${PAGE_SIZE}, after: "Y3Vyc29y") { pageInfo { hasNextPage endCursor } nodes { number createdAt closedAt updatedAt } } } }`);
  });
});

describe('reading pages', () => {
  const fresh = (): IEndedCursor[] => planEndedRead([{ repo: 'a/b', issuesEnabled: false }], {}, NOW);

  it('a page with a next cursor and every item in range asks for the next page', () => {
    const cursors = fresh();
    applyPages(cursors, { data: { c0: page('merged', [item(1, HOUR), item(2, 2 * HOUR)], 'next-1') } });
    expect(cursors[0]).toMatchObject({ done: false, after: 'next-1', pages: 1 });
    expect(cursors[0].items.map((i) => i.number)).toEqual([1, 2]);
  });

  it('the first item updated before the stop time ends the read, and is not kept', () => {
    const cursors = fresh();
    applyPages(cursors, { data: { c0: page('merged', [item(1, HOUR), item(2, 31 * DAY)], 'next-1') } });
    expect(cursors[0]).toMatchObject({ done: true, pages: 1 });
    expect(cursors[0].items.map((i) => i.number)).toEqual([1]);
  });

  it('the 30 d boundary: an item updated exactly at the window start is read, one ms earlier is not', () => {
    const cursors = fresh();
    const atStart = { number: 1, createdAt: NOW - KEEP_MS - HOUR, endedAt: NOW - KEEP_MS, updatedAt: NOW - KEEP_MS };
    const before = { ...atStart, number: 2, endedAt: NOW - KEEP_MS - 1, updatedAt: NOW - KEEP_MS - 1 };
    applyPages(cursors, { data: { c0: page('merged', [atStart, before], 'next') } });
    expect(cursors[0].items.map((i) => i.number)).toEqual([1]);
    expect(cursors[0].done).toBe(true);
  });

  it('the last page ends the read', () => {
    const cursors = fresh();
    applyPages(cursors, { data: { c0: page('merged', [item(1, HOUR)], null) } });
    expect(cursors[0].done).toBe(true);
  });

  it('an error on a connection, a page with no nodes, or an item with no times fails that list only, with the reason (review r4)', () => {
    const failOf = (answer: Parameters<typeof applyPages>[1]) => {
      const cursors = fresh();
      applyPages(cursors, answer);
      return cursors[0];
    };
    expect(failOf({ data: { c0: null }, errors: [{ path: ['c0'], message: 'Something went wrong' }] }))
      .toMatchObject({ done: true, items: [], error: 'GitHub could not answer the merged pull requests of a/b: Something went wrong' });
    expect(failOf({ data: { c0: { pullRequests: null } } }).error).toBe('GitHub sent no page of the merged pull requests of a/b');
    expect(failOf({ data: { c0: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [{ number: 1, createdAt: 'x' }] } } } }).error)
      .toBe('GitHub sent an item of the merged pull requests of a/b without its number or times');
  });

  it('one list failing leaves the other lists of the same request read (review r4)', () => {
    const cursors = planEndedRead([{ repo: 'a/b', issuesEnabled: false }, { repo: 'c/d', issuesEnabled: false }], {}, NOW);
    applyPages(cursors, { data: { c0: null, c1: page('merged', [item(7, HOUR)], null) }, errors: [{ path: ['c0'], message: 'timed out' }] });
    expect(cursors.map((c) => [c.repo, c.done, c.error, c.items.length])).toEqual([
      ['a/b', true, 'GitHub could not answer the merged pull requests of a/b: timed out', 0], ['c/d', true, null, 1],
    ]);
    expect(listFailures(cursors)).toEqual(new Map([['a/b', 'GitHub could not answer the merged pull requests of a/b: timed out']]));
  });

  it('a connection past MAX_PAGES pages fails its list and says so, never a cut figure', () => {
    const cursors = fresh();
    cursors[0].pages = MAX_PAGES - 1;
    applyPages(cursors, { data: { c0: page('merged', [item(1, HOUR)], 'more') } });
    expect(cursors[0]).toMatchObject({ done: true, items: [] });
    expect(cursors[0].error).toContain(`run past ${MAX_PAGES * PAGE_SIZE} items`);
  });
});

describe('merging a read into the store', () => {
  const read = (store: TEndedStore, pages: IEndedItem[][], now = NOW) => {
    const cursors = planEndedRead([{ repo: 'A/B', issuesEnabled: false }], store, now);
    pages.forEach((items, i) => applyPages(cursors, { data: { c0: page('merged', items, i + 1 < pages.length ? `p${i + 1}` : null) } }));
    return mergeEnded(store, cursors, now, true);
  };

  it('a full read keeps what ended in the 30 days, with its newest update and when it was read', () => {
    const store = read({}, [[item(1, HOUR), item(2, 2 * DAY)], [item(3, 29 * DAY)]]);
    expect(store['a/b'].merged).toMatchObject({ newestUpdate: NOW - HOUR, fullReadAt: NOW });
    expect(store['a/b'].merged!.items.map((i) => i.number)).toEqual([1, 2, 3]);
    expect(store['a/b'].closed).toBeNull();
  });

  it('an incremental read adds what is new, and a pull request updated again replaces itself: no double count', () => {
    const first = read({}, [[item(1, 2 * HOUR), item(2, 3 * HOUR)]]);
    const later = NOW + HOUR;
    // Number 2 got a comment after its merge; number 3 merged since. The read stops at number 1 (older than the overlap).
    const cursors = planEndedRead([{ repo: 'a/b', issuesEnabled: false }], first, later);
    expect(cursors[0]).toMatchObject({ full: false, stopAt: NOW - 2 * HOUR - OVERLAP_MS });
    applyPages(cursors, { data: { c0: page('merged', [
      { number: 3, createdAt: NOW, endedAt: NOW + 30 * 60_000, updatedAt: NOW + 30 * 60_000 },
      { ...item(2, 3 * HOUR), updatedAt: NOW + 10 * 60_000 },
      { ...item(1, 2 * HOUR), updatedAt: NOW - 3 * HOUR },
    ], 'more') } });
    const next = mergeEnded(first, cursors, later, true);
    expect(next['a/b'].merged!.items.map((i) => i.number).sort()).toEqual([1, 2, 3]);
    expect(next['a/b'].merged).toMatchObject({ newestUpdate: NOW + 30 * 60_000, fullReadAt: NOW });
    expect(endedOf(next, 'A/B')!.merged).toHaveLength(3);
  });

  it('an item that ended more than 30 days ago is dropped, in an incremental read too; a repository not read is dropped', () => {
    const first = read({}, [[item(1, 30 * DAY - HOUR), item(2, HOUR)]]);
    const cursors = planEndedRead([{ repo: 'a/b', issuesEnabled: false }], first, NOW + 2 * HOUR);
    expect(cursors[0].full).toBe(false);
    applyPages(cursors, { data: { c0: page('merged', [], null) } });
    expect(mergeEnded(first, cursors, NOW + 2 * HOUR, true)['a/b'].merged!.items.map((i) => i.number)).toEqual([2]);
    expect(mergeEnded({ ...first, 'x/y': first['a/b'] }, [], NOW, true)).toEqual({});
  });

  it('a list that failed keeps what was held for it, and the lists that finished are kept (review r4)', () => {
    const held = read({}, [[item(1, HOUR)]]);
    const cursors = planEndedRead([{ repo: 'a/b', issuesEnabled: true }], held, NOW + HOUR);
    // merged fails; closed (first read of it) finishes.
    applyPages(cursors, { data: { c0: null, c1: page('closed', [item(9, HOUR)], null) }, errors: [{ path: ['c0'], message: 'timed out' }] });
    const next = mergeEnded(held, cursors, NOW + HOUR, true);
    expect(next['a/b'].merged).toEqual(held['a/b'].merged);
    expect(next['a/b'].closed!.items.map((i) => i.number)).toEqual([9]);
  });

  it('a request that failed mid-read keeps the lists that finished, and the repositories it did not reach (review r4)', () => {
    const other = read({}, [[item(5, HOUR)]]);
    const cursors = planEndedRead([{ repo: 'a/b', issuesEnabled: false }, { repo: 'c/d', issuesEnabled: false }], {}, NOW);
    applyPages(cursors.slice(0, 1), { data: { c0: page('merged', [item(1, HOUR)], null) } });
    // c/d's list never finished: the request for it failed.
    const kept = mergeEnded({ 'x/y': other['a/b'] }, cursors, NOW, false);
    expect(Object.keys(kept).sort()).toEqual(['a/b', 'c/d', 'x/y']);
    expect(kept['a/b'].merged).toMatchObject({ fullReadAt: NOW, items: [{ number: 1 }] });
    expect(kept['c/d'].merged).toBeNull();
    expect(endedOf(kept, 'c/d')).toBeNull();
    // The retry reads a/b only past its newest update, and c/d whole.
    expect(planEndedRead([{ repo: 'a/b', issuesEnabled: false }, { repo: 'c/d', issuesEnabled: false }], kept, NOW + 60_000).map((c) => c.full)).toEqual([false, true]);
  });

  it('a store read back from the cache file keeps only what has the right shape; anything else is empty', () => {
    const store = read({}, [[item(1, HOUR)]]);
    expect(storeFrom(JSON.parse(JSON.stringify(store)))).toEqual(store);
    expect(storeFrom({ 'a/b': { merged: { items: [{ number: 'x' }], newestUpdate: null, fullReadAt: 1 }, closed: null } })).toEqual({});
    expect(storeFrom(null)).toEqual({});
  });
});
