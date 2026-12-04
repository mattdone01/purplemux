import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import {
  FACETS_EMPTY_KEY, FACETS_FAILURE_LABEL_KEYS, FACETS_READ_FAILED_KEY, facetsFace, loadFacets, readFacetsAnswer,
} from '@/lib/stats/facets-read';
import type { IFacetsResponse } from '@/types/stats';

// later_facets_error_render (from #177 r1): the stats page reads the facets route's answer as facets, or as a failure
// whose reason comes from the read-failure label map (#176), never the served code and never a hidden section.

vi.mock('next/router', () => ({ useRouter: () => ({ query: {}, isReady: true, replace: vi.fn() }) }));

const ROOT = path.resolve(__dirname, '../../..');

const FACETS: IFacetsResponse = { facets: [], categoryDistribution: { debugging: 2 }, outcomeDistribution: { success: 1 }, totalFacets: 2 };
const EMPTY: IFacetsResponse = { facets: [], categoryDistribution: {}, outcomeDistribution: {}, totalFacets: 0 };

const answer = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => (body instanceof Error ? Promise.reject(body) : body),
});

describe('readFacetsAnswer', () => {
  it('reads a 200 with a facets body as the facets', async () => {
    expect(await readFacetsAnswer(answer(200, FACETS))).toEqual({ kind: 'facets', body: FACETS });
  });

  it('reads the read-failed 503 as its reason through the label map', async () => {
    const reasonOf = async (code: string) => readFacetsAnswer(answer(503, { error: 'read-failed', code }));
    expect(await reasonOf('ERUNNERDOWN')).toEqual({ kind: 'failed', reason: 'runner' });
    expect(await reasonOf('ENOAGENTSIDE')).toEqual({ kind: 'failed', reason: 'runner' });
    expect(await reasonOf('ETIMEDOUT')).toEqual({ kind: 'failed', reason: 'timeout' });
    expect(await reasonOf('EACCES')).toEqual({ kind: 'failed', reason: 'access' });
  });

  it('reads an unmapped code, a prototype name, a generic 5xx or 4xx, a body that does not parse and a 200 that is no facets as unknown', async () => {
    const unknown = { kind: 'failed', reason: 'unknown' };
    expect(await readFacetsAnswer(answer(503, { error: 'read-failed', code: 'EIO' }))).toEqual(unknown);
    expect(await readFacetsAnswer(answer(503, { error: 'read-failed', code: 'toString' }))).toEqual(unknown);
    expect(await readFacetsAnswer(answer(500, { error: 'Internal Server Error' }))).toEqual(unknown);
    expect(await readFacetsAnswer(answer(503, { error: 'busy', code: 'EACCES' }))).toEqual(unknown);
    expect(await readFacetsAnswer(answer(404, { error: 'not-found' }))).toEqual(unknown);
    expect(await readFacetsAnswer(answer(502, new SyntaxError('Unexpected token <')))).toEqual(unknown);
    expect(await readFacetsAnswer(answer(200, { facets: [] }))).toEqual(unknown);
    expect(await readFacetsAnswer(answer(200, null))).toEqual(unknown);
  });
});

describe('loadFacets', () => {
  it('fetches the route with the signal and reads the answer', async () => {
    const fetchImpl = vi.fn(async () => answer(503, { error: 'read-failed', code: 'ERUNNERLOST' }));
    const controller = new AbortController();
    expect(await loadFacets(fetchImpl, '/api/stats/facets?period=7d', controller.signal)).toEqual({ kind: 'failed', reason: 'runner' });
    expect(fetchImpl).toHaveBeenCalledWith('/api/stats/facets?period=7d', { signal: controller.signal });
  });

  it('reads a fetch that throws (no server) as unknown, and an aborted load as nothing', async () => {
    const controller = new AbortController();
    expect(await loadFacets(async () => { throw new TypeError('Failed to fetch'); }, '/x', controller.signal)).toEqual({ kind: 'failed', reason: 'unknown' });
    controller.abort();
    expect(await loadFacets(async () => { throw new DOMException('aborted', 'AbortError'); }, '/x', controller.signal)).toBeNull();
    expect(await loadFacets(async () => answer(200, FACETS), '/x', controller.signal)).toBeNull();
  });
});

describe('facetsFace', () => {
  it('names one state for each input: loading, failure, empty, data, and none before any answer', () => {
    expect(facetsFace(true, 'runner', FACETS)).toEqual({ kind: 'loading' });
    expect(facetsFace(false, 'timeout', FACETS)).toEqual({ kind: 'failure', reason: 'timeout' });
    expect(facetsFace(false, null, EMPTY)).toEqual({ kind: 'empty' });
    expect(facetsFace(false, null, { ...EMPTY, categoryDistribution: { debugging: 0 }, totalFacets: 1 })).toEqual({ kind: 'empty' });
    expect(facetsFace(false, null, FACETS)).toEqual({ kind: 'data', facets: FACETS });
    expect(facetsFace(false, null, null)).toEqual({ kind: 'none' });
  });
});

describe('the facets failure words', () => {
  it('every reason has a label, never a code, and the sentence, labels and empty line are in all 11 locales', () => {
    const keys = [FACETS_READ_FAILED_KEY, FACETS_EMPTY_KEY, ...Object.values(FACETS_FAILURE_LABEL_KEYS)];
    expect(Object.keys(FACETS_FAILURE_LABEL_KEYS).sort()).toEqual(['access', 'runner', 'timeout', 'unknown']);
    const locales = fs.readdirSync(path.join(ROOT, 'messages'));
    expect(locales).toHaveLength(11);
    for (const locale of locales) {
      const strings = JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', locale, 'stats.json'), 'utf8')) as Record<string, string>;
      for (const key of keys) {
        expect(typeof strings[key] === 'string' && strings[key].trim() !== '', `${locale}: ${key}`).toBe(true);
        expect(strings[key], `${locale}: ${key}`).not.toMatch(/\bE[A-Z]{3,}\b|read-failed/);
      }
    }
  });
});

describe('the stats reducer and the facets', () => {
  it('a facets start shows loading and drops a standing failure; a failure keeps its reason and ends loading', async () => {
    const { statsReducer, initialStatsState } = await import('@/hooks/use-stats');
    const failed = statsReducer({ ...initialStatsState, facetsLoading: false }, { type: 'FACETS_ERR', reason: 'access' });
    expect(failed).toMatchObject({ facetsLoading: false, facetsError: 'access' });
    const again = statsReducer(failed, { type: 'FACETS_START' });
    expect(again).toMatchObject({ facetsLoading: true, facetsError: null });
    expect(statsReducer(again, { type: 'FACETS_OK', data: FACETS })).toMatchObject({ facetsLoading: false, facetsError: null, facets: FACETS });
  });

  it('an answer gives its action: the facets, or the failure\'s reason', async () => {
    const { facetsActionOf } = await import('@/hooks/use-stats');
    expect(facetsActionOf({ kind: 'facets', body: FACETS })).toEqual({ type: 'FACETS_OK', data: FACETS });
    expect(facetsActionOf({ kind: 'failed', reason: 'timeout' })).toEqual({ type: 'FACETS_ERR', reason: 'timeout' });
  });

  it('a facets start leaves every other section as it was', async () => {
    const { statsReducer, initialStatsState } = await import('@/hooks/use-stats');
    const settled = { ...initialStatsState, sessionsLoading: false, historyLoading: false, sessionsError: 'x' };
    const next = statsReducer(settled, { type: 'FACETS_START' });
    expect({ ...next, facetsLoading: settled.facetsLoading, facetsError: settled.facetsError }).toEqual(settled);
  });
});
