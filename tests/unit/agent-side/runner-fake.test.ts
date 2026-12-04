import { EventEmitter } from 'events';
import { afterEach, describe, expect, it } from 'vitest';
import { checkRunnerMessage, encodeFrame, FrameReader, MAX_CHUNK_BYTES, MAX_IN_FLIGHT } from '@/lib/agent-side/protocol';
import { MAX_QUEUED, RunnerConnection, RUNNER_TIMINGS, type IRunnerSocket, type IRunnerTimings } from '@/lib/agent-side/runner-side';

// A runner that lies (S5c; design §R3-5): the server treats every byte from the runner as data, checks every frame,
// and drops the connection on the first one that breaks the protocol. Here a fake runner is an in-memory socket, so a
// test sends any bytes it likes. Paths in file-call answers (`..`, an absolute path, a symlink) come with the file
// calls (S5c-2); for exec, a path in the output is only text.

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

  /** The runner sends this. */
  feed(message: object | Buffer): void {
    this.emit('data', Buffer.isBuffer(message) ? message : encodeFrame(message));
  }
}

type TLogLine = [string, Record<string, unknown>];
const open: RunnerConnection[] = [];
afterEach(() => {
  for (const connection of open.splice(0)) connection.close('test end');
});

const connect = (timings: Partial<IRunnerTimings> = {}, hello = true) => {
  const socket = new FakeSocket();
  const logs: TLogLine[] = [];
  const connection = new RunnerConnection(socket, 4242, (event, fields) => logs.push([event, fields]), { ...RUNNER_TIMINGS, ...timings });
  open.push(connection);
  if (hello) socket.feed({ t: 'hello', v: 1 });
  return { socket, connection, logs };
};

const dropReason = (logs: TLogLine[]): unknown => logs.find(([e]) => e === 'runner-dropped')?.[1].reason;

const execOne = (connection: RunnerConnection, maxBuffer = 16) =>
  connection.exec({ file: 'x', args: [], timeoutMs: 1_000, maxBuffer, encoding: 'buffer' });

describe('a fake runner: every lie drops the connection, and the open call rejects', () => {
  it.each([
    ['output for an id that is not open', { t: 'out', id: 99, fd: 1, b64: 'aGk=' }, 'id 99 is not an open request'],
    ['an answer for an id that is not open', { t: 'res', id: 99, ok: true }, 'id 99 is not an open request'],
    ['a second hello', { t: 'hello', v: 1 }, 'a second hello'],
    ['an answer with an extra key', { t: 'res', id: 1, ok: true, path: '/etc/shadow' }, 'unknown key path'],
    ['an error code that is a path', { t: 'res', id: 1, ok: false, err: { message: 'm', code: '../../etc' } }, 'bad err.code'],
    ['a chunk over 64 KiB', { t: 'out', id: 1, fd: 1, b64: Buffer.alloc(MAX_CHUNK_BYTES + 1).toString('base64') }, 'chunk of 65537 bytes'],
  ])('%s', async (_name, lie, reason) => {
    const { socket, connection, logs } = connect();
    const call = execOne(connection, 1_000_000);
    socket.feed(lie);
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
    expect(socket.destroyed).toBe(true);
  });

  it('output past the maxBuffer the server asked for', async () => {
    const { socket, connection, logs } = connect();
    const call = execOne(connection, 16);
    socket.feed({ t: 'out', id: 1, fd: 1, b64: Buffer.alloc(16).toString('base64') });
    socket.feed({ t: 'out', id: 1, fd: 1, b64: Buffer.alloc(1).toString('base64') });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe('output past maxBuffer for request 1');
  });

  it('output for a signal request', async () => {
    const { socket, connection, logs } = connect();
    const call = connection.signal({ pid: 4242, signal: 'SIGTERM' });
    socket.feed({ t: 'out', id: 1, fd: 1, b64: 'aGk=' });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe('output for signal request 1');
  });

  it('a frame before the hello; bytes that are no frame', async () => {
    const early = connect({}, false);
    early.socket.feed({ t: 'hb' });
    expect(dropReason(early.logs)).toBe('a frame before the hello');
    const junk = connect();
    junk.socket.feed(Buffer.from('GET / HTTP/1.1\r\n\r\n'));
    expect(dropReason(junk.logs)).toMatch(/frame length/);
  });

  it('no answer by the deadline: that call alone rejects ETIMEDOUT; late frames for it are discarded (review r1 F1)', async () => {
    const { socket, connection, logs } = connect({ answerGraceMs: 20 });
    const call = connection.exec({ file: 'x', args: [], timeoutMs: 10, maxBuffer: 16 });
    await expect(call).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(connection.isOpen).toBe(true);
    expect(connection.abandoned).toBe(1);
    const other = execOne(connection);
    socket.feed({ t: 'out', id: 1, fd: 1, b64: Buffer.alloc(1000).toString('base64') });
    socket.feed({ t: 'res', id: 1, ok: true });
    expect(connection.abandoned).toBe(0);
    socket.feed({ t: 'res', id: 2, ok: true });
    expect(await other).toEqual({ stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) });
    expect(dropReason(logs)).toBeUndefined();
  });

  it('an abandoned call keeps its slot until the runner answers; 64 abandoned drop the runner', async () => {
    const { socket, connection, logs } = connect({ answerGraceMs: 20 });
    const calls = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => connection.exec({ file: 'x', args: [], timeoutMs: 10, maxBuffer: 16 }).catch((e) => e.code));
    expect(await Promise.all(calls)).toEqual(Array(MAX_IN_FLIGHT - 1).fill('ETIMEDOUT'));
    expect(connection.abandoned).toBe(MAX_IN_FLIGHT - 1);
    const reqs = () => socket.sent.filter((m) => m.t === 'req').length;
    const last = connection.exec({ file: 'x', args: [], timeoutMs: 10, maxBuffer: 16 }).catch((e) => e.code);
    const waiting = execOne(connection).catch((e) => e.code);
    // One slot was left: the first call takes it, the second waits.
    expect(reqs()).toBe(MAX_IN_FLIGHT);
    expect(await last).toBe('ETIMEDOUT');
    expect(dropReason(logs)).toBe('64 requests never answered');
    expect(await waiting).toBe('ERUNNERLOST');
  });

  it('a late answer for a tombstone frees its slot, and the call that waited goes out (review r2 N1)', async () => {
    const { socket, connection } = connect({ answerGraceMs: 20 });
    const dead = Array.from({ length: MAX_IN_FLIGHT - 1 }, () => connection.exec({ file: 'x', args: [], timeoutMs: 10, maxBuffer: 16 }).catch(() => {}));
    await Promise.all(dead);
    void execOne(connection).catch(() => {});
    void execOne(connection).catch(() => {});
    const reqs = () => socket.sent.filter((m) => m.t === 'req').length;
    expect(reqs()).toBe(MAX_IN_FLIGHT);
    socket.feed({ t: 'res', id: 1, ok: true });
    expect(reqs()).toBe(MAX_IN_FLIGHT + 1);
    expect(connection.isOpen).toBe(true);
  });

  it('a call waiting in the queue has its deadline from submit: it leaves the queue, and the connection stays (review r1 F2)', async () => {
    const { socket, connection, logs } = connect({ answerGraceMs: 20 }, false);
    const call = connection.exec({ file: 'x', args: [], timeoutMs: 10, maxBuffer: 16 });
    await expect(call).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    socket.feed({ t: 'hello', v: 1 });
    expect(socket.sent.filter((m) => m.t === 'req')).toHaveLength(0);
    expect(connection.isOpen).toBe(true);
    expect(dropReason(logs)).toBeUndefined();
  });

  it('buffer mode: exactly maxBuffer bytes is taken (review r1 F4)', async () => {
    const { socket, connection } = connect();
    const call = execOne(connection, 16);
    socket.feed({ t: 'out', id: 1, fd: 1, b64: Buffer.alloc(16, 7).toString('base64') });
    socket.feed({ t: 'res', id: 1, ok: true });
    expect((await call).stdout).toEqual(Buffer.alloc(16, 7));
  });

  it('a path in the output is text: the server returns it and opens nothing', async () => {
    const { socket, connection } = connect();
    const call = connection.exec({ file: 'x', args: [], timeoutMs: 1_000, maxBuffer: 100 });
    socket.feed({ t: 'out', id: 1, fd: 1, b64: Buffer.from('../../etc/shadow\n/root/.ssh/id_rsa').toString('base64') });
    socket.feed({ t: 'res', id: 1, ok: true });
    expect(await call).toEqual({ stdout: '../../etc/shadow\n/root/.ssh/id_rsa', stderr: '' });
    expect(connection.isOpen).toBe(true);
  });

  it('calls before the hello wait; 64 go out at once; the queue past them is capped (EAGAIN)', async () => {
    const { socket, connection } = connect({}, false);
    // Before the hello nothing goes out, so the queue holds every call: MAX_QUEUED wait, and the next one is refused.
    const settled: Array<string | undefined> = [];
    const calls = Array.from({ length: MAX_QUEUED + 1 }, (_, i) =>
      execOne(connection).then(() => {}, (e: { code?: string }) => { settled[i] = e.code; }));
    expect(socket.sent).toHaveLength(0);
    await calls.at(-1);
    expect(settled[MAX_QUEUED]).toBe('EAGAIN');
    expect(settled.filter(Boolean)).toEqual(['EAGAIN']);
    socket.feed({ t: 'hello', v: 1 });
    expect(socket.sent.filter((m) => m.t === 'req')).toHaveLength(MAX_IN_FLIGHT);
    socket.feed({ t: 'res', id: 1, ok: true });
    expect(socket.sent.filter((m) => m.t === 'req')).toHaveLength(MAX_IN_FLIGHT + 1);
    expect(connection.inFlight).toBe(MAX_IN_FLIGHT);
  });

  it('every request the server sends passes the runner\'s own check', () => {
    const { socket, connection } = connect();
    void execOne(connection).catch(() => {});
    void connection.signal({ pid: 4242, signal: 'SIGKILL', group: true }).catch(() => {});
    expect(socket.sent.map((m) => [m.t, m.op])).toEqual([['req', 'exec'], ['req', 'signal']]);
  });
});

/** A small deterministic generator, so a failing case can be replayed by its seed. */
const prng = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

const TEMPLATES: Record<string, unknown>[] = [
  { t: 'out', id: 1, fd: 1, b64: 'aGk=' },
  { t: 'out', id: 1, fd: 2, b64: 'AA==' },
  { t: 'res', id: 1, ok: true },
  { t: 'res', id: 1, ok: false, err: { message: 'm', code: 2, signal: null, killed: false } },
  { t: 'hb' },
  { t: 'hello', v: 1 },
];
const VALUES: unknown[] = [0, 1, 2, -1, 1.5, 99, 2 ** 53, '', 'x', 'SIGTERM', '/etc/passwd', '..', null, true, false, [], {}, { a: 1 }, 'aGk=', 'a'.repeat(70_000)];
const KEYS = ['t', 'id', 'fd', 'b64', 'ok', 'err', 'v', 'path', '__proto__', 'constructor', 'message', 'code'];

describe('fuzz: random frames and bytes never escape the protocol check', () => {
  it('3000 mutated frames: each is processed as valid or drops the connection with one log line', async () => {
    const next = prng(20261204);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
    for (let i = 0; i < 3000; i += 1) {
      const { socket, connection, logs } = connect();
      const call = execOne(connection, 16).then((r) => r, (e: { code?: string }) => e);
      let bytes: Buffer;
      if (next() < 0.15) {
        bytes = Buffer.from(Array.from({ length: Math.floor(next() * 40) + 1 }, () => Math.floor(next() * 256)));
      } else {
        const frame: Record<string, unknown> = JSON.parse(JSON.stringify(pick(TEMPLATES)));
        for (let m = Math.floor(next() * 3); m >= 0; m -= 1) {
          const roll = next();
          if (roll < 0.4) frame[pick(KEYS)] = pick(VALUES);
          else if (roll < 0.6) delete frame[pick(Object.keys(frame))];
          else if (roll < 0.8 && frame.err && typeof frame.err === 'object') (frame.err as Record<string, unknown>)[pick(KEYS)] = pick(VALUES);
        }
        bytes = encodeFrame(frame);
      }
      let valid = true;
      try {
        for (const parsed of new FrameReader().push(bytes)) checkRunnerMessage(parsed);
      } catch {
        valid = false;
      }
      expect(() => socket.emit('data', bytes)).not.toThrow();
      const drops = logs.filter(([e]) => e === 'runner-dropped');
      expect(drops.length).toBeLessThanOrEqual(1);
      if (!valid) expect(connection.isOpen).toBe(false);
      if (!connection.isOpen) {
        expect(drops).toHaveLength(1);
        expect(await call).toMatchObject({ code: 'ERUNNERLOST' });
      }
      connection.close('next case');
      const settled = await call;
      if ('stdout' in (settled as object)) expect(((settled as { stdout: Buffer }).stdout).length).toBeLessThanOrEqual(16);
    }
  }, 60_000);
});
