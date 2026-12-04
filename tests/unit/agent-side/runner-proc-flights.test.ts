import { describe, expect, it } from 'vitest';
import type { TProcRequest } from '@/lib/agent-side/proc-wire';
import { procFlightKey, ProcFlights, type IProcFlightClock } from '@/lib/agent-side/runner-proc-flights';
import type { IAgentExecError, IAgentProc } from '@/lib/agent-side/types';

// later_runner_proc D3: identical reads of one pid share one read, a different argv or env read waits behind a held argv
// or env read inside its own deadline (any other read never waits, #223 r1 (5)), and only a read that reaches its
// deadline fails.

const ANSWER_MS = 5_000;

/** A clock the test moves: timers fire in their order when it passes their time, with the promise jobs run after each
 * one, as Node runs them between timers. */
const fakeClock = () => {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: IProcFlightClock = {
    now: () => now,
    setTimeout: (run, ms) => {
      seq += 1;
      timers.set(seq, { at: now + ms, run });
      return seq as unknown as NodeJS.Timeout;
    },
    clearTimeout: (timer) => { timers.delete(timer as unknown as number); },
  };
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    for (const [id, timer] of [...timers].sort(([, a], [, b]) => a.at - b.at)) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.run();
      await settle();
    }
    await settle();
  };
  return { clock, advance };
};

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

interface ISent {
  request: TProcRequest;
  answerMs: number;
  answer: (record: IAgentProc) => void;
  fail: (error: Error) => void;
  /** Rejects as a read the runner still holds; the returned call ends the hold. */
  hold: () => () => void;
  /** Rejects as a read that never went out by its deadline (the connection's queue was full). */
  unsent: () => void;
}

const harness = () => {
  const sent: ISent[] = [];
  const unsentErrors = new WeakSet<object>();
  const { clock, advance } = fakeClock();
  const flights = new ProcFlights((request, answerMs) => new Promise<IAgentProc>((resolve, reject) => {
    sent.push({
      request,
      answerMs,
      answer: resolve,
      fail: reject,
      hold: () => {
        let end = () => {};
        const held = new Promise<void>((done) => { end = done; });
        reject(Object.assign(new Error(`no answer in ${answerMs} ms`), { code: 'ETIMEDOUT', held }) as IAgentExecError);
        return end;
      },
      unsent: () => {
        const error = Object.assign(new Error(`not sent in ${answerMs} ms`), { code: 'ETIMEDOUT' });
        unsentErrors.add(error);
        reject(error);
      },
    });
  }), ANSWER_MS, { clock, isUnsent: (error) => typeof error === 'object' && error !== null && unsentErrors.has(error) });
  /** A read whose outcome the test reads later, without an unhandled rejection. */
  const read = (request: TProcRequest) => {
    const outcome: { value?: IAgentProc; error?: NodeJS.ErrnoException } = {};
    void flights.read(request).then((value) => { outcome.value = value; }, (error: NodeJS.ErrnoException) => { outcome.error = error; });
    return outcome;
  };
  return { flights, sent, advance, read, clock };
};

const req = (pid: number, fields: TProcRequest['fields'], extra: Partial<TProcRequest> = {}): TProcRequest =>
  ({ op: 'proc', pid, fields, ...extra });
const rec = (pid: number, patch: Partial<IAgentProc> = {}): IAgentProc => ({ pid, gone: false, argv: ['node'], ...patch });

describe('identical reads of one pid share one read', () => {
  it('two identical reads send once; each caller gets its own copy', async () => {
    const h = harness();
    const a = h.read(req(77, ['argv', 'state']));
    const b = h.read(req(77, ['state', 'argv']));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].answerMs).toBe(ANSWER_MS);
    h.sent[0].answer(rec(77));
    await settle();
    expect(a.value).toEqual(rec(77));
    expect(b.value).toEqual(rec(77));
    expect(a.value).not.toBe(b.value);
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('the key: fields and env names in any order are one read; another start time or pid is another', () => {
    expect(procFlightKey(req(7, ['env', 'argv'], { env: ['TMUX', 'PMUX_TAB_ID'] })))
      .toBe(procFlightKey(req(7, ['argv', 'env'], { env: ['PMUX_TAB_ID', 'TMUX'] })));
    expect(procFlightKey(req(7, ['argv'], { expectStart: '1' }))).not.toBe(procFlightKey(req(7, ['argv'], { expectStart: '2' })));
    expect(procFlightKey(req(7, ['argv']))).not.toBe(procFlightKey(req(7, ['argv'], { expectStart: '2' })));
    expect(procFlightKey(req(7, ['argv']))).not.toBe(procFlightKey(req(8, ['argv'])));
  });

  it('reads of other pids, and reads of one pid with no argv or env, go at once', async () => {
    const h = harness();
    h.read(req(77, ['state']));
    h.read(req(77, ['ppid']));
    h.read(req(78, ['argv']));
    h.read(req(79, ['env'], { env: ['TMUX'] }));
    expect(h.sent.map(({ request }) => [request.pid, request.fields])).toEqual([[77, ['state']], [77, ['ppid']], [78, ['argv']], [79, ['env']]]);
  });
});

describe('a different read of a pid waits behind its argv or env read', () => {
  it('waits while the argv read is in flight, and goes when it answers', async () => {
    const h = harness();
    const first = h.read(req(77, ['argv']));
    const second = h.read(req(77, ['state', 'env'], { env: ['PMUX_TAB_ID'] }));
    expect(h.sent).toHaveLength(1);
    await h.advance(100);
    h.sent[0].answer(rec(77));
    await settle();
    expect(first.value).toEqual(rec(77));
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].request.fields).toEqual(['state', 'env']);
    // it goes with what is left of its own deadline
    expect(h.sent[1].answerMs).toBe(ANSWER_MS - 100);
    h.sent[1].answer(rec(77, { state: 'S' }));
    await settle();
    expect(second.value).toEqual(rec(77, { state: 'S' }));
  });

  it('a read of a pid in D state holds one read: an identical read joins it, a different one waits, each fails only at its own deadline', async () => {
    const h = harness();
    const proofA = h.read(req(77, ['argv']));
    await h.advance(ANSWER_MS);
    // the first read reaches its deadline: it fails, and the runner still holds it
    const endHold = h.sent[0].hold();
    await settle();
    expect(proofA.error).toMatchObject({ code: 'ETIMEDOUT' });
    const proofB = h.read(req(77, ['argv']));
    const proofC = h.read(req(77, ['env'], { env: ['PMUX_TAB_ID'] }));
    await h.advance(ANSWER_MS - 1);
    expect(h.sent).toHaveLength(1);
    expect(proofB.error).toBeUndefined();
    await h.advance(1);
    expect(proofB.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(proofC.error).toMatchObject({ code: 'ETIMEDOUT' });
    // one read held for the pid however many proofs read it
    expect(h.sent).toHaveLength(1);
    expect(h.flights.flightsOf(77)).toBe(1);
    // the hold ends (a late answer): no caller waits, so nothing goes again, and the pid is forgotten
    endHold();
    await settle();
    expect(h.sent).toHaveLength(1);
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('when a held read ends, its callers that still wait send it again, and the reads behind it go after that', async () => {
    const h = harness();
    h.read(req(77, ['argv']));
    await h.advance(ANSWER_MS);
    const endHold = h.sent[0].hold();
    await settle();
    const joined = h.read(req(77, ['argv']));
    const behind = h.read(req(77, ['env'], { env: ['TMUX'] }));
    await h.advance(1_000);
    endHold();
    await settle();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].request.fields).toEqual(['argv']);
    expect(h.sent[1].answerMs).toBe(ANSWER_MS - 1_000);
    h.sent[1].answer(rec(77));
    await settle();
    expect(joined.value).toEqual(rec(77));
    expect(h.sent).toHaveLength(3);
    expect(h.sent[2].request.fields).toEqual(['env']);
    h.sent[2].answer(rec(77, { env: { TMUX: [] } }));
    await settle();
    expect(behind.value).toEqual(rec(77, { env: { TMUX: [] } }));
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('an error that is no hold fails every caller of that read, and the reads behind it go', async () => {
    const h = harness();
    const a = h.read(req(77, ['argv']));
    const b = h.read(req(77, ['argv']));
    const behind = h.read(req(77, ['env'], { env: ['TMUX'] }));
    expect(h.sent).toHaveLength(1);
    h.sent[0].fail(Object.assign(new Error('no runner is connected'), { code: 'ERUNNERDOWN' }));
    await settle();
    expect(a.error).toMatchObject({ code: 'ERUNNERDOWN' });
    expect(b.error).toMatchObject({ code: 'ERUNNERDOWN' });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].request.fields).toEqual(['env']);
    expect(behind.error).toBeUndefined();
  });

  it('a read behind another stays behind while a second argv or env read of the pid is in flight', async () => {
    const h = harness();
    h.read(req(77, ['argv']));
    h.read(req(77, ['env'], { env: ['TMUX'] }));
    expect(h.sent).toHaveLength(1);
    // the env read goes when the argv read answers; a new argv read now waits behind the env read
    h.sent[0].answer(rec(77));
    await settle();
    expect(h.sent.map(({ request }) => request.fields)).toEqual([['argv'], ['env']]);
    const behindEnv = h.read(req(77, ['argv', 'comm']));
    expect(h.sent.map(({ request }) => request.fields)).toEqual([['argv'], ['env']]);
    expect(behindEnv.value).toBeUndefined();
  });
});

// #223 r1 (5), the lead's ruling 3 amended: only a read that takes the target's memory lock (argv, env) waits behind a
// held argv or env read of the same pid. State, startTime, ppid, pgid, children, cwd and comm take their own slot.
describe('a read that takes no memory lock never waits', () => {
  it('behind a held argv read: state, startTime, ppid, pgid, children, cwd and comm go at once; env waits', async () => {
    const h = harness();
    h.read(req(77, ['argv']));
    await h.advance(ANSWER_MS);
    const endHold = h.sent[0].hold();
    await settle();
    const quick = (['state', 'startTime', 'ppid', 'pgid', 'children', 'cwd', 'comm'] as const).map((field) => h.read(req(77, [field])));
    const both = h.read(req(77, ['state', 'cwd', 'comm']));
    const env = h.read(req(77, ['env'], { env: ['TMUX'] }));
    expect(h.sent.slice(1).map(({ request }) => request.fields)).toEqual([['state'], ['startTime'], ['ppid'], ['pgid'], ['children'], ['cwd'], ['comm'], ['state', 'cwd', 'comm']]);
    h.sent.slice(1).forEach((sent) => sent.answer(rec(77, { argv: undefined, [sent.request.fields[0]]: null })));
    await settle();
    expect(quick.every((read) => read.value !== undefined)).toBe(true);
    expect(both.value).toBeDefined();
    // the env read still waits behind the held argv read, and goes when the hold ends
    expect(env.value).toBeUndefined();
    expect(env.error).toBeUndefined();
    endHold();
    await settle();
    expect(h.sent.at(-1)!.request.fields).toEqual(['env']);
  });
});

// #223 r1 (4): a caller whose deadline passed leaves its read; a held read keeps no caller that gave up.
describe('an expired caller leaves its read', () => {
  it('identical reads that join a held read and expire leave no waiter behind', async () => {
    const h = harness();
    h.read(req(77, ['argv']));
    await h.advance(ANSWER_MS);
    const endHold = h.sent[0].hold();
    await settle();
    for (let i = 0; i < 20; i += 1) {
      const proof = h.read(req(77, ['argv']));
      expect(h.flights.waitersOf(77)).toBe(1);
      await h.advance(ANSWER_MS);
      expect(proof.error).toMatchObject({ code: 'ETIMEDOUT' });
      expect(h.flights.waitersOf(77)).toBe(0);
    }
    expect(h.sent).toHaveLength(1);
    expect(h.flights.flightsOf(77)).toBe(1);
    endHold();
    await settle();
    expect(h.sent).toHaveLength(1);
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('a read behind a held read that expires leaves the queue', async () => {
    const h = harness();
    h.read(req(77, ['argv']));
    await h.advance(ANSWER_MS);
    h.sent[0].hold();
    await settle();
    const behind = h.read(req(77, ['env'], { env: ['TMUX'] }));
    expect(h.flights.waitersOf(77)).toBe(1);
    await h.advance(ANSWER_MS);
    expect(behind.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(h.flights.waitersOf(77)).toBe(0);
  });
});

// #223 r1 (3): a read that never went out by its deadline goes again for its callers whose deadline is later.
describe('a read that was never sent', () => {
  it('a caller that joined later keeps its own deadline: the read goes again for it alone', async () => {
    const h = harness();
    const first = h.read(req(77, ['argv']));
    await h.advance(1_000);
    const later = h.read(req(77, ['argv']));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].answerMs).toBe(ANSWER_MS);
    await h.advance(ANSWER_MS - 1_000);
    h.sent[0].unsent();
    await settle();
    expect(first.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(later.error).toBeUndefined();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].answerMs).toBe(1_000);
    h.sent[1].answer(rec(77));
    await settle();
    expect(later.value).toEqual(rec(77));
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('with no caller left, nothing goes again; a read behind it with the same deadline fails at it too', async () => {
    const h = harness();
    const first = h.read(req(77, ['argv']));
    const behind = h.read(req(77, ['env'], { env: ['TMUX'] }));
    await h.advance(ANSWER_MS);
    h.sent[0].unsent();
    await settle();
    expect(first.error).toMatchObject({ code: 'ETIMEDOUT' });
    // the read behind had the same deadline: it failed at it too, so nothing more goes
    expect(behind.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(h.sent).toHaveLength(1);
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('an unsent error at the deadline, before the caller\'s own timer: the caller fails and nothing goes again', async () => {
    const h = harness();
    let unsent = () => {};
    // made before the read, so at the deadline it fires before the caller's own timer
    h.clock.setTimeout(() => unsent(), ANSWER_MS);
    const first = h.read(req(77, ['argv']));
    unsent = () => h.sent[0].unsent();
    await h.advance(ANSWER_MS);
    expect(first.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(h.sent).toHaveLength(1);
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('an ETIMEDOUT the runner answered (sent, not held) fails every caller and goes nowhere again', async () => {
    const h = harness();
    const first = h.read(req(77, ['argv']));
    await h.advance(1_000);
    const later = h.read(req(77, ['argv']));
    h.sent[0].fail(Object.assign(new Error('the runner said so'), { code: 'ETIMEDOUT' }));
    await settle();
    expect(first.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(later.error).toMatchObject({ code: 'ETIMEDOUT' });
    expect(h.sent).toHaveLength(1);
  });
});
