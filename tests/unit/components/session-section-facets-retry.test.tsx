import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';
import SessionSection from '@/components/features/stats/session-section';
import type { ISessionsResponse } from '@/types/stats';
import stats from '../../../messages/en/stats.json';
import common from '../../../messages/en/common.json';

// later_facets_error_render, #184 r1 (2a): the session section hands its onRetryFacets to the failure face unchanged.
// FacetsFailure is stubbed so that the test holds the exact onRetry it got.

const seen = vi.hoisted(() => ({ props: [] as Array<{ onRetry: () => void; message: string; reason: string }> }));

vi.mock('@/components/features/stats/facets-failure', () => ({
  default: (props: { onRetry: () => void; message: string; reason: string }) => {
    seen.props.push(props);
    return null;
  },
}));

const SESSIONS: ISessionsResponse = { sessions: [], averageDurationMs: 0, longestSession: null, totalSessions: 0 };

describe('the session section and the facets Retry', () => {
  it('passes onRetryFacets to the failure face as its onRetry, with the sentence and the reason words', () => {
    const onRetryFacets = vi.fn();
    renderToStaticMarkup(
      <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ stats, common }}>
        <SessionSection sessions={SESSIONS} facets={null} history={null} facetsLoading={false} facetsError="access"
          onRetryFacets={onRetryFacets} historyLoading={false} totalToolCalls={0} />
      </NextIntlClientProvider>,
    );
    expect(seen.props).toHaveLength(1);
    expect(seen.props[0].onRetry).toBe(onRetryFacets);
    expect(seen.props[0].message).toBe(stats.facetsReadFailed);
    expect(seen.props[0].reason).toBe(stats.facetsReadFailureAccess);
    seen.props[0].onRetry();
    expect(onRetryFacets).toHaveBeenCalledTimes(1);
  });
});
