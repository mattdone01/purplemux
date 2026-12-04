// later_facets_error_render (from #177 r1): the stats page reads the facets route's answer. A read the agent side could
// not make is served as the read-failed 503 (#176); the page shows its sentence, the reason from the read-failure label
// map and Retry. A hidden section would show a failed read as "no facets". The reason vocabulary (the code to a
// reason) stays in timeline-read-failure.ts; this module owns the facets face and its words.

import { isReadFailedBody, readFailureReason, type IFetchAnswer, type TReadFailureReason } from '@/lib/timeline-read-failure';
import type { IFacetsResponse } from '@/types/stats';

/** The stats.json key of the sentence over a failed facets read. */
export const FACETS_READ_FAILED_KEY = 'facetsReadFailed';
/** The stats.json key of the line for a period with no facets. */
export const FACETS_EMPTY_KEY = 'facetsEmpty';
/** The stats.json key of the line for a period whose facets have no category or outcome count to chart. */
export const FACETS_UNCHARTED_KEY = 'facetsNothingToChart';

/** The stats.json key of each reason: the words under the sentence, never the served code. */
export const FACETS_FAILURE_LABEL_KEYS: Readonly<Record<TReadFailureReason, string>> = {
  runner: 'facetsReadFailureRunner',
  timeout: 'facetsReadFailureTimeout',
  access: 'facetsReadFailureAccess',
  unknown: 'facetsReadFailureUnknown',
};

export type TFacetsAnswer = { kind: 'facets'; body: IFacetsResponse } | { kind: 'failed'; reason: TReadFailureReason };

const isCountMap = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether a 200 body is the facets route's body (own fields, the shapes the face reads). */
const isFacetsBody = (body: unknown): body is IFacetsResponse =>
  typeof body === 'object' && body !== null
  && Object.hasOwn(body, 'facets') && Array.isArray((body as IFacetsResponse).facets)
  && Object.hasOwn(body, 'categoryDistribution') && isCountMap((body as IFacetsResponse).categoryDistribution)
  && Object.hasOwn(body, 'outcomeDistribution') && isCountMap((body as IFacetsResponse).outcomeDistribution)
  && Object.hasOwn(body, 'totalFacets') && typeof (body as IFacetsResponse).totalFacets === 'number';

/**
 * The facets, or a failure with its reason: the read-failed 503 gives the reason of its code; any other answer that is
 * not the facets (a generic 4xx or 5xx, a body that does not parse, a 200 of another shape) is a read error of unknown
 * reason, with Retry.
 */
export const readFacetsAnswer = async (res: IFetchAnswer): Promise<TFacetsAnswer> => {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'failed', reason: 'unknown' };
  }
  if (res.ok) return isFacetsBody(body) ? { kind: 'facets', body } : { kind: 'failed', reason: 'unknown' };
  return { kind: 'failed', reason: isReadFailedBody(body) ? readFailureReason(body.code) : 'unknown' };
};

/** The fetch the loader calls: the browser's, or a test's. */
export type TFacetsFetch = (url: string, init: { signal: AbortSignal }) => Promise<IFetchAnswer>;

/** One load of the facets: its answer, or null once `signal` aborted (a newer load or the page went). */
export const loadFacets = async (fetchImpl: TFacetsFetch, url: string, signal: AbortSignal): Promise<TFacetsAnswer | null> => {
  let answer: TFacetsAnswer;
  try {
    answer = await readFacetsAnswer(await fetchImpl(url, { signal }));
  } catch {
    answer = { kind: 'failed', reason: 'unknown' };
  }
  return signal.aborted ? null : answer;
};

export type TFacetsFace =
  | { kind: 'loading' }
  | { kind: 'failure'; reason: TReadFailureReason }
  | { kind: 'empty' }
  | { kind: 'uncharted' }
  | { kind: 'data'; facets: IFacetsResponse }
  | { kind: 'none' };

const anyCount = (counts: Record<string, number>): boolean => Object.values(counts).some((value) => value > 0);

/**
 * What the facets part of the session section shows. A failure stands over facets kept from an earlier load: they are
 * not shown as current. A period with no facets (totalFacets 0) says so; a period with facets but no category or
 * outcome count above zero says that there is nothing to chart. Neither is a hidden section.
 */
export const facetsFace = (loading: boolean, failure: TReadFailureReason | null, facets: IFacetsResponse | null): TFacetsFace => {
  if (loading) return { kind: 'loading' };
  if (failure) return { kind: 'failure', reason: failure };
  if (!facets) return { kind: 'none' };
  if (facets.totalFacets === 0) return { kind: 'empty' };
  if (!anyCount(facets.categoryDistribution) && !anyCount(facets.outcomeDistribution)) return { kind: 'uncharted' };
  return { kind: 'data', facets };
};
