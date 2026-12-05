import { describe, expect, it } from 'vitest';
import {
  HELD_INPUT_ESCALATE_MS,
  HELD_INPUT_LEAD_MS,
  HELD_INPUT_NAMES_MAX,
  HELD_INPUT_RETRY_MS,
  HELD_INPUT_SCRUM_MASTER_GIVE_UP_MS,
  HELD_INPUT_SCAN_MS,
  HELD_INPUT_STALE_MS,
  HELD_INPUT_UNDELIVERED_MS,
  HeldInputWatch,
  heldWhatOf,
  scanReadingOf,
  stateReadingOf,
  type IHeldInputDeps,
  type IHeldSeat,
  type IHeldTarget,
  type THeldReading,
  type THeldRouteOutcome,
} from '@/lib/held-input-watch';
import { TYPED_COMPOSER_TEXT } from '@/lib/composer-hold-alarm';

// Owner desk order, item 2, fault 1 (prompt stalls, ~1,884 lost seat-minutes in a week): a seat held at a dialog or by
// a held composer reaches its lead in T1 = 5 min and the selected Scrum Master T2 = 20 min later; the owner's push only
// when no Scrum Master is selected or its tab is gone. purplemux never answers, dismisses or sends anything.

const T0 = Date.UTC(2026, 11, 5, 1, 0);
const MIN = 60_000;
const SEAT: IHeldSeat = { workspaceId: 'ws-d', tabId: 'tab-seat', tabName: 'design-desk' };
const LEAD: IHeldTarget = { workspaceId: 'ws-d', tabId: 'tab-lead', tabName: 'delta-lead' };
const SM: IHeldTarget = { workspaceId: 'ws-sm', tabId: 'tab-sm', tabName: 'scrum-master' };
const QUESTION: THeldReading = { held: true, what: 'needs-input', prompt: 'Which file should I keep?' };
const CLEAR: THeldReading = { held: false };

interface ISent { to: string; text: string }

const world = (over: Partial<IHeldInputDeps> & { lead?: IHeldTarget | null; sm?: IHeldTarget | null; outcome?: THeldRouteOutcome; bootAt?: number } = {}) => {
  const clock = { now: over.bootAt ?? T0 - 60 * MIN };
  const sent: ISent[] = [];
  const pushed: string[] = [];
  const deps: IHeldInputDeps = {
    now: () => clock.now,
    leadOf: async () => (over.lead === undefined ? LEAD : over.lead),
    scrumMaster: async () => (over.sm === undefined ? SM : over.sm),
    route: async (to, text) => { sent.push({ to: to.tabId, text }); return over.outcome ?? 'typed'; },
    push: async (_seat, text) => { pushed.push(text); },
    ...over,
  };
  const watch = new HeldInputWatch(deps, { bootAt: over.bootAt ?? T0 - 60 * MIN });
  /** One poll a minute from `from` for `minutes`: the state reading, then the watch's tick. */
  const run = async (from: number, minutes: number, reading: (at: number) => THeldReading | null = () => QUESTION) => {
    for (let m = 0; m <= minutes; m += 1) {
      clock.now = from + m * MIN;
      const r = reading(clock.now);
      if (r) watch.observeState(SEAT, r);
      await watch.tick();
    }
  };
  return { clock, sent, pushed, watch, run };
};

describe('the episode: lead at T1, Scrum Master T2 later', () => {
  it('names the constants: T1 = 5 min, T2 = 20 min, a scan at most every 5 min', () => {
    expect([HELD_INPUT_LEAD_MS, HELD_INPUT_ESCALATE_MS, HELD_INPUT_SCAN_MS]).toEqual([5 * MIN, 20 * MIN, 5 * MIN]);
    expect(HELD_INPUT_UNDELIVERED_MS).toBe(10 * MIN);
    expect(HELD_INPUT_STALE_MS).toBe(2 * HELD_INPUT_SCAN_MS);
  });

  it('nothing before T1; one lead line at T1; one Scrum Master line T2 after it; nothing more for hours', async () => {
    const { sent, pushed, run } = world();
    await run(T0, 4);
    expect(sent).toEqual([]);
    await run(T0 + 5 * MIN, 0);
    expect(sent).toEqual([{ to: 'tab-lead', text: expect.any(String) }]);
    await run(T0 + 6 * MIN, 18);
    expect(sent).toHaveLength(1);
    await run(T0 + 25 * MIN, 0);
    expect(sent.map((s) => s.to)).toEqual(['tab-lead', 'tab-sm']);
    await run(T0 + 26 * MIN, 300);
    expect(sent).toHaveLength(2);
    expect(pushed).toEqual([]);
  });

  it('the lead line names the seat, the minutes, what holds it, its line, and how to read it; it answers nothing', async () => {
    const { sent, run } = world();
    await run(T0, 5);
    expect(sent[0].text).toBe(
      '[purplemux held-input] design-desk (ws-d/tab-seat) has waited 5 min at a question that waits for input: '
      + '"Which file should I keep?". Read it with: purplemux tab result -w ws-d tab-seat, then answer it in that tab or '
      + 'with tab send. purplemux does not answer, dismiss or send anything in it.',
    );
  });

  it('the Scrum Master line names the lead, when it was told and whether that line was typed', async () => {
    const { sent, run } = world();
    await run(T0, 25);
    expect(sent[1].text).toBe(
      '[purplemux held-input] design-desk (ws-d/tab-seat) has waited 25 min at a question that waits for input: '
      + '"Which file should I keep?". Its lead delta-lead (ws-d/tab-lead) was told 20 min ago (typed). '
      + 'Read it with: purplemux tab result -w ws-d tab-seat, then answer it in that tab or with tab send. '
      + 'purplemux does not answer, dismiss or send anything in it.',
    );
  });

  it('a lead line that was not typed escalates 10 min after it, not 20', async () => {
    const { sent, run } = world({ outcome: 'not-typed' });
    await run(T0, 14);
    expect(sent.map((s) => s.to)).toEqual(['tab-lead']);
    await run(T0 + 15 * MIN, 0);
    expect(sent.map((s) => s.to)).toEqual(['tab-lead', 'tab-sm']);
    expect(sent[1].text).toContain('was told 10 min ago (not typed)');
  });

  it('the episode ends when the seat is answered: nothing more, and a new hold counts T1 again', async () => {
    const { sent, run } = world();
    await run(T0, 6);
    expect(sent).toHaveLength(1);
    await run(T0 + 7 * MIN, 30, () => CLEAR);
    expect(sent).toHaveLength(1);
    await run(T0 + 40 * MIN, 4);
    expect(sent).toHaveLength(1);
    await run(T0 + 45 * MIN, 0);
    expect(sent).toHaveLength(2);
    expect(sent[1].to).toBe('tab-lead');
  });

  it('short holds under T1, again and again, send nothing', async () => {
    const { sent, run } = world();
    await run(T0, 240, (at) => (Math.floor((at - T0) / MIN) % 5 < 4 ? QUESTION : CLEAR));
    expect(sent).toEqual([]);
  });
});

// #232 review prep: a line is typed only into a target at an empty composer (or a busy Claude, which queues it). A target
// at a dialog of its own is `not-ready`: nothing is typed or logged, and the step tries again at the next tick.
describe('a target that is not ready is tried again, never typed into', () => {
  const scripted = (outcomes: Record<string, THeldRouteOutcome[]>) => {
    const tries: string[] = [];
    const typed: ISent[] = [];
    const route = async (to: IHeldTarget, text: string, _seats?: readonly IHeldSeat[]): Promise<THeldRouteOutcome> => {
      tries.push(to.tabId);
      const next = outcomes[to.tabId]?.shift() ?? 'typed';
      if (next === 'typed') typed.push({ to: to.tabId, text });
      return next;
    };
    return { tries, typed, route };
  };

  // #232 r1 (2): retries back off as the inbox does: 30 s, then 2 min, then every 5 min. With a tick a minute, the tries
  // after T1 (5 min) fall at 5, 6, 8, 13, 18 … min.
  it('a lead not ready is tried again, backing off; it is told when ready, and T2 counts from that line', async () => {
    const s = scripted({ 'tab-lead': ['not-ready', 'not-ready', 'not-ready'] });
    const at: number[] = [];
    const { clock, run } = world({ route: async (to, text, seats) => { at.push((clock.now - T0) / MIN); return s.route(to, text, seats); } });
    await run(T0, 13);
    expect(at).toEqual([5, 6, 8, 13]);
    expect(s.typed.map((x) => x.to)).toEqual(['tab-lead']);
    expect(s.typed[0].text).toContain('has waited 13 min');
    await run(T0 + 14 * MIN, 18);
    expect(s.typed.map((x) => x.to)).toEqual(['tab-lead']);
    await run(T0 + 33 * MIN, 0);
    expect(s.typed.map((x) => x.to)).toEqual(['tab-lead', 'tab-sm']);
    expect(s.typed[1].text).toContain('was told 20 min ago (typed)');
  });

  it('a lead never ready for 10 min: the Scrum Master is told, in that tick, that the lead could not be told', async () => {
    const s = scripted({ 'tab-lead': Array.from({ length: 50 }, (): THeldRouteOutcome => 'not-ready') });
    const { run } = world({ route: s.route });
    await run(T0, 14);
    expect(s.typed).toEqual([]);
    await run(T0 + 15 * MIN, 0);
    expect(s.typed.map((x) => x.to)).toEqual(['tab-sm']);
    expect(s.typed[0].text).toContain('Its lead delta-lead (ws-d/tab-lead) could not be told for 10 min: it was never ready to take a line (at a dialog, a permission prompt or typed text, or mid-rotation).');
    expect(s.tries.filter((t) => t === 'tab-lead')).toHaveLength(4);
  });

  it('a Scrum Master that is not ready, or whose line was not typed, is tried again backing off; no owner push before 30 min', async () => {
    const s = scripted({ 'tab-sm': ['not-ready', 'not-typed', 'not-ready', 'not-typed', 'not-ready'] });
    const { pushed, run } = world({ route: s.route });
    await run(T0, 45);
    // Due at 25; tries at 25, 26, 28, 33, 38, then typed at 43.
    expect(s.typed.map((x) => x.to)).toEqual(['tab-lead', 'tab-sm']);
    expect(s.tries.filter((t) => t === 'tab-sm')).toHaveLength(6);
    expect(pushed).toEqual([]);
  });

  // #232 r1 (2), probe B: a Scrum Master never told for 30 min. The owner push goes out once and says so.
  it('no Scrum Master line typed for 30 min: the owner push, once, saying the Scrum Master could not be told', async () => {
    const s = scripted({ 'tab-sm': Array.from({ length: 200 }, (): THeldRouteOutcome => 'not-typed') });
    const { pushed, run } = world({ route: s.route });
    await run(T0, 54);
    expect(pushed).toEqual([]);
    await run(T0 + 55 * MIN, 120);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContain('The Scrum Master scrum-master (ws-sm/tab-sm) could not be told for 30 min.');
    // No try at the Scrum Master after the push.
    expect(s.tries.filter((t) => t === 'tab-sm')).toHaveLength(8);
  });

  // #232 lead question: the Scrum Master held at a dialog of its own. The seat's line keeps trying it, backing off; the
  // Scrum Master's own hold is its own episode, and a Scrum Master with no lead is told past itself: the owner push, at T1.
  it('a Scrum Master held at its own dialog: its own hold reaches the owner push at T1; the seat\'s gives up to the owner at 30 min', async () => {
    const SM_SEAT: IHeldSeat = { workspaceId: 'ws-sm', tabId: 'tab-sm', tabName: 'scrum-master' };
    const s = scripted({ 'tab-sm': Array.from({ length: 200 }, (): THeldRouteOutcome => 'not-ready') });
    const { clock, pushed, watch } = world({
      route: s.route,
      leadOf: async (seat) => (seat.tabId === 'tab-sm' ? null : LEAD),
      scrumMaster: async (seat) => (seat.tabId === 'tab-sm' ? null : SM),
    });
    for (let m = 0; m <= 60; m += 1) {
      clock.now = T0 + m * MIN;
      watch.observeState(SEAT, QUESTION);
      if (m >= 20) watch.observeState(SM_SEAT, { held: true, what: 'option-list', prompt: '1. Yes' });
      await watch.tick();
    }
    expect(s.typed.map((x) => x.to)).toEqual(['tab-lead']);
    // Nothing was typed into the Scrum Master's dialog: 8 tries from 25 to 53 min, then the give-up at 55.
    expect(s.tries.filter((x) => x === 'tab-sm')).toHaveLength(8);
    expect(pushed).toHaveLength(2);
    expect(pushed[0]).toContain('scrum-master (ws-sm/tab-sm) has waited 5 min at an option list: "1. Yes". It has no lead to tell.');
    expect(pushed[1]).toContain('design-desk (ws-d/tab-seat) has waited 55 min');
    expect(pushed[1]).toContain('could not be told for 30 min.');
  });

  it('no lead and a Scrum Master not ready: tried again until it is typed, once', async () => {
    const s = scripted({ 'tab-sm': ['not-ready', 'not-ready'] });
    const { run } = world({ lead: null, route: s.route });
    await run(T0, 60);
    expect(s.typed.map((x) => x.to)).toEqual(['tab-sm']);
    expect(s.typed[0].text).toContain('It has no lead to tell.');
  });
});

describe('where the lines go when there is no lead or no Scrum Master', () => {
  it('a seat with no lead (its own orchestrator, or none): the T1 line goes to the Scrum Master, and only one line', async () => {
    const { sent, pushed, run } = world({ lead: null });
    await run(T0, 120);
    expect(sent.map((s) => s.to)).toEqual(['tab-sm']);
    expect(sent[0].text).toContain('It has no lead to tell.');
    expect(pushed).toEqual([]);
  });

  it('no Scrum Master selected, or its tab gone: the owner push, once', async () => {
    const { sent, pushed, run } = world({ sm: null });
    await run(T0, 120);
    expect(sent.map((s) => s.to)).toEqual(['tab-lead']);
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContain('design-desk (ws-d/tab-seat) has waited 25 min');
  });

  it('no lead and no Scrum Master: the owner push at T1', async () => {
    const { sent, pushed, run } = world({ lead: null, sm: null });
    await run(T0, 5);
    expect(sent).toEqual([]);
    expect(pushed).toHaveLength(1);
  });

  it('a route that throws is tried again at the next tick, never counted as sent', async () => {
    let fail = true;
    const { sent, run } = world({ route: async (to) => { if (fail) throw new Error('ledger busy'); sent.push({ to: to.tabId, text: '' }); return 'typed'; } });
    await run(T0, 5);
    expect(sent).toEqual([]);
    fail = false;
    await run(T0 + 6 * MIN, 0);
    expect(sent.map((s) => s.to)).toEqual(['tab-lead']);
  });
});

describe('the held composer: readings from the inbox and the scan', () => {
  it('a held composer opens an episode; a reading older than the stale gap no longer holds it', async () => {
    const { clock, sent, watch } = world();
    clock.now = T0;
    watch.observeComposer(SEAT, { held: true, what: 'option-list', prompt: '1 to review · 2 to send · 0 to dismiss' });
    clock.now = T0 + 5 * MIN;
    watch.observeComposer(SEAT, { held: true, what: 'option-list', prompt: '1 to review · 2 to send · 0 to dismiss' });
    await watch.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain('at an option list: "1 to review · 2 to send · 0 to dismiss"');
    clock.now = T0 + 5 * MIN + HELD_INPUT_STALE_MS + 1;
    await watch.tick();
    expect(watch.openEpisodes()).toBe(0);
  });

  // From G2's tracker (review r1, item 6): the stranded lines were withdrawn or expired before a reading ended the hold.
  it('a hold read again after the stale gap counts T1 from its own start, never from the old one', async () => {
    const { clock, sent, watch } = world();
    const reading: THeldReading = { held: true, what: 'option-list', prompt: 'x' };
    clock.now = T0;
    watch.observeComposer(SEAT, reading);
    clock.now = T0 + 3 * 60 * MIN;
    watch.observeComposer(SEAT, reading);
    await watch.tick();
    expect(sent).toEqual([]);
    clock.now = T0 + 3 * 60 * MIN + 5 * MIN;
    watch.observeComposer(SEAT, reading);
    await watch.tick();
    expect(sent[0].text).toContain('has waited 5 min');
  });

  it('the inbox backoff (attempts at 0, 10 s, 40 s, 160 s, then every 5 min) keeps one episode and one lead line', async () => {
    const { clock, sent, watch } = world();
    const reading: THeldReading = { held: true, what: 'permission-prompt', prompt: null };
    const attempts = new Set([0, 10, 40, 160, 462, 764, 1066, 1368]);
    for (let second = 0; second <= 1400; second += 2) {
      clock.now = T0 + second * 1000;
      if (attempts.has(second)) watch.observeComposer(SEAT, reading);
      if (second % 60 === 0) await watch.tick();
    }
    expect(sent.map((s) => s.to)).toEqual(['tab-lead']);
    expect(sent[0].text).toContain('has waited 5 min at a permission prompt: (its line is not readable).');
  });

  it('typed text is never copied: the line says it was not copied, whatever the reading carried', async () => {
    const { clock, sent, watch } = world();
    for (const at of [T0, T0 + 5 * MIN]) {
      clock.now = at;
      watch.observeComposer(SEAT, { held: true, what: 'composer-text', prompt: 'a private draft' });
    }
    await watch.tick();
    expect(sent[0].text).toContain(`at text typed in its composer: ${TYPED_COMPOSER_TEXT}.`);
    expect(sent[0].text).not.toContain('a private draft');
  });

  it('a busy state clears a held composer reading: a working seat is not held', async () => {
    const { clock, sent, watch } = world();
    clock.now = T0;
    watch.observeComposer(SEAT, { held: true, what: 'option-list', prompt: 'x' });
    clock.now = T0 + 2 * MIN;
    watch.observeState(SEAT, { held: false, busy: true });
    clock.now = T0 + 6 * MIN;
    await watch.tick();
    expect(sent).toEqual([]);
    expect(watch.openEpisodes()).toBe(0);
  });

  it('a state that clears does not end a hold the composer still shows, and the reverse', async () => {
    const { clock, sent, watch } = world();
    clock.now = T0;
    watch.observeState(SEAT, QUESTION);
    watch.observeComposer(SEAT, { held: true, what: 'option-list', prompt: 'x' });
    clock.now = T0 + 2 * MIN;
    watch.observeState(SEAT, CLEAR);
    clock.now = T0 + 5 * MIN;
    watch.observeComposer(SEAT, { held: true, what: 'option-list', prompt: 'x' });
    await watch.tick();
    expect(sent).toHaveLength(1);
  });

  it('keeps each tab apart, and forgets a tab that is gone', async () => {
    const { clock, sent, watch } = world();
    const other: IHeldSeat = { ...SEAT, tabId: 'tab-other', tabName: 'other' };
    clock.now = T0;
    watch.observeState(SEAT, QUESTION);
    watch.observeState(other, QUESTION);
    watch.forgetAllBut(new Set([SEAT.tabId]));
    clock.now = T0 + 5 * MIN;
    await watch.tick();
    expect(sent.map((s) => s.text.includes('tab-seat'))).toEqual([true]);
  });
});

describe('held across a restart', () => {
  it('a hold first read within one scan period of the boot is told as held across the restart', async () => {
    const { clock, sent, watch } = world({ bootAt: T0 });
    clock.now = T0 + MIN;
    watch.observeComposer(SEAT, { held: true, what: 'composer-text', prompt: TYPED_COMPOSER_TEXT });
    clock.now = T0 + 6 * MIN;
    watch.observeComposer(SEAT, { held: true, what: 'composer-text', prompt: TYPED_COMPOSER_TEXT });
    await watch.tick();
    expect(sent[0].text).toContain('It was held when the server started again, so it may be from before the restart.');
  });

  it('names the lines purplemux typed before the stop and cannot tell were sent', async () => {
    const { clock, sent, watch } = world({ bootAt: T0 });
    watch.noteUncertain('tab-seat', ['i-msg-1', 'i-note-2']);
    clock.now = T0 + MIN;
    watch.observeState(SEAT, QUESTION);
    clock.now = T0 + 6 * MIN;
    await watch.tick();
    expect(sent[0].text).toContain('purplemux typed 2 lines to it before the stop and cannot tell if they were sent (i-msg-1, i-note-2).');
  });

  it('a hold that starts later is no restart hold', async () => {
    const { clock, sent, watch } = world({ bootAt: T0 });
    clock.now = T0 + 6 * MIN;
    watch.observeState(SEAT, CLEAR);
    clock.now = T0 + 7 * MIN;
    watch.observeState(SEAT, QUESTION);
    clock.now = T0 + 12 * MIN;
    await watch.tick();
    expect(sent[0].text).not.toContain('restart');
  });
});

// Lead ruling (1): held-input skips the coordinator window because its count is bounded by real stalls, never by the
// number of seats. This pins the bound.
describe('the bound: held-input lines follow real stalls, not the fleet size', () => {
  it('a day of 60 seats with no hold over T1 sends nothing; 3 seats held 2 h send at most 2 lines each', async () => {
    const { clock, sent, watch } = world();
    const seats = Array.from({ length: 60 }, (_, i): IHeldSeat => ({ workspaceId: 'ws-d', tabId: `tab-${i}`, tabName: `s${i}` }));
    for (let m = 0; m < 24 * 60; m += 1) {
      clock.now = T0 + m * MIN;
      seats.forEach((seat, i) => {
        // Every seat asks a question for 3 min of every 20 (answered fast); seats 0-2 are also held 2 h at hour 5.
        const long = i < 3 && m >= 300 && m < 420;
        watch.observeState(seat, long || (m + i) % 20 < 3 ? QUESTION : CLEAR);
      });
      await watch.tick();
    }
    const perSeat = new Map<string, number>();
    // A line may name several seats (one line per target per tick, and a gap per target): count each seat it names.
    for (const { text } of sent) {
      for (const tab of new Set([...text.matchAll(/\(ws-d\/(tab-\d+)\)/g)].map((m) => m[1]))) perSeat.set(tab, (perSeat.get(tab) ?? 0) + 1);
    }
    expect([...perSeat.keys()].sort()).toEqual(['tab-0', 'tab-1', 'tab-2']);
    expect(Math.max(...perSeat.values())).toBeLessThanOrEqual(2);
    expect(sent.length).toBeLessThanOrEqual(2 * 3);
  });
});

describe('heldWhatOf: the inbox refusal as a reading', () => {
  it.each([
    ['interactive-prompt-active', 'x', 'option-list'],
    ['native-prompt-active', 'x', 'permission-prompt'],
    ['composer-not-ready:needs-input', 'x', 'needs-input'],
    ['composer-not-empty', TYPED_COMPOSER_TEXT, 'composer-text'],
    ['composer-not-empty', 'Feedback draft ready', 'held-screen'],
    ['something-new', 'x', 'held-screen'],
  ])('%s (%s): %s', (reason, prompt, what) => {
    expect(heldWhatOf(reason, prompt)).toBe(what);
  });
});

describe('scanReadingOf: one pane read of a seat that is not busy', () => {
  const RULE = '─'.repeat(40);
  it('typed text in the composer is held, and its text is never read into the reading', () => {
    expect(scanReadingOf('claude-code', `out\n${RULE}\n❯ a private draft\n${RULE}\n`)).toEqual({ held: true, what: 'composer-text', prompt: TYPED_COMPOSER_TEXT });
  });
  it('an option list is held, with the line on screen', () => {
    expect(scanReadingOf('claude-code', 'output\n\n  Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n')).toEqual({ held: true, what: 'option-list', prompt: '2. No' });
  });
  it('an empty composer is not held; no capture or no composer line gives no reading', () => {
    expect(scanReadingOf('claude-code', `out\n${RULE}\n❯ \n${RULE}\n`)).toEqual({ held: false });
    expect(scanReadingOf('claude-code', null)).toBeNull();
    expect(scanReadingOf('claude-code', 'just output\n')).toBeNull();
  });
});

describe('stateReadingOf: a tab\'s state as a reading', () => {
  it('needs-input is held, with the last line of the agent\'s message; a permission request names a permission prompt', () => {
    expect(stateReadingOf({ cliState: 'needs-input', lastAssistantMessage: 'Two copies.\n\nKeep which?\n' })).toEqual({ held: true, what: 'needs-input', prompt: 'Keep which?' });
    expect(stateReadingOf({ cliState: 'needs-input', permissionRequest: { tool: 'Bash' }, lastAssistantMessage: null })).toEqual({ held: true, what: 'permission-prompt', prompt: null });
  });
  it('cuts a long line at 120 and removes control characters', () => {
    const reading = stateReadingOf({ cliState: 'needs-input', lastAssistantMessage: `\u001b[1m${'x'.repeat(200)}` });
    expect(reading).toMatchObject({ held: true });
    const prompt = (reading as { prompt: string }).prompt;
    expect([...prompt]).toHaveLength(120);
    expect(prompt.endsWith('…')).toBe(true);
    expect(prompt).not.toContain('\u001b');
  });
  it('busy is not held and says so; any other state is not held', () => {
    expect(stateReadingOf({ cliState: 'busy' })).toEqual({ held: false, busy: true });
    expect(stateReadingOf({ cliState: 'idle' })).toEqual({ held: false, busy: false });
  });
});

// #232 r1 (3): correlated holds (a restart, an outage) open many episodes at once. A target gets at most one line a tick,
// naming up to five seats and counting the rest.
describe('correlated holds: one line per target per tick', () => {
  it('names the limits: 5 names, retries 30 s / 2 min / 5 min, the owner push after 30 min', () => {
    expect(HELD_INPUT_NAMES_MAX).toBe(5);
    expect(HELD_INPUT_RETRY_MS).toEqual([30_000, 2 * MIN, 5 * MIN]);
    expect(HELD_INPUT_SCRUM_MASTER_GIVE_UP_MS).toBe(30 * MIN);
  });

  it('60 seats held at once: one line to the lead at T1 naming 5 and counting 55, one to the Scrum Master at T1 + T2', async () => {
    const { clock, sent, watch } = world();
    const seats = Array.from({ length: 60 }, (_, i): IHeldSeat => ({ workspaceId: 'ws-d', tabId: `tab-${i}`, tabName: `s${i}` }));
    const perTick: number[] = [];
    for (let m = 0; m <= 60; m += 1) {
      clock.now = T0 + m * MIN;
      for (const seat of seats) watch.observeState(seat, QUESTION);
      const before = sent.length;
      await watch.tick();
      perTick.push(sent.length - before);
    }
    expect(sent.map((s) => s.to)).toEqual(['tab-lead', 'tab-sm']);
    expect(Math.max(...perTick)).toBe(1);
    expect(sent[0].text.startsWith('[purplemux held-input] 60 seats are held. (1) s0 (ws-d/tab-0) has waited 5 min at a question')).toBe(true);
    expect(sent[0].text).toContain('(5) s4 (ws-d/tab-4) has waited 5 min');
    expect(sent[0].text).not.toContain('(6)');
    expect(sent[0].text).toContain("And 55 more held seats: purplemux tab list -w ws-d shows each one's state.");
    // No placeholder: each named seat carries its own command (#232 r2 nit).
    expect(sent[0].text).toContain('(1) s0 (ws-d/tab-0) has waited 5 min at a question that waits for input: "Which file should I keep?". Read it with: purplemux tab result -w ws-d tab-0.');
    expect(sent[0].text).not.toMatch(/-w WS\b|\bTAB\b/);
    expect(sent[1].text).toContain('Its lead delta-lead (ws-d/tab-lead) was told 20 min ago (typed).');
  });

  it('seats of two leads in one tick: one line to each lead', async () => {
    const other: IHeldTarget = { workspaceId: 'ws-d', tabId: 'tab-lead-2', tabName: 'lead-2' };
    const { clock, sent, watch } = world({ leadOf: async (seat) => (seat.tabId.endsWith('b') ? other : LEAD) });
    for (let m = 0; m <= 5; m += 1) {
      clock.now = T0 + m * MIN;
      for (const tabId of ['tab-1a', 'tab-2a', 'tab-1b', 'tab-2b']) watch.observeState({ workspaceId: 'ws-d', tabId, tabName: tabId }, QUESTION);
      await watch.tick();
    }
    expect(sent.map((s) => s.to).sort()).toEqual(['tab-lead', 'tab-lead-2']);
    expect(sent.every((s) => s.text.startsWith('[purplemux held-input] 2 seats are held.'))).toBe(true);
  });
});

describe('the boot window (#232 r1 lows)', () => {
  it('a tab that did not exist at the boot is never told as held across the restart', async () => {
    const { clock, sent, watch } = world({ bootAt: T0, existedAtBoot: (tabId) => tabId !== 'tab-seat' });
    clock.now = T0 + MIN;
    watch.observeState(SEAT, QUESTION);
    clock.now = T0 + 6 * MIN;
    await watch.tick();
    expect(sent[0].text).not.toContain('restart');
  });

  it('boot-pass ids not taken by an episode in the boot window are dropped: a later hold never names them', async () => {
    const { clock, sent, watch } = world({ bootAt: T0 });
    watch.noteUncertain('tab-seat', ['i-old']);
    clock.now = T0 + 6 * MIN;
    await watch.tick();
    clock.now = T0 + 7 * MIN;
    watch.observeState(SEAT, QUESTION);
    clock.now = T0 + 12 * MIN;
    await watch.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).not.toContain('i-old');
  });

  it('ids that arrive after the episode opened are named in it', async () => {
    const { clock, sent, watch } = world({ bootAt: T0 });
    clock.now = T0 + MIN;
    watch.observeState(SEAT, QUESTION);
    watch.noteUncertain('tab-seat', ['i-late']);
    clock.now = T0 + 6 * MIN;
    await watch.tick();
    expect(sent[0].text).toContain('(i-late)');
  });

  it('a closed tab\'s first readings are forgotten: the same id opened again later is a new tab, not a restart hold', async () => {
    const { clock, sent, watch } = world({ bootAt: T0 });
    clock.now = T0 + MIN;
    watch.observeState(SEAT, CLEAR);
    watch.forgetAllBut(new Set());
    clock.now = T0 + 2 * MIN;
    // Seen again inside the boot window as if new: its first reading counts again (pruned with the tab).
    watch.observeState(SEAT, QUESTION);
    clock.now = T0 + 7 * MIN;
    await watch.tick();
    expect(sent[0].text).toContain('held when the server started again');
  });
});

// #232 r2 (2), probe D: a target gets no line within HELD_INPUT_LEAD_MS of its last one; the seats that fall due inside
// the gap join the next line. 60 seats held one a minute give about 12 lead lines an hour, not 60, and none is lost.
describe('a minimum gap per target', () => {
  it('60 seats held one a minute: lead lines at least 5 min apart, about 12 in the hour, and every seat told', async () => {
    const { clock, sent, watch } = world();
    const seats = Array.from({ length: 60 }, (_, i): IHeldSeat => ({ workspaceId: 'ws-d', tabId: `tab-${i}`, tabName: `s${i}` }));
    const leadAt: number[] = [];
    for (let m = 0; m <= 75; m += 1) {
      clock.now = T0 + m * MIN;
      seats.forEach((seat, i) => { if (m >= i) watch.observeState(seat, QUESTION); });
      const before = sent.length;
      await watch.tick();
      for (const line of sent.slice(before)) if (line.to === 'tab-lead') leadAt.push(m);
    }
    const inHour = leadAt.filter((m) => m < 65);
    expect(inHour.length).toBeGreaterThanOrEqual(11);
    expect(inHour.length).toBeLessThanOrEqual(13);
    for (let i = 1; i < leadAt.length; i += 1) expect(leadAt[i] - leadAt[i - 1]).toBeGreaterThanOrEqual(5);
    const told = new Set(sent.filter((s) => s.to === 'tab-lead').flatMap((s) => [...s.text.matchAll(/\(ws-d\/(tab-\d+)\)/g)].map((x) => x[1])));
    // Each line names at most five; the rest are counted, and every seat is in some line by the time the hour ends.
    const counted = sent.filter((s) => s.to === 'tab-lead').reduce((n, s) => n + Number(/And (\d+) more/.exec(s.text)?.[1] ?? 0), 0);
    expect(told.size + counted).toBeGreaterThanOrEqual(60);
  });

  it('the Scrum Master has the same gap', async () => {
    const { clock, sent, watch } = world({ lead: null });
    for (let m = 0; m <= 12; m += 1) {
      clock.now = T0 + m * MIN;
      for (let i = 0; i <= Math.min(m, 3); i += 1) watch.observeState({ workspaceId: 'ws-d', tabId: `tab-${i}`, tabName: `s${i}` }, QUESTION);
      await watch.tick();
    }
    // Seat 0 due at 5 min; seats 1-3 fall due at 6-8 min, inside the gap: they go in the 10 min line.
    expect(sent.map((s) => s.to)).toEqual(['tab-sm', 'tab-sm']);
    expect(sent[1].text).toContain('3 seats are held.');
  });

  it('a lead that was not ready sets no gap: its next try is on the backoff alone', async () => {
    const outcomes: THeldRouteOutcome[] = ['not-ready'];
    const tried: number[] = [];
    const { clock, run } = world({ route: async () => { tried.push((clock.now - T0) / MIN); return outcomes.shift() ?? 'typed'; } });
    await run(T0, 7);
    expect(tried).toEqual([5, 6]);
  });
});
