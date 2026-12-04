import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ResetFailure from '@/components/reset/reset-failure';
import { readResetFailureReason, resetFailureReason } from '@/lib/tmux-reset-client';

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
