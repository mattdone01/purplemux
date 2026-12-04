import fs from 'fs';
import path from 'path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import LoadOlderFailure from '@/components/features/timeline/load-older-failure';

// later_timeline_empty_on_error, PR1: an older page that could not be read shows the sentence, the reason from the
// label map and Retry, in place of "Load earlier messages"; the page above stays as it was.

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('LoadOlderFailure', () => {
  it('shows the sentence, the reason and a Retry button', () => {
    const html = renderToStaticMarkup(createElement(LoadOlderFailure, {
      message: 'Earlier messages could not be read.', reason: 'The agent runner is not connected.', retryLabel: 'Retry', onRetry: () => {},
    }));
    expect(html).toContain('data-testid="load-older-failure"');
    expect(html).toContain('Earlier messages could not be read.');
    expect(html).toContain('data-testid="load-older-failure-reason">The agent runner is not connected.</span>');
    expect(html).toMatch(/<button[^>]*>.*Retry<\/button>/);
  });
});

describe('the timeline wiring (source pins)', () => {
  it('loadMore returns the failure before it touches the page state: hasMore and the cursor stay for Retry', () => {
    const hook = read('src/hooks/use-timeline.ts');
    const body = hook.slice(hook.indexOf('const loadMore = useCallback('), hook.indexOf('const handleError = useCallback('));
    expect(body).toContain('answer = await readLoadOlderAnswer(');
    expect(body).toContain("answer = { kind: 'failed', reason: 'unknown' };");
    const failed = body.indexOf("if (answer.kind === 'failed') return answer.reason;");
    expect(failed).toBeGreaterThan(0);
    for (const write of ['setEntries(', 'startByteOffsetRef.current =', 'setHasMore(']) {
      expect(body.indexOf(write, body.indexOf('answer = await readLoadOlderAnswer('))).toBeGreaterThan(failed);
    }
  });

  it('the view shows the failure with Retry, stops the scroll trigger while it stands, and keys it to the loader', () => {
    const view = read('src/components/features/timeline/timeline-view.tsx');
    expect(view).toContain('onLoadMore: () => Promise<TReadFailureReason | null>;');
    const trigger = view.slice(view.indexOf('const triggerLoadMore = useCallback('), view.indexOf('const retryLoadOlder = useCallback('));
    expect(trigger).toContain('if (loadOlderFailure) return;');
    const retry = view.slice(view.indexOf('const retryLoadOlder = useCallback('), view.indexOf('useLayoutEffect(', view.indexOf('const retryLoadOlder = useCallback(')));
    expect(retry).toContain('startLoadMore();');
    expect(retry).not.toContain('if (loadOlderFailure)');
    expect(view).toContain('const loadOlderFailure = failedLoad !== null && failedLoad.loader === onLoadMore ? failedLoad.reason : null;');
    expect(view).toContain('reason={t(READ_FAILURE_LABEL_KEYS[loadOlderFailure])}');
    expect(view).toContain('onRetry={retryLoadOlder}');
  });
});
