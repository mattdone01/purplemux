import { EventEmitter } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { encodeFrame, FrameReader, MAX_WATCHES, ProtocolError, type IWatchWire, PROTOCOL_VERSION } from '@/lib/agent-side/protocol';
import { runRunnerSession, startRunner } from '@/lib/agent-side/runner';
import { startRunnerServer } from '@/lib/agent-side/runner-server';
import {
  RunnerAgentSide,
  RunnerConnection,
  RUNNER_TIMINGS,
  UNWATCH_RETRY_MS,
  type IRunnerSocket,
  type IRunnerTimings,
} from '@/lib/agent-side/runner-side';
import { RunnerWatchHost, WATCH_LOST_ARMING_CODE } from '@/lib/agent-side/runner-watch-host';
import { WATCH_BUSY_RETRY_MS } from '@/lib/agent-side/runner-watch';
import type { IAgentSide, IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';

// S5c-3: watches through the runner (S5 Q2 ruling (a)). The runner sends content-free events, one pending bit per watch
// a tick; the server checks each event against the watches armed on the connection, merges identical watches, and arms
// every watch again on each new runner, with one onChange per subscriber for each arm after the first.

class FakeSocket extends EventEmitter implements IRunnerSocket {
  readonly sent: Record<string, unknown>[] = [];
  destroyed = false;
  private readonly reader = new FrameReader();

  write(data: Buffer): boolean {
    this.sent.push(...this.reader.push(data));
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }

  feed(message: object): void {
    this.emit('data', encodeFrame(message));
  }

  requests(op: string): Record<string, unknown>[] {
    return this.sent.filter((frame) => frame.t === 'req' && frame.op === op);
  }
}

type TLogLine = [string, Record<string, unknown>];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** A runner side with a fake runner attached, as runner-server attaches one at its hello. */
const fakeRunner = (side: RunnerAgentSide = new RunnerAgentSide(), timings: Partial<IRunnerTimings> = {}) => {
  const socket = new FakeSocket();
  const logs: TLogLine[] = [];
  // The connection keeps this object, so a test may change a timing midway (R2-2).
  const live: IRunnerTimings = { ...RUNNER_TIMINGS, ...timings };
  const connection = new RunnerConnection(socket, 4242, (event, fields) => logs.push([event, fields]), live);
  connection.onReady(() => side.attach(connection));
  connection.onClose(() => side.detach(connection));
  cleanups.push(() => connection.close('test end'));
  socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
  return { side, socket, connection, logs, timings: live };
};

const dropReason = (logs: TLogLine[]): unknown => logs.find(([event]) => event === 'runner-dropped')?.[1].reason;

const FILE: IAgentWatchRequest = { path: '/home/agent/t.jsonl', kind: 'file' };

describe('the server side of a runner watch (a fake runner)', () => {
  it('arms one watch, settles ready on the ok, and calls onChange with no argument for each event', async () => {
    const { side, socket } = fakeRunner();
    const onChange = vi.fn();
    const watch = side.watch(FILE, { onChange });
    expect(socket.requests('watch')).toEqual([]);
    await turn();
    const [request] = socket.requests('watch');
    expect(request).toEqual({ t: 'req', op: 'watch', id: expect.any(Number), w: expect.any(Number), path: FILE.path, kind: 'file' });
    socket.feed({ t: 'res', id: request.id, ok: true });
    await watch.ready;
    expect(onChange).not.toHaveBeenCalled();
    socket.feed({ t: 'chg', w: request.w });
    socket.feed({ t: 'chg', w: request.w });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange.mock.calls.every((args) => args.length === 0)).toBe(true);
  });

  it('accepts an event in the same chunk as the ok answer, and delivers it (one armed state, r1 F2)', async () => {
    const { side, socket, logs } = fakeRunner();
    const onChange = vi.fn();
    const watch = side.watch(FILE, { onChange });
    await turn();
    const [request] = socket.requests('watch');
    socket.emit('data', Buffer.concat([encodeFrame({ t: 'res', id: request.id, ok: true }), encodeFrame({ t: 'chg', w: request.w })]));
    await watch.ready;
    expect(dropReason(logs)).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(1);
    socket.feed({ t: 'chg', w: request.w });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['an event for a watch never armed', (w: number) => ({ t: 'chg', w: w + 98 }), /^watch \d+ is not armed$/],
    ['an event before the ok answer', (w: number) => ({ t: 'chg', w }), /^watch \d+ is not armed$/],
    ['an event with an extra key', (w: number) => ({ t: 'chg', w, path: '/etc/shadow' }), /^unknown key path$/],
    ['an event with a watch id that is not an integer', () => ({ t: 'lost', w: 1.5 }), /^bad watch id$/],
  ])('%s drops the runner', async (_name, lie, reason) => {
    const { side, socket, logs } = fakeRunner();
    const onChange = vi.fn();
    side.watch(FILE, { onChange });
    await turn();
    const [request] = socket.requests('watch');
    socket.feed(lie(request.w as number));
    expect(String(dropReason(logs))).toMatch(reason);
    expect(socket.destroyed).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('merges identical watches: one runner watch, every subscriber called, one unwatch after the last close', async () => {
    const { side, socket } = fakeRunner();
    const first = vi.fn();
    const second = vi.fn();
    const a = side.watch(FILE, { onChange: first });
    const b = side.watch({ ...FILE }, { onChange: second });
    const other = side.watch({ path: '/home/agent', kind: 'dir', name: 't.jsonl' }, { onChange: vi.fn() });
    await turn();
    const requests = socket.requests('watch');
    expect(requests).toHaveLength(2);
    const fileWatch = requests.find((frame) => frame.kind === 'file')!;
    for (const frame of requests) socket.feed({ t: 'res', id: frame.id, ok: true });
    await Promise.all([a.ready, b.ready, other.ready]);
    // A subscriber that joins an armed watch is ready at once, with no new request.
    const late = vi.fn();
    const c = side.watch(FILE, { onChange: late });
    await c.ready;
    expect(socket.requests('watch')).toHaveLength(2);
    socket.feed({ t: 'chg', w: fileWatch.w });
    expect([first, second, late].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
    a.close();
    c.close();
    expect(socket.requests('unwatch')).toEqual([]);
    socket.feed({ t: 'chg', w: fileWatch.w });
    expect([first, second, late].map((fn) => fn.mock.calls.length)).toEqual([1, 2, 1]);
    b.close();
    expect(socket.requests('unwatch')).toEqual([{ t: 'req', op: 'unwatch', id: expect.any(Number), w: fileWatch.w }]);
  });

  it('ignores an event for a closing watch until the unwatch answer; after it, the event is a lie', async () => {
    const { side, socket, logs } = fakeRunner();
    const onChange = vi.fn();
    const watch = side.watch(FILE, { onChange });
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'res', id: request.id, ok: true });
    await watch.ready;
    watch.close();
    const [unwatch] = socket.requests('unwatch');
    socket.feed({ t: 'chg', w: request.w });
    socket.feed({ t: 'lost', w: request.w });
    expect(socket.destroyed).toBe(false);
    socket.feed({ t: 'res', id: unwatch.id, ok: true });
    await turn();
    socket.feed({ t: 'chg', w: request.w });
    expect(dropReason(logs)).toBe(`watch ${request.w} is not armed`);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('a refusal rejects ready for every subscriber (ENOENT), and no handler runs', async () => {
    const { side, socket } = fakeRunner();
    const handlers = { onChange: vi.fn(), onLost: vi.fn() };
    const a = side.watch(FILE, handlers);
    const b = side.watch(FILE, handlers);
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'res', id: request.id, ok: false, err: { message: 'no such file', code: 'ENOENT' } });
    await expect(a.ready).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(b.ready).rejects.toMatchObject({ code: 'ENOENT' });
    expect(handlers.onChange).not.toHaveBeenCalled();
    expect(handlers.onLost).not.toHaveBeenCalled();
    // The next watch of the path asks the runner again.
    side.watch(FILE, handlers);
    await turn();
    expect(socket.requests('watch')).toHaveLength(2);
  });

  it('a lost event calls each onLost once; the watch is gone, and a new one is a new runner watch', async () => {
    const { side, socket } = fakeRunner();
    const handlers = { onChange: vi.fn(), onLost: vi.fn() };
    const watch = side.watch(FILE, handlers);
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'res', id: request.id, ok: true });
    await watch.ready;
    socket.feed({ t: 'lost', w: request.w });
    expect(handlers.onLost).toHaveBeenCalledTimes(1);
    watch.close();
    expect(socket.requests('unwatch')).toEqual([]);
    side.watch(FILE, handlers);
    await turn();
    const again = socket.requests('watch');
    expect(again).toHaveLength(2);
    expect(again[1].w).not.toBe(request.w);
  });

  it('refuses a watch past the cap (ELIMIT) with no request; a merged watch still joins', async () => {
    const { side, socket } = fakeRunner();
    for (let i = 0; i < MAX_WATCHES; i += 1) side.watch({ path: `/home/agent/f${i}`, kind: 'file' }, { onChange: () => {} });
    const over = side.watch({ path: '/home/agent/over', kind: 'file' }, { onChange: () => {} });
    await expect(over.ready).rejects.toMatchObject({ code: 'ELIMIT' });
    const merged = side.watch({ path: '/home/agent/f0', kind: 'file' }, { onChange: () => {} });
    await turn();
    // 64 go out at once; the rest wait for a slot. The over-cap watch never does.
    expect(socket.requests('watch').some((frame) => frame.path === '/home/agent/over')).toBe(false);
    merged.close();
  });

  it('refuses a bad request as the local side does, with no request', async () => {
    const { side, socket } = fakeRunner();
    const refusals: unknown[] = [];
    for (const request of [
      { path: 'relative', kind: 'file' },
      { path: '/a/../b', kind: 'file' },
      { path: '/a', kind: 'link' },
      { path: '/a', kind: 'file', name: 'x' },
      { path: '/a', kind: 'dir', name: '../x' },
    ] as IAgentWatchRequest[]) {
      const runnerRefusal = await side.watch(request, { onChange: () => {} }).ready.then(() => null, (error: Error) => error);
      const localRefusal = await LOCAL_AGENT_SIDE.watch(request, { onChange: () => {} }).ready.then(() => null, (error: Error) => error);
      expect(runnerRefusal).toBeInstanceOf(TypeError);
      expect((runnerRefusal as Error).message).toBe((localRefusal as Error).message);
      refusals.push(runnerRefusal);
    }
    await turn();
    expect(refusals).toHaveLength(5);
    expect(socket.requests('watch')).toEqual([]);
  });

  it('a new runner arms every watch again, and each subscriber gets one onChange for that arm', async () => {
    const side = new RunnerAgentSide();
    const one = fakeRunner(side);
    const first = vi.fn();
    const second = vi.fn();
    const a = side.watch(FILE, { onChange: first });
    const b = side.watch(FILE, { onChange: second });
    await turn();
    const [armed] = one.socket.requests('watch');
    one.socket.feed({ t: 'res', id: armed.id, ok: true });
    await Promise.all([a.ready, b.ready]);
    one.connection.close('takeover');
    // A subscriber that comes while no runner holds the watch waits for the next arm.
    const third = vi.fn();
    const c = side.watch(FILE, { onChange: third });
    const settled = vi.fn();
    void c.ready.then(settled);
    const two = fakeRunner(side);
    await turn();
    const [rearmed] = two.socket.requests('watch');
    expect(rearmed.w).not.toBe(armed.w);
    expect([first, second, third, settled].map((fn) => fn.mock.calls.length)).toEqual([0, 0, 0, 0]);
    two.socket.feed({ t: 'res', id: rearmed.id, ok: true });
    await c.ready;
    // One fire per arm: the subscribers of the first arm read again; the new one reads on its ready.
    expect([first, second, third].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 0]);
    // An event of the old runner's id is not this connection's.
    two.socket.feed({ t: 'chg', w: rearmed.w });
    expect([first, second, third].map((fn) => fn.mock.calls.length)).toEqual([2, 2, 1]);
  });

  it('with no runner a watch waits, then arms on the first runner and settles ready with no onChange', async () => {
    const side = new RunnerAgentSide();
    const onChange = vi.fn();
    const watch = side.watch(FILE, { onChange });
    const settled = vi.fn();
    void watch.ready.then(settled, settled);
    await turn();
    expect(settled).not.toHaveBeenCalled();
    const { socket } = fakeRunner(side);
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'res', id: request.id, ok: true });
    await watch.ready;
    expect(onChange).not.toHaveBeenCalled();
  });

  it('an arm with no answer in time ends with an unwatch, and a new arm starts', async () => {
    const { side, socket, logs } = fakeRunner(undefined, { fileAnswerMs: 30 });
    const onChange = vi.fn();
    const watch = side.watch(FILE, { onChange });
    await turn();
    const [late] = socket.requests('watch');
    while (socket.requests('watch').length < 2) await new Promise((resolve) => setTimeout(resolve, 2));
    expect(socket.requests('unwatch').map((frame) => frame.w)).toContain(late.w);
    const retry = socket.requests('watch')[1];
    expect(retry.w).not.toBe(late.w);
    // The late arm's events are ignored; the new arm settles ready.
    socket.feed({ t: 'chg', w: late.w });
    socket.feed({ t: 'res', id: retry.id, ok: true });
    await watch.ready;
    expect(dropReason(logs)).toBeUndefined();
    expect(onChange).not.toHaveBeenCalled();
    watch.close();
  });

  it('a handler that throws does not drop the runner or skip the other subscribers', async () => {
    const { side, socket } = fakeRunner();
    const after = vi.fn();
    side.watch(FILE, { onChange: () => { throw new Error('handler bug'); } });
    side.watch(FILE, { onChange: after });
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'res', id: request.id, ok: true });
    await turn();
    socket.feed({ t: 'chg', w: request.w });
    expect(after).toHaveBeenCalledTimes(1);
    expect(socket.destroyed).toBe(false);
  });

  it('r1 F1: an unwatch with no answer in time keeps the id closing: an honest event later does not drop the runner', async () => {
    const { side, socket, logs } = fakeRunner(undefined, { fileAnswerMs: 30 });
    const watch = side.watch(FILE, { onChange: vi.fn() });
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'res', id: request.id, ok: true });
    await watch.ready;
    watch.close();
    const [unwatch] = socket.requests('unwatch');
    await new Promise((resolve) => setTimeout(resolve, 60));
    socket.feed({ t: 'chg', w: request.w });
    socket.feed({ t: 'lost', w: request.w });
    expect(dropReason(logs)).toBeUndefined();
    // The late answer ends it: after that, an event for the id is a lie.
    socket.feed({ t: 'res', id: unwatch.id, ok: true });
    socket.feed({ t: 'chg', w: request.w });
    expect(dropReason(logs)).toBe(`watch ${request.w} is not armed`);
  });

  it('r1 F1: an arm and its unwatch, both past their deadline: the late events are ignored', async () => {
    const { side, socket, logs } = fakeRunner(undefined, { fileAnswerMs: 30 });
    const watch = side.watch(FILE, { onChange: vi.fn() });
    await turn();
    const [late] = socket.requests('watch');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(socket.requests('unwatch').map((frame) => frame.w)).toContain(late.w);
    socket.feed({ t: 'res', id: late.id, ok: true });
    socket.feed({ t: 'chg', w: late.w });
    expect(dropReason(logs)).toBeUndefined();
    watch.close();
  });

  it('r1 F2: a lost in the same read as the ok answer reaches onLost, and the next watch is a new runner watch', async () => {
    const { side, socket } = fakeRunner();
    const handlers = { onChange: vi.fn(), onLost: vi.fn() };
    const watch = side.watch(FILE, handlers);
    await turn();
    const [request] = socket.requests('watch');
    socket.emit('data', Buffer.concat([encodeFrame({ t: 'res', id: request.id, ok: true }), encodeFrame({ t: 'lost', w: request.w })]));
    await watch.ready;
    expect(handlers.onLost).toHaveBeenCalledTimes(1);
    const second = side.watch(FILE, { onChange: vi.fn() });
    await turn();
    expect(socket.requests('watch')).toHaveLength(2);
    second.close();
  });

  it.each(['ERUNNERLOST', 'ERUNNERDOWN', 'ETIMEDOUT', 'EAGAIN'])(
    'r1 F4: a %s the runner sends is its refusal: ready rejects, and nothing arms again',
    async (code) => {
      const { side, socket } = fakeRunner();
      const watch = side.watch(FILE, { onChange: vi.fn() });
      await turn();
      const [request] = socket.requests('watch');
      socket.feed({ t: 'res', id: request.id, ok: false, err: { message: 'from the runner', code } });
      await expect(watch.ready).rejects.toMatchObject({ code });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(socket.requests('watch')).toHaveLength(1);
    },
  );

  it('r1 F4: a full queue (this server\'s EAGAIN) is not a refusal: the arm is tried again later', async () => {
    const { side, socket, connection } = fakeRunner();
    const calls: Promise<unknown>[] = [];
    // 64 in flight and the queue full.
    for (let i = 0; i < 64 + 4096; i += 1) {
      const call = connection.exec({ file: 'x', args: [], timeoutMs: 60_000, maxBuffer: 16, encoding: 'buffer' });
      call.catch(() => {});
      calls.push(call);
    }
    const settled = vi.fn();
    const watch = side.watch(FILE, { onChange: vi.fn() });
    void watch.ready.then(settled, settled);
    await turn();
    expect(socket.requests('watch')).toEqual([]);
    // Answer every exec as it goes out, so the queue empties.
    const answered = new Set<unknown>();
    while (connection.inFlight > 0) {
      for (const frame of socket.requests('exec')) {
        if (answered.has(frame.id)) continue;
        answered.add(frame.id);
        socket.feed({ t: 'res', id: frame.id, ok: true });
      }
    }
    expect(answered.size).toBe(64 + 4096);
    await new Promise((resolve) => setTimeout(resolve, WATCH_BUSY_RETRY_MS + 100));
    expect(settled).not.toHaveBeenCalled();
    const [request] = socket.requests('watch');
    expect(request).toBeDefined();
    socket.feed({ t: 'res', id: request.id, ok: true });
    await watch.ready;
    watch.close();
  }, 10_000);

  /** `count` execs that hold the runner's slots and then its queue; returns a function that answers every one sent. */
  const clog = (socket: FakeSocket, connection: RunnerConnection, count: number) => {
    for (let i = 0; i < count; i += 1) {
      connection.exec({ file: 'x', args: [], timeoutMs: 60_000, maxBuffer: 16, encoding: 'buffer' }).catch(() => {});
    }
    const answered = new Set<unknown>();
    return () => {
      for (let more = true; more;) {
        more = false;
        for (const frame of socket.requests('exec')) {
          if (answered.has(frame.id)) continue;
          answered.add(frame.id);
          more = true;
          socket.feed({ t: 'res', id: frame.id, ok: true });
        }
      }
    };
  };

  it('r2 R2-1: an unwatch the full queue refused keeps the id closing, is sent again, and only its answer ends it', async () => {
    const { side, socket, connection, logs } = fakeRunner();
    const watch = side.watch(FILE, { onChange: vi.fn() });
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'res', id: request.id, ok: true });
    await watch.ready;
    const drain = clog(socket, connection, 64 + 4096);
    watch.close();
    await turn();
    expect(socket.requests('unwatch')).toEqual([]);
    // The runner still holds the watch: its honest events are ignored, never a lie.
    socket.feed({ t: 'chg', w: request.w });
    socket.feed({ t: 'lost', w: request.w });
    expect(dropReason(logs)).toBeUndefined();
    drain();
    await new Promise((resolve) => setTimeout(resolve, UNWATCH_RETRY_MS + 100));
    const [unwatch] = socket.requests('unwatch');
    expect(unwatch).toMatchObject({ w: request.w });
    socket.feed({ t: 'chg', w: request.w });
    expect(dropReason(logs)).toBeUndefined();
    socket.feed({ t: 'res', id: unwatch.id, ok: true });
    await turn();
    expect(connection.watchCount).toBe(0);
    socket.feed({ t: 'chg', w: request.w });
    expect(dropReason(logs)).toBe(`watch ${request.w} is not armed`);
  }, 10_000);

  it('r2 R2-2: an arm whose deadline passes in the queue sends no unwatch and keeps no id; the ids stay bounded', async () => {
    const { side, socket, connection, timings } = fakeRunner(undefined, { fileAnswerMs: 20 });
    const drain = clog(socket, connection, 64);
    const watch = side.watch(FILE, { onChange: vi.fn() });
    // Several deadlines pass while the arm waits in the queue; each arm again is a new id, and the old one is gone.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(connection.watchCount).toBe(1);
    // The arm that the drain lets out must not meet its deadline after it is sent: under load more than 20 ms can pass
    // before the check below, and a sent arm past its deadline is ended with an unwatch (later_flake_load_timing). So
    // the next arm gets a long deadline, and the wait lets the queued arm's 20 ms pass first: that arm goes again.
    timings.fileAnswerMs = 60_000;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(socket.requests('watch')).toEqual([]);
    drain();
    await turn();
    expect(socket.requests('unwatch')).toEqual([]);
    const sent = socket.requests('watch');
    expect(sent).toHaveLength(1);
    socket.feed({ t: 'res', id: sent[0].id, ok: true });
    await watch.ready;
    watch.close();
  });

  it('output or a value for a watch call is a lie', async () => {
    const { side, socket, logs } = fakeRunner();
    side.watch(FILE, { onChange: () => {} });
    await turn();
    const [request] = socket.requests('watch');
    socket.feed({ t: 'out', id: request.id, fd: 1, b64: 'aGk=' });
    expect(dropReason(logs)).toBe(`output for watch request ${request.id}`);
  });
});

/** A side whose watches a test arms, refuses and fires by hand. */
const handSide = () => {
  const made: Array<{ request: IAgentWatchRequest; handlers: IAgentWatchHandlers; arm: () => void; refuse: (code: string) => void; closed: boolean }> = [];
  const side = {
    watch: (request: IAgentWatchRequest, handlers: IAgentWatchHandlers) => {
      let arm!: () => void;
      let refuse!: (code: string) => void;
      const ready = new Promise<void>((resolve, reject) => {
        arm = resolve;
        refuse = (code) => reject(Object.assign(new Error(code), { code }));
      });
      const entry = { request, handlers, arm, refuse, closed: false };
      made.push(entry);
      return { ready, close: () => { entry.closed = true; } };
    },
  } as unknown as IAgentSide;
  return { side, made };
};

const wireError = (error: unknown) => ({ message: String((error as Error).message), code: (error as NodeJS.ErrnoException).code });

const watchWire = (id: number, w: number, extra: Partial<IWatchWire> = {}): IWatchWire =>
  ({ t: 'req', op: 'watch', id, w, path: '/home/agent/t.jsonl', kind: 'file', ...extra });

describe('the runner side of a watch', () => {
  it('sends events only after the ok answer, one per tick however many come', async () => {
    vi.useFakeTimers();
    const { side, made } = handSide();
    const sent: Record<string, unknown>[] = [];
    const host = new RunnerWatchHost(side, (message) => sent.push(message as Record<string, unknown>), wireError);
    const answered = host.watch(watchWire(1, 7));
    made[0].handlers.onChange();
    made[0].handlers.onChange();
    await vi.advanceTimersByTimeAsync(20);
    expect(sent).toEqual([]);
    made[0].arm();
    await answered;
    expect(sent).toEqual([{ t: 'res', id: 1, ok: true }]);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.slice(1)).toEqual([{ t: 'chg', w: 7 }]);
    // 5,000 events in one second: at most one chg a tick (Q2 (iv)).
    sent.length = 0;
    for (let ms = 0; ms < 1_000; ms += 1) {
      for (let i = 0; i < 5; i += 1) made[0].handlers.onChange();
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(sent.every((frame) => frame.t === 'chg' && frame.w === 7 && Object.keys(frame).length === 2)).toBe(true);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.length).toBeLessThanOrEqual(101);
  });

  it('answers a refusal with its code, and holds nothing', async () => {
    const { side, made } = handSide();
    const sent: Record<string, unknown>[] = [];
    const host = new RunnerWatchHost(side, (message) => sent.push(message as Record<string, unknown>), wireError);
    const answered = host.watch(watchWire(1, 7));
    made[0].refuse('EACCES');
    await answered;
    expect(sent).toEqual([{ t: 'res', id: 1, ok: false, err: { message: 'EACCES', code: 'EACCES' } }]);
    expect(host.size).toBe(0);
  });

  it('an unwatch while it arms ends it: the watch is closed when it arms, and no event goes out', async () => {
    vi.useFakeTimers();
    const { side, made } = handSide();
    const sent: Record<string, unknown>[] = [];
    const host = new RunnerWatchHost(side, (message) => sent.push(message as Record<string, unknown>), wireError);
    const answered = host.watch(watchWire(1, 7));
    made[0].handlers.onChange();
    host.unwatch({ t: 'req', op: 'unwatch', id: 2, w: 7 });
    made[0].arm();
    await answered;
    made[0].handlers.onChange();
    made[0].handlers.onLost?.();
    await vi.advanceTimersByTimeAsync(50);
    expect(made[0].closed).toBe(true);
    expect(sent).toEqual([{ t: 'res', id: 2, ok: true }, { t: 'res', id: 1, ok: true }]);
  });

  it('sends lost once for an armed watch, and forgets it', async () => {
    const { side, made } = handSide();
    const sent: Record<string, unknown>[] = [];
    const host = new RunnerWatchHost(side, (message) => sent.push(message as Record<string, unknown>), wireError);
    const answered = host.watch(watchWire(1, 7));
    made[0].arm();
    await answered;
    made[0].handlers.onLost?.();
    made[0].handlers.onLost?.();
    expect(sent.slice(1)).toEqual([{ t: 'lost', w: 7 }]);
    expect(host.size).toBe(0);
    // An unwatch for a watch already lost is answered ok.
    host.unwatch({ t: 'req', op: 'unwatch', id: 2, w: 7 });
    expect(sent.at(-1)).toEqual({ t: 'res', id: 2, ok: true });
  });

  it('r1 F5: a watch the side ends while it arms is answered with an error, never an ok', async () => {
    const { side, made } = handSide();
    const sent: Record<string, unknown>[] = [];
    const host = new RunnerWatchHost(side, (message) => sent.push(message as Record<string, unknown>), wireError);
    const answered = host.watch(watchWire(1, 7));
    made[0].handlers.onLost?.();
    made[0].arm();
    await answered;
    expect(sent).toEqual([{ t: 'res', id: 1, ok: false, err: { message: 'the watch ended while it armed', code: WATCH_LOST_ARMING_CODE } }]);
    expect(made[0].closed).toBe(true);
    expect(host.size).toBe(0);
  });

  it('r1 F3: a watch id in use ends the runner session at once, while the first still arms', async () => {
    const { side } = handSide();
    const socketPath = `\0pmux-s5c3-dup-${process.pid}`;
    const accepted = new Promise<net.Socket>((resolve) => {
      const listener = net.createServer((socket) => resolve(socket));
      listener.listen(socketPath);
      cleanups.push(() => listener.close());
    });
    const runnerEnd = net.createConnection(socketPath);
    const serverEnd = await accepted;
    cleanups.push(() => { serverEnd.destroy(); runnerEnd.destroy(); });
    const logs: TLogLine[] = [];
    const session = runRunnerSession(runnerEnd, { log: (event, fields) => logs.push([event, fields]), side });
    serverEnd.write(encodeFrame(watchWire(1, 7)));
    serverEnd.write(encodeFrame(watchWire(2, 7)));
    await session;
    expect(logs).toEqual([['runner-protocol-error', { reason: 'watch 7 is already in use' }]]);
  });

  it('refuses past the cap with ELIMIT, and a watch id in use breaks the protocol', async () => {
    const { side, made } = handSide();
    const sent: Record<string, unknown>[] = [];
    const host = new RunnerWatchHost(side, (message) => sent.push(message as Record<string, unknown>), wireError);
    for (let w = 1; w <= MAX_WATCHES; w += 1) void host.watch(watchWire(w, w));
    await host.watch(watchWire(MAX_WATCHES + 1, MAX_WATCHES + 1));
    expect(sent).toEqual([{ t: 'res', id: MAX_WATCHES + 1, ok: false, err: { message: `the runner holds ${MAX_WATCHES} watches`, code: 'ELIMIT' } }]);
    expect(made).toHaveLength(MAX_WATCHES);
    expect(() => host.watch(watchWire(9_999, 1))).toThrow(ProtocolError);
    host.closeAll();
    expect(made.every((entry) => entry.closed)).toBe(true);
  });
});

describe.skipIf(process.platform !== 'linux')('a watch through a real runner (the local side behind it)', () => {
  const UID = process.getuid?.() ?? 0;
  let n = 0;
  let pidSeq = 80_000;

  const setUp = async () => {
    n += 1;
    const socketPath = `\0pmux-s5c3-test-${process.pid}-${n}`;
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid: (pidSeq += 1), uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-watch-')));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 't.jsonl');
    fs.writeFileSync(file, 'one\n');
    const start = () => {
      const handle = startRunner({ socketPath, log: () => {}, side: LOCAL_AGENT_SIDE, retryMs: 20 });
      cleanups.push(() => handle.stop());
      return handle;
    };
    const waitFor = async (check: () => boolean, ms = 5_000) => {
      const until = Date.now() + ms;
      while (!check()) {
        if (Date.now() > until) throw new Error('timed out');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    return { server, file, start, waitFor };
  };

  it('an append reaches onChange; a new runner arms it again and fires once, so a write in the gap is read', async () => {
    const { server, file, start, waitFor } = await setUp();
    const runner = start();
    await waitFor(() => server.side.live !== null);
    const onChange = vi.fn();
    const watch = server.side.watch({ path: file, kind: 'file' }, { onChange });
    await watch.ready;
    fs.appendFileSync(file, 'two\n');
    await waitFor(() => onChange.mock.calls.length > 0);
    runner.stop();
    await waitFor(() => server.side.live === null);
    const before = onChange.mock.calls.length;
    fs.appendFileSync(file, 'three\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onChange.mock.calls.length).toBe(before);
    start();
    await waitFor(() => onChange.mock.calls.length > before);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onChange.mock.calls.length).toBe(before + 1);
    watch.close();
  });

  it('a missing path rejects ENOENT, as on the local side', async () => {
    const { server, file, start, waitFor } = await setUp();
    start();
    await waitFor(() => server.side.live !== null);
    const missing = `${file}.none`;
    await expect(server.side.watch({ path: missing, kind: 'file' }, { onChange: () => {} }).ready).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(LOCAL_AGENT_SIDE.watch({ path: missing, kind: 'file' }, { onChange: () => {} }).ready).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
