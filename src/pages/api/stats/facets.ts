import type { NextApiRequest, NextApiResponse } from 'next';
import { parseAllFacets, aggregateFacets } from '@/lib/stats/facets-parser';
import { parsePeriod } from '@/lib/stats/period-filter';
import { getCached, setCached } from '@/lib/stats/cache';
import { createLogger } from '@/lib/logger';
import { READ_FAILED, type IReadFailedBody } from '@/lib/timeline-read-failure';
import { failureCode } from '@/lib/transcript-source';
import type { IFacetEntry, IFacetsResponse } from '@/types/stats';

const log = createLogger('stats');

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  const period = parsePeriod(req.query.period as string | undefined);
  const cacheKey = `stats:facets:${period}`;

  const cached = getCached<IFacetsResponse>(cacheKey);
  if (cached) return res.status(200).json(cached);

  // A listing, a stat or a read the agent side cannot make is the read-failed 503 with its code, the body the timeline
  // routes serve (#176): the page shows the reason and Retry, never a section with no facets (later_facets_error_render).
  let facets: IFacetEntry[];
  try {
    facets = await parseAllFacets(period);
  } catch (error) {
    const body: IReadFailedBody = { error: READ_FAILED, code: failureCode(error) };
    log.warn({ period, code: body.code }, 'facets could not be read');
    return res.status(503).json(body);
  }
  const { categoryDistribution, outcomeDistribution } = aggregateFacets(facets);

  const response: IFacetsResponse = {
    facets,
    categoryDistribution,
    outcomeDistribution,
    totalFacets: facets.length,
  };

  setCached(cacheKey, response);
  return res.status(200).json(response);
};

export default handler;
