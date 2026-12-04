import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TranscriptsUnreadableError } from '@/lib/transcript-source';
import type { IFacetEntry } from '@/types/stats';

// later_facets_error_render (from #177 r1): a facets read the agent side cannot make is served as the read-failed 503
// with its code, the body the timeline routes serve (#176), never as Next's bare 500 that names no reason.

const parse = vi.hoisted(() => ({ next: null as null | (() => Promise<IFacetEntry[]>), calls: 0 }));

vi.mock('@/lib/stats/facets-parser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/stats/facets-parser')>();
  return {
    ...actual,
    parseAllFacets: vi.fn(async () => {
      parse.calls += 1;
      return parse.next ? parse.next() : [];
    }),
  };
});

const facet = (sessionId: string): IFacetEntry => ({
  sessionId, outcome: 'achieved', sessionType: 'single', goalCategories: { debugging: 1 }, satisfaction: {}, helpfulness: '', summary: '',
});

const call = async (period = '30d') => {
  const { default: handler } = await import('@/pages/api/stats/facets');
  const out = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { out.status = code; return this; },
    json(payload: unknown) { out.body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', query: { period } } as unknown as NextApiRequest, res);
  return out;
};

describe('GET /api/stats/facets', () => {
  beforeEach(() => {
    vi.resetModules();
    parse.next = null;
    parse.calls = 0;
  });

  it('serves the facets and their distributions', async () => {
    parse.next = async () => [facet('s-1')];
    const out = await call();
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ totalFacets: 1, categoryDistribution: { debugging: 1 } });
  });

  it('serves a facet that cannot be read as the read-failed 503 with its code', async () => {
    parse.next = async () => { throw new TranscriptsUnreadableError('ERUNNERDOWN', 1, 3); };
    expect(await call()).toEqual({ status: 503, body: { error: 'read-failed', code: 'ERUNNERDOWN' } });
  });

  it('serves a listing the side refused with the listing\'s code, and an error with no code as unreadable', async () => {
    parse.next = async () => { throw Object.assign(new Error('refused'), { code: 'EACCES' }); };
    expect(await call()).toEqual({ status: 503, body: { error: 'read-failed', code: 'EACCES' } });
    vi.resetModules();
    parse.next = async () => { throw new Error('no code'); };
    expect(await call('7d')).toEqual({ status: 503, body: { error: 'read-failed', code: 'unreadable' } });
  });

  it('caches a success for its period: the next request is served without a read', async () => {
    parse.next = async () => [facet('s-1')];
    expect((await call('7d')).status).toBe(200);
    parse.next = async () => { throw new TranscriptsUnreadableError('EIO', 1, 1); };
    expect(await call('7d')).toMatchObject({ status: 200, body: { totalFacets: 1 } });
    expect(parse.calls).toBe(1);
  });

  it('caches no failure: the next request reads again and serves the facets', async () => {
    parse.next = async () => { throw new TranscriptsUnreadableError('EIO', 1, 1); };
    expect((await call('today')).status).toBe(503);
    parse.next = async () => [facet('s-2')];
    const out = await call('today');
    expect(out.status).toBe(200);
    expect(parse.calls).toBe(2);
  });
});
