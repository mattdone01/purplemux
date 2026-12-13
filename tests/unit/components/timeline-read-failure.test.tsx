import fs from 'fs';
import path from 'path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TimelineReadFailedBanner, TimelineReadFailedState } from '@/components/features/timeline/timeline-read-failure';
import { READ_FAILED, liveReadFailureFace, timelineReadFailure } from '@/lib/timeline-read-failure';

// later_timeline_empty_on_error, PR2 (the client): a live read that failed (`timeline:error` with code 'read-failed'
// and the read's code) shows the sentence, the reason from the label map and Retry. With no entries held it takes the
// place of the skeleton and of the empty timeline; with entries held they stay, and a banner says the read failed.

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
/** The text of `source` from `from` to the first `to` after it. */
const slice = (source: string, from: string, to: string): string => {
  const start = source.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return source.slice(start, end);
};

const props = { message: 'The timeline could not be read.', reason: 'The agent runner is not connected.', retryLabel: 'Retry', onRetry: () => {} };

describe('timelineReadFailure: the reason of a live timeline error', () => {
  it('read-failed gives the reason of its read code; with no code or an unmapped one, unknown', () => {
    expect(timelineReadFailure({ code: READ_FAILED, message: 'x', readCode: 'ERUNNERDOWN' })).toBe('runner');
    expect(timelineReadFailure({ code: READ_FAILED, message: 'x', readCode: 'ETIMEDOUT' })).toBe('timeout');
    expect(timelineReadFailure({ code: READ_FAILED, message: 'x', readCode: 'EACCES' })).toBe('access');
    expect(timelineReadFailure({ code: READ_FAILED, message: 'x', readCode: 'EIO' })).toBe('unknown');
    expect(timelineReadFailure({ code: READ_FAILED, message: 'x', readCode: 'constructor' })).toBe('unknown');
    expect(timelineReadFailure({ code: READ_FAILED, message: 'x' })).toBe('unknown');
  });

  it('any other timeline error is not a read failure', () => {
    for (const code of ['forbidden-path', 'max-watchers', 'watcher-failed', 'parse-error', 'not-installed', 'ERUNNERDOWN']) {
      expect(timelineReadFailure({ code, message: 'x', readCode: 'ERUNNERDOWN' })).toBeNull();
    }
  });

  it('the sentence is in all 11 locales', () => {
    const locales = fs.readdirSync(path.join(ROOT, 'messages'));
    expect(locales).toHaveLength(11);
    for (const locale of locales) {
      const strings = JSON.parse(read(`messages/${locale}/timeline.json`)) as Record<string, unknown>;
      expect(typeof strings.timelineReadFailed === 'string' && strings.timelineReadFailed.trim() !== '', locale).toBe(true);
    }
  });
});

describe('liveReadFailureFace: where a live read failure shows', () => {
  it('no failure, nothing; no entries held, the state in place of the timeline, whatever the connection', () => {
    expect(liveReadFailureFace(null, false, false)).toEqual({ kind: 'none' });
    expect(liveReadFailureFace(null, true, false)).toEqual({ kind: 'none' });
    expect(liveReadFailureFace('runner', false, false)).toEqual({ kind: 'state', reason: 'runner' });
    expect(liveReadFailureFace('unknown', false, true)).toEqual({ kind: 'state', reason: 'unknown' });
  });

  it('entries held: they stay, with the banner, except while a connection banner shows', () => {
    expect(liveReadFailureFace('timeout', true, false)).toEqual({ kind: 'banner', reason: 'timeout' });
    expect(liveReadFailureFace('timeout', true, true)).toEqual({ kind: 'none' });
  });
});

describe('the read-failed faces', () => {
  it('the state (no entries held) shows the sentence, the reason and a Retry button', () => {
    const html = renderToStaticMarkup(createElement(TimelineReadFailedState, props));
    expect(html).toContain('data-testid="timeline-read-failed"');
    expect(html).toContain('The timeline could not be read.');
    expect(html).toContain('data-testid="timeline-read-failed-reason">The agent runner is not connected.</p>');
    expect(html).toMatch(/<button[^>]*>.*Retry<\/button>/);
  });

  it('the banner (entries held) shows the sentence, the reason and a Retry button', () => {
    const html = renderToStaticMarkup(createElement(TimelineReadFailedBanner, props));
    expect(html).toContain('data-testid="timeline-read-failed-banner"');
    expect(html).toContain('The timeline could not be read.');
    expect(html).toContain('data-testid="timeline-read-failed-reason">The agent runner is not connected.</span>');
    expect(html).toMatch(/<button[^>]*>Retry<\/button>/);
  });
});

describe('the client wiring (source pins)', () => {
  it('the socket hook passes the read code on with the error', () => {
    const socket = read('src/hooks/use-timeline-websocket.ts');
    expect(socket).toContain("callbacksRef.current.onError?.({ code: msg.code, message: msg.message, readCode: msg.readCode });");
  });

  it('the timeline hook keeps the reason, and an init, Retry or another tab clears it; the entries stay', () => {
    const hook = read('src/hooks/use-timeline.ts');
    const onError = slice(hook, 'const handleError = useCallback(', '}, []);');
    expect(onError).toContain('const failure = timelineReadFailure(err);');
    expect(onError).toMatch(/if \(failure\) \{\s+setReadFailure\(failure\);\s+return;\s+\}/);
    expect(onError).not.toContain('setEntries(');
    expect(slice(hook, 'const handleInit = useCallback(', '}, []);')).toContain('setReadFailure(null);');
    expect(slice(hook, 'const retrySession = useCallback(', 'reconnect();')).toContain('setReadFailure(null);');
    expect(slice(hook, 'if (sessionName !== prevSessionName) {', 'const isLoading')).toContain('setReadFailure(null);');
    expect(hook.match(/setReadFailure\(/g)).toHaveLength(4);
    expect(slice(hook, '  return {\n    entries,', '};')).toContain('readFailure,');
  });

  it('the view shows the failure only through liveReadFailureFace: the state before the skeleton, the banner over the entries', () => {
    const view = read('src/components/features/timeline/timeline-view.tsx');
    expect(view).toContain("const liveFailure = liveReadFailureFace(readFailure, hasDisplayItems, wsStatus === 'reconnecting' || wsStatus === 'disconnected');");
    const state = view.indexOf("if (liveFailure.kind === 'state') {\n    return (\n      <TimelineReadFailedState");
    expect(state).toBeGreaterThan(0);
    expect(view.indexOf('if (isLoading) {')).toBeGreaterThan(state);
    expect(view.indexOf("if (isLoading && wsStatus === 'disconnected') {")).toBeLessThan(state);
    expect(view).toContain("{liveFailure.kind === 'banner' && (\n        <TimelineReadFailedBanner");
    // each face names the reason through the label map, never the code, and offers Retry
    for (const face of ['<TimelineReadFailedState', '<TimelineReadFailedBanner']) {
      const at = view.indexOf(face);
      const props = view.slice(at, view.indexOf('/>', at));
      expect(props, face).toContain('reason={t(READ_FAILURE_LABEL_KEYS[liveFailure.reason])}');
      expect(props, face).toContain('onRetry={onRetry}');
    }
    expect(view).not.toContain('readCode');
  });

  it('every panel that reads the timeline passes the read failure to its view', () => {
    const panels = ['workspace/claude-code-panel', 'workspace/codex-panel', 'workspace/grok-panel', 'workspace/agy-panel', 'mobile/mobile-claude-code-panel', 'mobile/mobile-codex-panel', 'mobile/mobile-grok-panel', 'mobile/mobile-agy-panel'];
    const users = fs.readdirSync(path.join(ROOT, 'src/components/features'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.tsx') && read(`src/components/features/${file}`).includes('useTimeline({'))
      .map((file) => file.replace(/\.tsx$/, '').split(path.sep).join('/'))
      .sort();
    expect(users).toEqual([...panels].sort());
    for (const panel of panels) {
      const source = read(`src/components/features/${panel}.tsx`);
      expect(source, panel).toContain('readFailure: timelineReadFailure,');
      expect(source, panel).toContain('readFailure={timelineReadFailure}');
    }
  });
});
