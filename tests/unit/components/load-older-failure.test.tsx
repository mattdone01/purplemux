import fs from 'fs';
import path from 'path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import LoadOlderFailure from '@/components/features/timeline/load-older-failure';
import { loadOlderFace, nextFailedLoad, standingLoadFailure } from '@/lib/timeline-load-older';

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

describe('the failure an older page leaves, and what the top shows (#176 r1 (2))', () => {
  const loader = () => Promise.resolve(null);
  const otherLoader = () => Promise.resolve(null);

  it('a failed read leaves its failure with its loader; a page leaves none', () => {
    expect(nextFailedLoad('runner', loader)).toEqual({ reason: 'runner', loader });
    expect(nextFailedLoad('unknown', loader)).toEqual({ reason: 'unknown', loader });
    expect(nextFailedLoad(null, loader)).toBeNull();
  });

  it('the failure stands for its own loader only: another session (a new loader) starts with none', () => {
    const failed = nextFailedLoad('timeout', loader);
    expect(standingLoadFailure(failed, loader)).toBe('timeout');
    expect(standingLoadFailure(failed, otherLoader)).toBeNull();
    expect(standingLoadFailure(null, loader)).toBeNull();
  });

  it('a standing failure shows its reason and Retry in place of the button; a read in progress shows the loading rows', () => {
    expect(loadOlderFace(true, false, 'runner')).toEqual({ kind: 'failure', reason: 'runner' });
    expect(loadOlderFace(true, false, null)).toEqual({ kind: 'button' });
    expect(loadOlderFace(true, true, 'runner')).toEqual({ kind: 'loading' });
    expect(loadOlderFace(false, true, null)).toEqual({ kind: 'loading' });
    expect(loadOlderFace(false, false, 'runner')).toEqual({ kind: 'none' });
    expect(loadOlderFace(false, false, null)).toEqual({ kind: 'none' });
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
    // the view keeps the failure, and shows what the top shows, only through the tested functions (#176 r1 (2))
    expect(view).toContain('const loadOlderFailure = standingLoadFailure(failedLoad, onLoadMore);');
    expect(view).toContain('const olderFace = loadOlderFace(hasMore, isLoadingMore, loadOlderFailure);');
    const store = view.slice(view.indexOf('onLoadMore().then((reason) => {'), view.indexOf('}).finally(', view.indexOf('onLoadMore().then((reason) => {')));
    expect(store).toContain('setFailedLoad(nextFailedLoad(reason, onLoadMore));');
    expect(view.match(/setFailedLoad\(/g)).toHaveLength(2);
    expect(view).toContain('setFailedLoad(null);\n    startLoadMore();');
    const failure = view.indexOf("{olderFace.kind === 'failure' && (\n            <LoadOlderFailure");
    expect(failure).toBeGreaterThan(0);
    const face = view.slice(failure, view.indexOf('/>', failure));
    expect(face).toContain('reason={t(READ_FAILURE_LABEL_KEYS[olderFace.reason])}');
    expect(face).toContain('onRetry={retryLoadOlder}');
    expect(view).toContain("{olderFace.kind === 'button' && (");
    expect(view).toContain("{olderFace.kind === 'loading' && (");
    expect(view).not.toMatch(/\{hasMore && !isLoadingMore/);
  });
});
