import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import FacetsFailure from '@/components/features/stats/facets-failure';
import SessionSection from '@/components/features/stats/session-section';
import type { TReadFailureReason } from '@/lib/timeline-read-failure';
import type { IFacetsResponse, ISessionsResponse } from '@/types/stats';
import stats from '../../../messages/en/stats.json';
import common from '../../../messages/en/common.json';

// later_facets_error_render (from #177 r1): the session section shows a facets read that failed as a sentence, its
// reason from the label map and Retry, never a hidden section; every facets state has its own face.

const SESSIONS: ISessionsResponse = { sessions: [], averageDurationMs: 0, longestSession: null, totalSessions: 0 };
const FACETS: IFacetsResponse = { facets: [], categoryDistribution: { debugging: 2 }, outcomeDistribution: { success: 1 }, totalFacets: 2 };
const EMPTY: IFacetsResponse = { facets: [], categoryDistribution: {}, outcomeDistribution: {}, totalFacets: 0 };

const render = (props: { facets: IFacetsResponse | null; facetsLoading: boolean; facetsError: TReadFailureReason | null }) => renderToStaticMarkup(
  <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ stats, common }}>
    <SessionSection sessions={SESSIONS} history={null} historyLoading={false} totalToolCalls={0} onRetryFacets={() => {}} {...props} />
  </NextIntlClientProvider>,
);

const REASON_WORDS: Record<TReadFailureReason, string> = {
  runner: stats.facetsReadFailureRunner,
  timeout: stats.facetsReadFailureTimeout,
  access: stats.facetsReadFailureAccess,
  unknown: stats.facetsReadFailureUnknown,
};

describe('the session section\'s facets', () => {
  it.each(Object.entries(REASON_WORDS) as Array<[TReadFailureReason, string]>)(
    'a failed read (%s) shows the sentence, its reason and Retry, and no chart',
    (reason, words) => {
      const html = render({ facets: null, facetsLoading: false, facetsError: reason });
      expect(html).toContain('data-testid="facets-failure"');
      expect(html).toContain(stats.facetsReadFailed);
      expect(html).toContain(`data-testid="facets-failure-reason">${words.replace(/'/g, '&#x27;')}</p>`);
      expect(html).toMatch(new RegExp(`<button[^>]*>.*${common.retry}</button>`));
      expect(html).not.toContain(stats.categoryDistribution);
      expect(html).not.toMatch(/\bE[A-Z]{3,}\b|read-failed/);
    },
  );

  it('a failure stands over facets kept from before: the old cards are not shown as current', () => {
    const html = render({ facets: FACETS, facetsLoading: false, facetsError: 'runner' });
    expect(html).toContain('data-testid="facets-failure"');
    expect(html).not.toContain(stats.categoryDistribution);
  });

  it('loading shows the skeleton, with no failure and no chart', () => {
    const html = render({ facets: null, facetsLoading: true, facetsError: null });
    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('data-testid="facets-failure"');
    expect(html).not.toContain(stats.categoryDistribution);
  });

  it('a period with no facets says so, never an empty space', () => {
    const html = render({ facets: EMPTY, facetsLoading: false, facetsError: null });
    expect(html).toContain(`data-testid="facets-empty"`);
    expect(html).toContain(stats.facetsEmpty);
    expect(html).not.toContain('data-testid="facets-failure"');
  });

  it('a period with facets but nothing to chart says that, never "no facets"', () => {
    const html = render({ facets: { ...EMPTY, categoryDistribution: { debugging: 0 }, totalFacets: 3 }, facetsLoading: false, facetsError: null });
    expect(html).toContain(`data-testid="facets-uncharted"`);
    expect(html).toContain(stats.facetsNothingToChart);
    expect(html).not.toContain(stats.facetsEmpty);
    expect(html).not.toContain(stats.categoryDistribution);
  });

  it('before any answer (no facets, no failure, not loading) the facets part shows nothing', () => {
    const html = render({ facets: null, facetsLoading: false, facetsError: null });
    for (const mark of ['data-testid="facets-failure"', 'data-testid="facets-empty"', 'data-testid="facets-uncharted"', 'data-slot="skeleton"', stats.categoryDistribution]) {
      expect(html).not.toContain(mark);
    }
  });

  it('facets show their cards', () => {
    const html = render({ facets: FACETS, facetsLoading: false, facetsError: null });
    expect(html).toContain(stats.categoryDistribution);
    expect(html).toContain(stats.goalAchievement);
    expect(html).not.toContain('data-testid="facets-failure"');
    expect(html).not.toContain('data-testid="facets-empty"');
  });
});

/** The elements of a tree, depth first. */
const elements = (node: ReactNode): ReactElement[] => {
  if (!isValidElement(node)) return [];
  const children = (node.props as { children?: ReactNode }).children;
  return [node, ...Children.toArray(children).flatMap(elements)];
};

describe('FacetsFailure', () => {
  it('Retry calls onRetry', () => {
    const onRetry = vi.fn();
    const tree = FacetsFailure({ message: 'm', reason: 'r', retryLabel: 'Retry', onRetry });
    const button = elements(tree).find((el) => typeof (el.props as { onClick?: unknown }).onClick === 'function');
    (button!.props as { onClick: () => void }).onClick();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
