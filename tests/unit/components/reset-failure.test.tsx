import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ResetFailure from '@/components/reset/reset-failure';
import { readResetFailureReason, resetFailureReason, RESET_REDIRECT_DELAY_MS, runTmuxReset, type IResetRunDeps } from '@/lib/tmux-reset-client';

// #150 r2: the reset page tells a refused reset ("nothing was reset", 503) from a failed one (500, may have stopped
// partway) by the served reason, shown under the generic sentence. No reason keeps the generic sentence alone.

const json = (body: unknown) => ({ json: async () => body });

describe('the reset failure reason', () => {
  it('reads the 503 reason, and none from a 500 body, a non-string, an empty string, or a body that is not JSON', async () => {
    const reason = 'the session list is unknown; nothing was reset';
    expect(await readResetFailureReason(json({ error: 'tmux-state-unknown', reason }))).toBe(reason);
    expect(await readResetFailureReason(json({ error: 'tmux reset failed' }))).toBeNull();
    expect(await readResetFailureReason({ json: async () => { throw new SyntaxError('Unexpected token <'); } })).toBeNull();
    expect(resetFailureReason({ reason: 42 })).toBeNull();
    expect(resetFailureReason({ reason: '  ' })).toBeNull();
    expect(resetFailureReason(null)).toBeNull();
    expect(resetFailureReason('reason')).toBeNull();
    expect(resetFailureReason(Object.create({ reason: 'inherited' }))).toBeNull();
  });
});

describe('ResetFailure', () => {
  it('shows the served reason as a detail line under the sentence', () => {
    const html = renderToStaticMarkup(createElement(ResetFailure, { message: 'Failed to reset tmux.', detail: 'the session list is unknown; nothing was reset' }));
    expect(html).toContain('Failed to reset tmux.');
    expect(html).toContain('data-testid="reset-failure-detail">the session list is unknown; nothing was reset</p>');
  });

  it('keeps the sentence alone when no reason was served', () => {
    const html = renderToStaticMarkup(createElement(ResetFailure, { message: 'Failed to reset tmux.', detail: null }));
    expect(html).toContain('Failed to reset tmux.');
    expect(html).not.toContain('reset-failure-detail');
  });
});

describe('runTmuxReset (the reset page flow, #150 r3)', () => {
  const harness = (postReset: IResetRunDeps['postReset'], cancelOn?: 'reason-read' | 'post') => {
    const log: string[] = [];
    let cancelled = false;
    const deps: IResetRunDeps = {
      postReset: async () => {
        const res = await postReset();
        if (cancelOn === 'post') cancelled = true;
        if (cancelOn !== 'reason-read') return res;
        return { ok: res.ok, json: async () => { cancelled = true; return res.json(); } };
      },
      sleep: async (ms) => { log.push(`sleep:${ms}`); },
      navigate: (url) => { log.push(`navigate:${url}`); },
      isCancelled: () => cancelled,
      updateStep: (index, status) => { log.push(`step${index}:${status}`); },
      fail: (reason) => { log.push(`fail:${reason}`); },
    };
    return { log, deps };
  };
  const answer = (ok: boolean, body: unknown) => async () => ({ ok, json: async () => body });

  it('an ok reset marks every step done and goes home', async () => {
    const { log, deps } = harness(answer(true, { killed: 2 }));
    await runTmuxReset(deps);
    expect(log).toEqual([
      'step0:running', 'sleep:800', 'step0:done', 'step1:running', 'step1:done', 'step2:done', 'sleep:600', 'navigate:/',
    ]);
  });

  it.each([
    ['a refused reset (503) shows its reason', answer(false, { error: 'tmux-state-unknown', reason: 'the session list is unknown; nothing was reset' }), 'fail:the session list is unknown; nothing was reset'],
    ['a failed reset (500) shows no reason', answer(false, { error: 'tmux reset failed' }), 'fail:null'],
    ['a fetch that throws shows no reason', async () => { throw new TypeError('Failed to fetch'); }, 'fail:null'],
  ])('%s: step 2 is an error, never done, and there is no redirect', async (_name, post, failure) => {
    const { log, deps } = harness(post as IResetRunDeps['postReset']);
    await runTmuxReset(deps);
    expect(log).toEqual(['step0:running', 'sleep:800', 'step0:done', 'step1:running', 'step1:error', failure]);
  });

  it('a cancel during the reason read sets no state', async () => {
    const { log, deps } = harness(answer(false, { error: 'tmux-state-unknown', reason: 'nothing was reset' }), 'reason-read');
    await runTmuxReset(deps);
    expect(log).toEqual(['step0:running', 'sleep:800', 'step0:done', 'step1:running']);
  });

  it('a cancel during the redirect wait does not go home', async () => {
    const { log, deps } = harness(answer(true, { killed: 1 }));
    const sleep = deps.sleep;
    let cancelled = false;
    const isCancelled = deps.isCancelled;
    deps.isCancelled = () => cancelled || isCancelled();
    deps.sleep = async (ms) => { await sleep(ms); if (ms === RESET_REDIRECT_DELAY_MS) cancelled = true; };
    await runTmuxReset(deps);
    expect(log).toEqual(['step0:running', 'sleep:800', 'step0:done', 'step1:running', 'step1:done', 'step2:done', 'sleep:600']);
  });

  it('a cancel during an ok reset sets no state and does not go home', async () => {
    const { log, deps } = harness(answer(true, { killed: 0 }), 'post');
    await runTmuxReset(deps);
    expect(log).toEqual(['step0:running', 'sleep:800', 'step0:done', 'step1:running']);
  });
});
