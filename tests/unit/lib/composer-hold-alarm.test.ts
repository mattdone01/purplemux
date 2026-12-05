import { describe, expect, it } from 'vitest';
import { HELD_SCREEN_REASONS, TYPED_COMPOSER_TEXT, promptTextOf } from '@/lib/composer-hold-alarm';

// G2 fault a (measured 3 Dec): a feedback-draft prompt held a coordinator's composer for about 10 minutes; seven
// messages stranded and nobody heard. This module reads the held screen; the held-input watch times the hold and sends
// its lines (held-input-watch.test.ts). purplemux never dismisses the prompt.

const FEEDBACK = 'output\n\n  Feedback draft ready\n  1 to review · 2 to send · 0 to dismiss\n';

describe('promptTextOf', () => {
  it('reads the last line a person sees, without rules, the footer or escapes', () => {
    expect(promptTextOf('claude-code', FEEDBACK)).toBe('1 to review · 2 to send · 0 to dismiss');
    const footer = `output\n${'─'.repeat(20)}\n❯ \n${'─'.repeat(20)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n  Feedback: 1 to review · 2 to send · 0 to dismiss\n`;
    expect(promptTextOf('claude-code', footer)).toBe('Feedback: 1 to review · 2 to send · 0 to dismiss');
    expect(promptTextOf('claude-code', '\x1b[1mDo you want to proceed?\x1b[0m\n❯ 1. Yes\n  2. No\n')).toBe('2. No');
  });

  it("never copies a person's draft: a composer that holds typed text reads as typed text", () => {
    const draft = `output\n${'─'.repeat(20)}\n❯ my private draft\n${'─'.repeat(20)}\n  ⏵⏵ bypass permissions on\n`;
    expect(promptTextOf('claude-code', draft)).toBe(TYPED_COMPOSER_TEXT);
  });

  it('is null for no capture, and cuts a long line to 120 characters', () => {
    expect(promptTextOf('claude-code', null)).toBeNull();
    expect(promptTextOf('claude-code', `${'x'.repeat(200)}\n`)).toBe(`${'x'.repeat(119)}…`);
  });
});

// Review r1, item 7: a permission prompt and a question that waits for input strand lines as an option list does.
describe('HELD_SCREEN_REASONS', () => {
  it('counts an option list, a composer that is not empty, a permission prompt and needs-input, and no other state', () => {
    expect([...HELD_SCREEN_REASONS].sort()).toEqual(['composer-not-empty', 'composer-not-ready:needs-input', 'interactive-prompt-active', 'native-prompt-active']);
  });
});
