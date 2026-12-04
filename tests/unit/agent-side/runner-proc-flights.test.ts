import { describe, expect, it } from 'vitest';
import type { TProcRequest } from '@/lib/agent-side/proc-wire';
import { procFlightKey, ProcFlights, type IProcFlightClock } from '@/lib/agent-side/runner-proc-flights';
import type { IAgentExecError, IAgentProc } from '@/lib/agent-side/types';

// later_runner_proc D3: identical reads of one pid share one read, a different read waits behind a held argv or env
// read inside its own deadline, and only a read that reaches its deadline fails.

const ANSWER_MS = 5_000;

/** A clock the test moves: timers fire in their order when it passes their time. */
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
}

const harness = () => {
  const sent: ISent[] = [];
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
    });
  }), ANSWER_MS, clock);
  /** A read whose outcome the test reads later, without an unhandled rejection. */
  const read = (request: TProcRequest) => {
    const outcome: { value?: IAgentProc; error?: NodeJS.ErrnoException } = {};
    void flights.read(request).then((value) => { outcome.value = value; }, (error: NodeJS.ErrnoException) => { outcome.error = error; });
    return outcome;
  };
  return { flights, sent, advance, read };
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
    const behind = h.read(req(77, ['state']));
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
    expect(h.sent[2].request.fields).toEqual(['state']);
    h.sent[2].answer(rec(77, { state: 'R' }));
    await settle();
    expect(behind.value).toEqual(rec(77, { state: 'R' }));
    expect(h.flights.flightsOf(77)).toBe(0);
  });

  it('an error that is no hold fails every caller of that read, and the reads behind it go', async () => {
    const h = harness();
    const a = h.read(req(77, ['argv']));
    const b = h.read(req(77, ['argv']));
    const behind = h.read(req(77, ['cwd']));
    h.sent[0].fail(Object.assign(new Error('no runner is connected'), { code: 'ERUNNERDOWN' }));
    await settle();
    expect(a.error).toMatchObject({ code: 'ERUNNERDOWN' });
    expect(b.error).toMatchObject({ code: 'ERUNNERDOWN' });
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].request.fields).toEqual(['cwd']);
    expect(behind.error).toBeUndefined();
  });

  it('a read behind another stays behind while a second argv or env read of the pid is in flight', async () => {
    const h = harness();
    h.read(req(77, ['argv']));
    h.read(req(77, ['state']));
    expect(h.sent).toHaveLength(1);
    // the state read goes when the argv read answers; a new env read arriving now waits behind nothing but itself
    h.sent[0].answer(rec(77));
    await settle();
    expect(h.sent.map(({ request }) => request.fields)).toEqual([['argv'], ['state']]);
    h.read(req(77, ['env'], { env: ['TMUX'] }));
    const behindEnv = h.read(req(77, ['comm']));
    expect(h.sent.map(({ request }) => request.fields)).toEqual([['argv'], ['state'], ['env']]);
    expect(behindEnv.value).toBeUndefined();
  });
});
