import { paneAsSeen, readComposer } from '@/lib/composer-readiness';
import type { TPanelType } from '@/types/terminal';

// G2 fault a (measured 3 Dec): a feedback-draft prompt ("1 to review · 2 to send · 0 to dismiss") held a coordinator's
// composer for about 10 minutes, and seven messages stranded behind it. This module reads a held screen: which inbox
// refusals mean one, and the line a person sees on it. The held-input watch (held-input-watch.ts) times each hold and
// tells the seat's lead, then the Scrum Master (prompt stalls, which replaced G2's own alarm). purplemux never answers or
// dismisses the prompt: a key press could send what the prompt drafted.

/**
 * The refusals that mean the composer is held (review r1, item 7): an option list, a composer line that holds text or
 * none, a native permission prompt, and a tab in `needs-input` (an AskUserQuestion or a subagent's prompt). Each one
 * strands the tab's lines until a person answers it.
 */
export const HELD_SCREEN_REASONS: ReadonlySet<string> = new Set([
  'interactive-prompt-active',
  'composer-not-empty',
  'native-prompt-active',
  'composer-not-ready:needs-input',
]);

const PROMPT_MAX = 120;
const RULE = /^[ \t]*─{8,}[ \t]*$/;
/** Claude Code's footer under the input box: a mode line, not a prompt. */
const FOOTER = /^[ \t]*(?:⏵|\?[ \t]+for shortcuts)/;

/** What a composer that holds typed text reads as: a person's draft is never copied into an alarm. */
export const TYPED_COMPOSER_TEXT = '(text typed in the composer; not copied)';

/**
 * The last line a person sees on the pane, escapes, rules and footer removed; null when nothing was captured. A
 * composer that holds typed text reads {@link TYPED_COMPOSER_TEXT}: it may be a person's draft.
 */
export const promptTextOf = (panelType: TPanelType | undefined, captured: string | null): string | null => {
  if (!captured) return null;
  if (readComposer(panelType, captured) === 'text') return TYPED_COMPOSER_TEXT;
  const lines = paneAsSeen(panelType, captured).split('\n').map((line) => line.replace(/[\p{C}]/gu, '').trim());
  const last = [...lines].reverse().find((line) => line !== '' && !RULE.test(line) && !FOOTER.test(line));
  if (!last) return null;
  const points = [...last];
  return points.length > PROMPT_MAX ? `${points.slice(0, PROMPT_MAX - 1).join('')}…` : last;
};
