import { describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_HOLD_ALARM_MS,
  COMPOSER_HOLD_STALE_GAP_MS,
  ComposerHoldTracker,
  HELD_SCREEN_REASONS,
  composerHoldAlarmText,
  TYPED_COMPOSER_TEXT,
  promptTextOf,
  raiseComposerHoldAlarm,
  type IComposerHoldAlarm,
} from '@/lib/composer-hold-alarm';

// G2 fault a (measured 3 Dec): a feedback-draft prompt held a coordinator's composer for about 10 minutes; seven
// messages stranded and nobody heard. A hold past N minutes raises ONE alarm line; purplemux never dismisses the prompt.

const T0 = Date.UTC(2026, 11, 3, 3, 45);
const MIN = 60_000;
const WS = 'ws-1';
const TAB = 'tab-sm';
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
    expect(composerHoldAlarmText({ workspaceId: WS, tabId: TAB, tabName: null, heldForMs: 5 * MIN, reason: 'composer-not-empty', prompt: TYPED_COMPOSER_TEXT, stranded: 2 }))
      .not.toContain('my private draft');
  });

  it('is null for no capture, and cuts a long line to 120 characters', () => {
    expect(promptTextOf('claude-code', null)).toBeNull();
    expect(promptTextOf('claude-code', `${'x'.repeat(200)}\n`)).toBe(`${'x'.repeat(119)}…`);
  });
});

describe('ComposerHoldTracker', () => {
  const tracker = () => {
    const clock = { now: T0 };
    return { clock, hold: new ComposerHoldTracker({ now: () => clock.now }) };
  };

  it(`picks N = ${COMPOSER_HOLD_ALARM_MS / MIN} minutes`, () => {
    expect(COMPOSER_HOLD_ALARM_MS).toBe(5 * MIN);
  });

  it('fires once a hold passes N, and not again on each retry of the same hold', () => {
    const { clock, hold } = tracker();
    const held = { heldScreen: true as const, reason: 'interactive-prompt-active', prompt: '1 to review · 2 to send · 0 to dismiss' };
    expect(hold.observe(WS, TAB, held)).toBeNull();
    clock.now = T0 + 4 * MIN;
    expect(hold.observe(WS, TAB, held)).toBeNull();
    clock.now = T0 + 5 * MIN;
    expect(hold.observe(WS, TAB, held)).toEqual({ heldForMs: 5 * MIN, reason: 'interactive-prompt-active', prompt: '1 to review · 2 to send · 0 to dismiss' });
    for (let minute = 6; minute < 30; minute++) {
      clock.now = T0 + minute * MIN;
      expect(hold.observe(WS, TAB, held)).toBeNull();
    }
  });

  it('a read that is not a held screen ends the hold; a new hold counts N again and fires again', () => {
    const { clock, hold } = tracker();
    const held = { heldScreen: true as const, reason: 'composer-not-empty', prompt: 'x' };
    hold.observe(WS, TAB, held);
    clock.now = T0 + 5 * MIN;
    expect(hold.observe(WS, TAB, held)).not.toBeNull();
    hold.observe(WS, TAB, { heldScreen: false });
    clock.now = T0 + 6 * MIN;
    expect(hold.observe(WS, TAB, held)).toBeNull();
    clock.now = T0 + 11 * MIN;
    expect(hold.observe(WS, TAB, held)).toMatchObject({ heldForMs: 5 * MIN });
  });

  // Review r1, item 6: the stranded lines were withdrawn or expired before a reading ended the hold.
  it(`a hold with no held reading for ${COMPOSER_HOLD_STALE_GAP_MS / MIN} min is stale: the next hold counts N from its own start`, () => {
    const { clock, hold } = tracker();
    const held = { heldScreen: true as const, reason: 'interactive-prompt-active', prompt: 'x' };
    hold.observe(WS, TAB, held);
    clock.now = T0 + 2 * MIN;
    expect(hold.observe(WS, TAB, held)).toBeNull();
    // No reading for 3 h (its lines expired), then a new prompt: no alarm at once, and no inflated minutes.
    clock.now = T0 + 3 * 60 * MIN;
    expect(hold.observe(WS, TAB, held)).toBeNull();
    clock.now = T0 + 3 * 60 * MIN + 5 * MIN;
    expect(hold.observe(WS, TAB, held)).toEqual({ heldForMs: 5 * MIN, reason: 'interactive-prompt-active', prompt: 'x' });
  });

  it('a stale hold that alarmed does not hold back the next hold\'s alarm', () => {
    const { clock, hold } = tracker();
    const held = { heldScreen: true as const, reason: 'composer-not-empty', prompt: null };
    hold.observe(WS, TAB, held);
    clock.now = T0 + 5 * MIN;
    expect(hold.observe(WS, TAB, held)).not.toBeNull();
    clock.now = T0 + 60 * MIN;
    expect(hold.observe(WS, TAB, held)).toBeNull();
    clock.now = T0 + 65 * MIN;
    expect(hold.observe(WS, TAB, held)).toMatchObject({ heldForMs: 5 * MIN });
  });

  it('the inbox backoff (attempts at 0, 10 s, 40 s, 160 s, then every 5 min) keeps one hold and alarms once', () => {
    expect(COMPOSER_HOLD_STALE_GAP_MS).toBe(2 * COMPOSER_HOLD_ALARM_MS);
    const { clock, hold } = tracker();
    const held = { heldScreen: true as const, reason: 'native-prompt-active', prompt: null };
    const fired = [0, 10, 40, 160, 462, 764, 1066].map((second) => {
      clock.now = T0 + second * 1000;
      return hold.observe(WS, TAB, held);
    });
    expect(fired.filter(Boolean)).toEqual([{ heldForMs: 462_000, reason: 'native-prompt-active', prompt: null }]);
  });

  it('keeps each tab apart', () => {
    const { clock, hold } = tracker();
    const held = { heldScreen: true as const, reason: 'composer-not-empty', prompt: null };
    hold.observe(WS, TAB, held);
    clock.now = T0 + 5 * MIN;
    expect(hold.observe(WS, 'tab-other', held)).toBeNull();
    expect(hold.observe(WS, TAB, held)).not.toBeNull();
  });
});

// Review r1, item 7: a permission prompt and a question that waits for input strand lines as an option list does.
describe('HELD_SCREEN_REASONS', () => {
  it('counts an option list, a composer that is not empty, a permission prompt and needs-input, and no other state', () => {
    expect([...HELD_SCREEN_REASONS].sort()).toEqual(['composer-not-empty', 'composer-not-ready:needs-input', 'interactive-prompt-active', 'native-prompt-active']);
  });
});

describe('raiseComposerHoldAlarm', () => {
  const alarm: IComposerHoldAlarm = {
    workspaceId: WS, tabId: TAB, tabName: 'scrum-master-2', heldForMs: 7 * MIN, reason: 'interactive-prompt-active',
    prompt: '1 to review · 2 to send · 0 to dismiss', stranded: 7,
  };

  it('names the tab, the prompt text, how long and the stranded count, and says nobody dismisses it', () => {
    expect(composerHoldAlarmText(alarm)).toBe(
      '[purplemux alarm] the composer of scrum-master-2 (ws-1/tab-sm) is held by an option list for 7 min: "1 to review · 2 to send · 0 to dismiss"; '
      + '7 lines stranded behind it. A person must answer the prompt in that tab; purplemux does not dismiss it.',
    );
    expect(composerHoldAlarmText({ ...alarm, prompt: null, stranded: 1 })).toContain('(prompt text not readable); 1 line stranded');
    expect(composerHoldAlarmText({ ...alarm, reason: 'composer-not-empty' })).toContain('held by a prompt or text in place of an empty composer for');
    expect(composerHoldAlarmText({ ...alarm, reason: 'native-prompt-active' })).toContain('held by a permission prompt for');
    expect(composerHoldAlarmText({ ...alarm, reason: 'composer-not-ready:needs-input' })).toContain('held by a question that waits for input for');
    expect(composerHoldAlarmText({ ...alarm, reason: 'something-new' })).toContain('held by a screen that is not an empty composer for');
  });

  it("goes to the tab's orchestrator as one urgent alarm line", async () => {
    const route = vi.fn(async () => ({}));
    const push = vi.fn(async () => ({}));
    const sent = await raiseComposerHoldAlarm(alarm, { orchestratorOf: async () => 'tab-orch', route, push });
    expect(sent).toBe('orchestrator');
    expect(route).toHaveBeenCalledWith({ workspaceId: WS, tabId: 'tab-orch', kind: 'alarm', text: composerHoldAlarmText(alarm), class: 'urgent', rule: 'composer-held' });
    expect(push).not.toHaveBeenCalled();
  });

  it('goes to the owner push route when the workspace has no orchestrator, or the held tab is the orchestrator', async () => {
    for (const orchestrator of [null, TAB]) {
      const route = vi.fn(async () => ({}));
      const push = vi.fn(async () => ({}));
      expect(await raiseComposerHoldAlarm(alarm, { orchestratorOf: async () => orchestrator, route, push })).toBe('owner-push');
      expect(push).toHaveBeenCalledWith(alarm, composerHoldAlarmText(alarm));
      expect(route).not.toHaveBeenCalled();
    }
  });

  it('falls back to the owner push route when the orchestrator line cannot be routed', async () => {
    const push = vi.fn(async () => ({}));
    const sent = await raiseComposerHoldAlarm(alarm, { orchestratorOf: async () => 'tab-orch', route: async () => { throw new Error('ledger down'); }, push });
    expect(sent).toBe('owner-push');
    expect(push).toHaveBeenCalledTimes(1);
  });
});
