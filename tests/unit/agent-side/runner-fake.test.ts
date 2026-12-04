import { EventEmitter } from 'events';
import { readFileSync } from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkRunnerMessage, encodeFrame, FrameReader, MAX_CHUNK_BYTES, MAX_IN_FLIGHT, MAX_STREAMS, STREAM_CREDIT_STEP, PROTOCOL_VERSION } from '@/lib/agent-side/protocol';
import { PTY_LOST_EXIT_CODE } from '@/lib/agent-side/runner-streams';
import { fileCalls, fileResultOf } from '@/lib/agent-side/file-wire';
import { tailRequestOf } from '@/lib/agent-side/tail-wire';
import { PATH_CONFINEMENT_CODE } from '@/lib/confine';
import { AGENT_FS_BUSY, AGENT_FS_NOT_ANSWERING, AGENT_LIST_MAX_ENTRIES, AGENT_UNKNOWN_CODE, heldOf } from '@/lib/agent-side/types';
import { MAX_QUEUED, RunnerConnection, RUNNER_TIMINGS, type IRunnerSocket, type IRunnerTimings } from '@/lib/agent-side/runner-side';

// A runner that lies (S5c; design §R3-5): the server treats every byte from the runner as data, checks every frame,
// and drops the connection on the first one that breaks the protocol. Here a fake runner is an in-memory socket, so a
// test sends any bytes it likes. For exec, a path in the output is only text; a file call's answer is checked against
// its call's grammar (S5c-2), so a name that leaves the folder (`..`, an absolute path) or a followed stat that ends on
// a link is a lie.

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
  if (hello) socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
  return { socket, connection, logs };
};

const dropReason = (logs: TLogLine[]): unknown => logs.find(([e]) => e === 'runner-dropped')?.[1].reason;

const execOne = (connection: RunnerConnection, maxBuffer = 16) =>
  connection.exec({ file: 'x', args: [], timeoutMs: 1_000, maxBuffer, encoding: 'buffer' });

describe('a fake runner: every lie drops the connection, and the open call rejects', () => {
  it.each([
    ['output for an id that is not open', { t: 'out', id: 99, fd: 1, b64: 'aGk=' }, 'id 99 is not an open request'],
    ['an answer for an id that is not open', { t: 'res', id: 99, ok: true }, 'id 99 is not an open request'],
    ['a second hello', { t: 'hello', v: PROTOCOL_VERSION }, 'a second hello'],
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

  it('a code this server does not know rejects the call with a generic error carrying it; the connection stays (later_wire_code_skew)', async () => {
    const { socket, connection, logs } = connect();
    const exec = execOne(connection, 1_000);
    const file = connection.file(fileCalls.stat('/home/agent/a'));
    socket.feed({ t: 'res', id: 1, ok: false, err: { message: 'newer', code: 'agent-new-code', killed: false } });
    socket.feed({ t: 'res', id: 2, ok: false, err: { message: 'newer file', code: 'agent-new-file-code' } });
    await expect(exec).rejects.toMatchObject({ message: 'newer', code: AGENT_UNKNOWN_CODE, runnerCode: 'agent-new-code' });
    await expect(file).rejects.toMatchObject({ message: 'newer file', code: AGENT_UNKNOWN_CODE, runnerCode: 'agent-new-file-code' });
    expect(dropReason(logs)).toBeUndefined();
    expect(socket.destroyed).toBe(false);
    expect(connection.isOpen).toBe(true);
    const next = execOne(connection, 1_000);
    socket.feed({ t: 'res', id: 3, ok: true });
    await expect(next).resolves.toBeDefined();
  });

  it('the lane codes (EFSHUNG, EFSBUSY) pass the wire grammar any server has: the call rejects with the code, and the connection stays (later_runner_hung_fs, #165)', async () => {
    // The server needs no knowledge of the codes: neither protocol.ts nor runner-side.ts names them.
    for (const file of ['src/lib/agent-side/protocol.ts', 'src/lib/agent-side/runner-side.ts']) {
      expect(readFileSync(path.join(__dirname, '../../..', file), 'utf8'), file).not.toMatch(/EFSHUNG|EFSBUSY|AGENT_FS_/);
    }
    const { socket, connection, logs } = connect();
    const stat = connection.file(fileCalls.stat('/mnt/far/a'));
    const tail = connection.tail(tailRequestOf('/mnt/far/b.jsonl', { offset: 0, maxBytes: 16, rule: { root: '/mnt/far' } }));
    socket.feed({ t: 'res', id: 1, ok: false, err: { message: '/mnt/far not answering since 2026-12-04T20:00:00Z', code: AGENT_FS_NOT_ANSWERING } });
    socket.feed({ t: 'res', id: 2, ok: false, err: { message: '/mnt/far: no tails slot came free in 5000 ms', code: AGENT_FS_BUSY } });
    await expect(stat).rejects.toMatchObject({ code: 'EFSHUNG', message: '/mnt/far not answering since 2026-12-04T20:00:00Z' });
    await expect(tail).rejects.toMatchObject({ code: 'EFSBUSY' });
    await stat.catch((error: { runnerCode?: unknown }) => expect(error.runnerCode).toBeUndefined());
    expect(logs.filter(([e]) => e === 'runner-unknown-code' || e === 'runner-dropped')).toEqual([]);
    expect(connection.isOpen).toBe(true);
    const next = execOne(connection, 1_000);
    socket.feed({ t: 'res', id: 3, ok: true });
    await expect(next).resolves.toBeDefined();
  });

  it('the first unknown code of a connection logs one line naming the runner\'s code; a later one and a known code log none', async () => {
    const skew = (logs: TLogLine[]) => logs.filter(([e]) => e === 'runner-unknown-code');
    const { socket, connection, logs } = connect();
    const known = execOne(connection, 1_000);
    socket.feed({ t: 'res', id: 1, ok: false, err: { message: 'gone', code: 'ENOENT' } });
    await expect(known).rejects.toMatchObject({ code: 'ENOENT' });
    expect(skew(logs)).toEqual([]);
    const first = execOne(connection, 1_000);
    const second = execOne(connection, 1_000);
    const child = connection.process({ file: 'sh', args: ['-c', 'x'], detached: true });
    child.onError(() => {});
    socket.feed({ t: 'res', id: 2, ok: false, err: { message: 'newer', code: 'agent-new-code' } });
    socket.feed({ t: 'res', id: 3, ok: false, err: { message: 'newer', code: 'agent-other-code' } });
    socket.feed({ t: 'opened', s: 1, pid: 4242 });
    socket.feed({ t: 'perr', s: 1, err: { message: 'm', code: 'agent-third-code' } });
    await expect(first).rejects.toMatchObject({ runnerCode: 'agent-new-code' });
    await expect(second).rejects.toMatchObject({ runnerCode: 'agent-other-code' });
    expect(skew(logs)).toEqual([['runner-unknown-code', { pid: 4242, runnerCode: 'agent-new-code' }]]);

    // One line per connection: a new connection logs its own first unknown code.
    const other = connect();
    const call = execOne(other.connection, 1_000);
    other.socket.feed({ t: 'perr', s: 9, err: { message: 'm', code: 'agent-x' } });
    expect(skew(other.logs)).toEqual([]);
    expect(dropReason(other.logs)).toBe('stream 9 is not open');
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    // A process error frame counts too.
    const fresh = connect();
    const proc = fresh.connection.process({ file: 'sh', args: ['-c', 'x'], detached: true });
    proc.onError(() => {});
    fresh.socket.feed({ t: 'opened', s: 1, pid: 4242 });
    fresh.socket.feed({ t: 'perr', s: 1, err: { message: 'm', code: 'agent-third-code' } });
    expect(skew(fresh.logs)).toEqual([['runner-unknown-code', { pid: 4242, runnerCode: 'agent-third-code' }]]);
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

  it('an abandoned call carries `held`: it settles at the late answer, and not before (#204 r1 (1))', async () => {
    const { socket, connection } = connect({ fileAnswerMs: 10 });
    const error = await connection.file(fileCalls.stat('/home/agent/ws/a')).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'ETIMEDOUT' });
    const held = heldOf(error);
    expect(held).toBeInstanceOf(Promise);
    const settled = vi.fn();
    void held!.then(settled);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).not.toHaveBeenCalled();
    socket.feed({ t: 'res', id: 1, ok: true, value: { kind: 'file', size: 1, mode: 0o644, mtimeMs: 1 } });
    await held;
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it('every `held` settles when the connection ends; a call that was never sent carries none (#204 r1 (1))', async () => {
    const { connection } = connect({ fileAnswerMs: 10 });
    const errors = await Promise.all([1, 2].map(() => connection.file(fileCalls.stat('/home/agent/ws/a')).catch((e: unknown) => e)));
    const helds = errors.map(heldOf);
    expect(helds.every((held) => held instanceof Promise)).toBe(true);
    connection.close('test');
    await Promise.all(helds);
    const unsent = connect({ fileAnswerMs: 10 }, false);
    const queued = await unsent.connection.file(fileCalls.stat('/home/agent/ws/a')).catch((e: unknown) => e);
    expect(queued).toMatchObject({ code: 'ETIMEDOUT' });
    expect(heldOf(queued)).toBeNull();
  });

  it('a call waiting in the queue has its deadline from submit: it leaves the queue, and the connection stays (review r1 F2)', async () => {
    const { socket, connection, logs } = connect({ answerGraceMs: 20 }, false);
    const call = connection.exec({ file: 'x', args: [], timeoutMs: 10, maxBuffer: 16 });
    await expect(call).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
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
    socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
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

const openPty = (connection: RunnerConnection) => connection.pty({ file: 'tmux', args: ['attach'], cols: 80, rows: 24 });
const chunk = (bytes: number): string => Buffer.alloc(bytes, 0x61).toString('base64');

describe('a fake runner on a stream: every lie drops the connection, and the stream ends', () => {
  it.each([
    ['data for a stream that is not open', { t: 'data', s: 9, fd: 1, b64: 'aGk=' }, 'stream 9 is not open'],
    ['stderr on a terminal', { t: 'data', s: 1, fd: 2, b64: 'aGk=' }, 'stderr on terminal stream 1'],
    ['an exit with a signal name for a terminal', { t: 'exit', s: 1, code: 0, signal: 'SIGTERM' }, 'bad exit for terminal stream 1'],
    ['an exit with no code for a terminal', { t: 'exit', s: 1, code: null, signal: null }, 'bad exit for terminal stream 1'],
    ['an error frame for a terminal', { t: 'perr', s: 1, err: { message: 'm' } }, 'an error frame for terminal stream 1'],
    ['a data frame with a path key', { t: 'data', s: 1, fd: 1, b64: 'aGk=', path: '/etc/shadow' }, 'unknown key path'],
    ['a stream chunk over 64 KiB', { t: 'data', s: 1, fd: 1, b64: chunk(MAX_CHUNK_BYTES + 1) }, 'chunk of 65537 bytes'],
  ])('%s', (_name, lie, reason) => {
    const { socket, connection, logs } = connect();
    const term = openPty(connection);
    const exits: unknown[] = [];
    term.onExit((event) => exits.push(event));
    socket.feed(lie);
    expect(dropReason(logs)).toBe(reason);
    expect(exits).toEqual([{ exitCode: PTY_LOST_EXIT_CODE }]);
  });

  it('opened twice', () => {
    const { socket, connection, logs } = connect();
    openPty(connection);
    socket.feed({ t: 'opened', s: 1, pid: 5 });
    socket.feed({ t: 'opened', s: 1, pid: 6 });
    expect(dropReason(logs)).toBe('stream 1 opened twice');
  });

  it('bytes past the credit: one step at the open, the next step only after the server passed bytes on', () => {
    const { socket, connection, logs } = connect();
    const term = openPty(connection);
    let got = 0;
    term.onData((text) => { got += text.length; });
    for (let sent = 0; sent < STREAM_CREDIT_STEP; sent += MAX_CHUNK_BYTES) socket.feed({ t: 'data', s: 1, fd: 1, b64: chunk(MAX_CHUNK_BYTES) });
    expect(got).toBe(STREAM_CREDIT_STEP);
    // The first chunk passed on left fewer than one step open, so the server gave one more step: two at most are open.
    expect(socket.sent.filter((m) => m.t === 'credit')).toEqual([{ t: 'credit', n: STREAM_CREDIT_STEP, s: 1 }]);
    expect(connection.isOpen).toBe(true);
    // A paused stream gets no more credit: the runner may send the one step still open, and the next byte is a lie.
    term.pause();
    for (let sent = 0; sent < STREAM_CREDIT_STEP; sent += MAX_CHUNK_BYTES) socket.feed({ t: 'data', s: 1, fd: 1, b64: chunk(MAX_CHUNK_BYTES) });
    expect(connection.isOpen).toBe(true);
    socket.feed({ t: 'data', s: 1, fd: 1, b64: chunk(1) });
    expect(dropReason(logs)).toBe('stream 1 past its credit');
  });

  it('a paused stream gives no credit; resume gives the step it holds back', () => {
    const { socket, connection } = connect();
    const term = openPty(connection);
    term.pause();
    socket.feed({ t: 'data', s: 1, fd: 1, b64: chunk(MAX_CHUNK_BYTES) });
    socket.feed({ t: 'data', s: 1, fd: 1, b64: chunk(MAX_CHUNK_BYTES) });
    socket.feed({ t: 'data', s: 1, fd: 1, b64: chunk(MAX_CHUNK_BYTES) });
    expect(socket.sent.filter((m) => m.t === 'credit')).toHaveLength(0);
    term.resume();
    expect(socket.sent.filter((m) => m.t === 'credit')).toHaveLength(1);
  });

  it('a character split across two data frames reaches the listener whole', () => {
    const { socket, connection } = connect();
    const term = openPty(connection);
    const out: string[] = [];
    term.onData((text) => out.push(text));
    const bytes = Buffer.from('a€b', 'utf-8');
    socket.feed({ t: 'data', s: 1, fd: 1, b64: bytes.subarray(0, 2).toString('base64') });
    socket.feed({ t: 'data', s: 1, fd: 1, b64: bytes.subarray(2).toString('base64') });
    expect(out.join('')).toBe('a€b');
    expect(out.every((text) => !text.includes('\uFFFD'))).toBe(true);
  });

  it(`${MAX_STREAMS} streams open; one more is refused to the caller (EAGAIN), and the connection stays`, () => {
    const { connection } = connect();
    for (let i = 0; i < MAX_STREAMS; i += 1) openPty(connection);
    expect(() => openPty(connection)).toThrow(expect.objectContaining({ code: 'EAGAIN' }));
    expect(connection.openStreams).toBe(MAX_STREAMS);
    expect(connection.isOpen).toBe(true);
  });

  it('a request the runner would refuse throws to the caller (EINVAL) and sends nothing', () => {
    const { socket, connection } = connect();
    expect(() => connection.pty({ file: 'tmux', args: [], cols: 0, rows: 24 })).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    const term = openPty(connection);
    expect(() => term.resize(80, 100_000)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect(() => term.kill('SIGNOPE')).toThrow(expect.objectContaining({ code: 'EINVAL' }));
    expect(socket.sent.filter((m) => m.t !== 'hb').map((m) => m.t)).toEqual(['open']);
  });

  it('a process: its error, its bytes by fd, and its exit with a signal name', () => {
    const { socket, connection } = connect();
    const child = connection.process({ file: 'sh', args: ['-c', 'x'], detached: true });
    const seen: unknown[] = [];
    child.onStdout((b) => seen.push(['out', b.toString()]));
    child.onStderr((b) => seen.push(['err', b.toString()]));
    child.onError((e) => seen.push(['error', (e as NodeJS.ErrnoException).code]));
    child.onExit((code, signal) => seen.push(['exit', code, signal]));
    socket.feed({ t: 'opened', s: 1, pid: 4242 });
    socket.feed({ t: 'data', s: 1, fd: 1, b64: Buffer.from('o').toString('base64') });
    socket.feed({ t: 'data', s: 1, fd: 2, b64: Buffer.from('e').toString('base64') });
    socket.feed({ t: 'perr', s: 1, err: { message: 'm', code: 'EPIPE' } });
    socket.feed({ t: 'exit', s: 1, code: null, signal: 'SIGTERM' });
    expect(child.pid).toBe(4242);
    expect(seen).toEqual([['out', 'o'], ['err', 'e'], ['error', 'EPIPE'], ['exit', null, 'SIGTERM']]);
    expect(connection.openStreams).toBe(0);
  });

  it('a process error with a code this server does not know carries it as runnerCode; the stream and connection stay', () => {
    const { socket, connection, logs } = connect();
    const child = connection.process({ file: 'sh', args: ['-c', 'x'], detached: true });
    const seen: unknown[] = [];
    child.onError((e) => seen.push([(e as NodeJS.ErrnoException).code, (e as { runnerCode?: string }).runnerCode]));
    socket.feed({ t: 'opened', s: 1, pid: 4242 });
    socket.feed({ t: 'perr', s: 1, err: { message: 'm', code: 'agent-new-code' } });
    expect(seen).toEqual([[AGENT_UNKNOWN_CODE, 'agent-new-code']]);
    expect(dropReason(logs)).toBeUndefined();
    expect(connection.openStreams).toBe(1);
  });

  it('the runner goes: a terminal exits with -1, a process gets ERUNNERLOST, then its exit', () => {
    const { connection } = connect();
    const term = openPty(connection);
    const child = connection.process({ file: 'sh', args: [] });
    const seen: unknown[] = [];
    term.onExit((event) => seen.push(['pty', event.exitCode]));
    child.onError((e) => seen.push(['error', (e as NodeJS.ErrnoException).code]));
    child.onExit((code, signal) => seen.push(['exit', code, signal]));
    connection.close('test');
    expect(seen).toEqual([['pty', PTY_LOST_EXIT_CODE], ['error', 'ERUNNERLOST'], ['exit', null, null]]);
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
  { t: 'hello', v: PROTOCOL_VERSION },
  { t: 'opened', s: 1, pid: 4242 },
  { t: 'data', s: 1, fd: 1, b64: 'aGk=' },
  { t: 'exit', s: 1, code: 0, signal: null },
  { t: 'perr', s: 1, err: { message: 'm', code: 'EPIPE' } },
];
const VALUES: unknown[] = [0, 1, 2, -1, 1.5, 99, 2 ** 53, '', 'x', 'SIGTERM', '/etc/passwd', '..', null, true, false, [], {}, { a: 1 }, 'aGk=', 'a'.repeat(70_000)];
const KEYS = ['t', 'id', 's', 'pid', 'fd', 'b64', 'ok', 'err', 'v', 'path', '__proto__', 'constructor', 'message', 'code', 'signal'];

describe('fuzz: random frames and bytes never escape the protocol check (exec and a terminal stream)', () => {
  it('3000 mutated frames: each is processed as valid or drops the connection with one log line', async () => {
    const next = prng(20261204);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)];
    for (let i = 0; i < 3000; i += 1) {
      const { socket, connection, logs } = connect();
      const call = execOne(connection, 16).then((r) => r, (e: { code?: string }) => e);
      const term = openPty(connection);
      let termExits = 0;
      term.onExit(() => { termExits += 1; });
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
      expect(termExits).toBeLessThanOrEqual(1);
      const settled = await call;
      if ('stdout' in (settled as object)) expect(((settled as { stdout: Buffer }).stdout).length).toBeLessThanOrEqual(16);
    }
  }, 60_000);
});

// Probe 26: a list name that climbs to a file of the server user's. Built from parts, so no literal path names it.
const CLIMB = ['..', '..', '.purplemux', 'config.json'].join('/');

describe('a fake runner: file-call answers (S5c-2, §R3-5)', () => {
  const listOf = (connection: RunnerConnection) => connection.file(fileCalls.list('/home/agent/ws'));

  it.each([
    ['a list name `..`', [{ name: '..', kind: 'dir' }], 'bad list name ".."'],
    ['a list name that is an absolute path', [{ name: '/etc/passwd', kind: 'file' }], 'bad list name "/etc/passwd"'],
    ['a list name with a slash', [{ name: 'a/b', kind: 'file' }], 'bad list name "a/b"'],
    ['a list name that climbs out (probe 26)', [{ name: CLIMB, kind: 'file' }], `bad list name ${JSON.stringify(CLIMB)}`],
    ['a list name with NUL', [{ name: 'a\0b', kind: 'file' }], 'bad list name "a\\u0000b"'],
    ['a list name over 255', [{ name: 'x'.repeat(256), kind: 'file' }], `bad list name ${JSON.stringify('x'.repeat(256)).slice(0, 80)}`],
    ['a list kind out of the set', [{ name: 'a', kind: 'socket' }], 'bad list kind'],
    ['a list entry with an extra key', [{ name: 'a', kind: 'symlink', target: '/etc' }], 'bad list entry'],
  ])('%s', async (_name, entries, reason) => {
    const { socket, connection, logs } = connect();
    const call = listOf(connection);
    socket.feed({ t: 'ls', id: 1, count: entries.length });
    socket.feed({ t: 'ent', id: 1, entries });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
    expect(socket.destroyed).toBe(true);
  });

  it.each([
    ['a list answer as one value', [{ t: 'res', id: 1, ok: true, value: [] }], 'a value for a list call'],
    ['a list answer with no count', [{ t: 'res', id: 1, ok: true }], 'a list answer with no count'],
    ['entries before their count', [{ t: 'ent', id: 1, entries: [{ name: 'a', kind: 'file' }] }], 'list entries before their count for request 1'],
    ['a second count', [{ t: 'ls', id: 1, count: 1 }, { t: 'ls', id: 1, count: 1 }], 'a second list count for request 1'],
    ['entries past the count', [{ t: 'ls', id: 1, count: 1 }, { t: 'ent', id: 1, entries: [{ name: 'a', kind: 'file' }, { name: 'b', kind: 'file' }] }],
      'list entries past the count of request 1'],
    ['an answer short of its count', [{ t: 'ls', id: 1, count: 2 }, { t: 'ent', id: 1, entries: [{ name: 'a', kind: 'file' }] }, { t: 'res', id: 1, ok: true }],
      'a list answer of 1 entries, short of its count 2'],
    ['a count past the cap', [{ t: 'ls', id: 1, count: AGENT_LIST_MAX_ENTRIES + 1 }], 'bad list count'],
    ['a chunk past 512 entries', [{ t: 'ls', id: 1, count: 513 }, { t: 'ent', id: 1, entries: Array.from({ length: 513 }, (_, i) => ({ name: `n${i}`, kind: 'file' })) }],
      'bad list chunk'],
    ['an empty chunk', [{ t: 'ls', id: 1, count: 0 }, { t: 'ent', id: 1, entries: [] }], 'bad list chunk'],
  ])('a list lie: %s', async (_name, frames, reason) => {
    const { socket, connection, logs } = connect();
    const call = listOf(connection);
    for (const frame of frames) socket.feed(frame);
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
  });

  it('a count or entries for a call that is not a list are lies', async () => {
    const stat = connect();
    const statCall = stat.connection.file(fileCalls.stat('/home/agent/a'));
    stat.socket.feed({ t: 'ls', id: 1, count: 0 });
    await expect(statCall).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(stat.logs)).toBe('a list count for stat request 1');
    const exec = connect();
    const execCall = execOne(exec.connection);
    exec.socket.feed({ t: 'ls', id: 1, count: 0 });
    await expect(execCall).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(exec.logs)).toBe('a list count for exec request 1');
  });

  it('true answers that once read as lies: two names that decode alike, a time before 1970 (review r1 (1))', async () => {
    const { socket, connection, logs } = connect();
    const list = listOf(connection);
    const twice = [{ name: '\uFFFD', kind: 'file' }, { name: '\uFFFD', kind: 'file' }];
    socket.feed({ t: 'ls', id: 1, count: 2 });
    socket.feed({ t: 'ent', id: 1, entries: twice });
    socket.feed({ t: 'res', id: 1, ok: true });
    expect(await list).toEqual(twice);
    const stat = connection.file(fileCalls.stat('/home/agent/old'));
    socket.feed({ t: 'res', id: 2, ok: true, value: { kind: 'file', size: 1, mode: 0o644, mtimeMs: -86_400_000.5 } });
    expect((await stat as { mtimeMs: number }).mtimeMs).toBe(-86_400_000.5);
    expect(dropReason(logs)).toBeUndefined();
  });

  it('a list answer in chunks, and an empty folder with a count of 0', async () => {
    const { socket, connection } = connect();
    const list = listOf(connection);
    const all = Array.from({ length: 1_100 }, (_, i) => ({ name: `f${i}`, kind: 'file' }));
    socket.feed({ t: 'ls', id: 1, count: all.length });
    for (let at = 0; at < all.length; at += 512) socket.feed({ t: 'ent', id: 1, entries: all.slice(at, at + 512) });
    socket.feed({ t: 'res', id: 1, ok: true });
    expect(await list).toEqual(all);
    const empty = listOf(connection);
    socket.feed({ t: 'ls', id: 2, count: 0 });
    socket.feed({ t: 'res', id: 2, ok: true });
    expect(await empty).toEqual([]);
  });

  it.each([
    ['a followed stat that ends on a link', true, { kind: 'symlink', size: 1, mode: 0o777, mtimeMs: 1 }, 'a followed stat answered a link'],
    ['a stat kind out of the set', false, { kind: 'fifo', size: 1, mode: 0o644, mtimeMs: 1 }, 'bad stat kind'],
    ['a stat mode past 0o7777', true, { kind: 'file', size: 1, mode: 0o100644, mtimeMs: 1 }, 'bad stat mode'],
    ['a negative stat size', true, { kind: 'file', size: -1, mode: 0o644, mtimeMs: 1 }, 'bad stat size'],
    ['a stat mtimeMs that is no number', true, { kind: 'file', size: 1, mode: 0o644, mtimeMs: '1' }, 'bad stat mtimeMs'],
    ['a stat mtimeMs that is not finite', true, { kind: 'file', size: 1, mode: 0o644, mtimeMs: 1e400 }, 'bad stat mtimeMs'],
    ['a stat with a link target', false, { kind: 'symlink', size: 1, mode: 0o777, mtimeMs: 1, target: '/etc' }, 'bad stat answer'],
  ])('%s', async (_name, follow, value, reason) => {
    const { socket, connection, logs } = connect();
    const call = connection.file(fileCalls.stat('/home/agent/ws/a', { follow }));
    socket.feed({ t: 'res', id: 1, ok: true, value });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
  });

  it.each([
    ['no value', undefined, 'a realpath answer with no value'],
    ['a relative path', 'home/agent', 'bad realpath answer'],
    ['a path with a .. part', '/home/agent/../root', 'bad realpath answer'],
    ['a path that is not normalized', '/home//agent', 'bad realpath answer'],
    ['a path with NUL', '/home/agent\0x', 'bad realpath answer'],
    ['a path past MAX_LINK_TARGET', `/${'a'.repeat(4096)}`, 'bad realpath answer'],
    ['a stat-shaped answer', { kind: 'file', size: 1, mode: 0o644, mtimeMs: 1 }, 'bad realpath answer'],
    ['a list of paths', ['/home/agent'], 'bad realpath answer'],
  ])('a realpath answer that is %s is a lie (S5b2-2d part 5)', async (_name, value, reason) => {
    const { socket, connection, logs } = connect();
    const call = connection.file(fileCalls.realpath('/home/agent/ws/link'));
    socket.feed(value === undefined ? { t: 'res', id: 1, ok: true } : { t: 'res', id: 1, ok: true, value });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
  });

  it('a realpath answers one path; bytes or a list for it are lies; its errno passes through', async () => {
    const { socket, connection, logs } = connect();
    const call = connection.file(fileCalls.realpath('/home/agent/ws/link'));
    expect(socket.sent.find((m) => m.id === 1)).toEqual({ t: 'req', id: 1, op: 'file', call: 'realpath', path: '/home/agent/ws/link' });
    socket.feed({ t: 'res', id: 1, ok: true, value: '/home/agent/ws/real' });
    expect(await call).toBe('/home/agent/ws/real');
    for (const code of ['ENOENT', 'EACCES', 'ELOOP', 'ENOTDIR']) {
      const failed = connection.file(fileCalls.realpath('/home/agent/ws/x'));
      const id = (socket.sent.at(-1) as { id: number }).id;
      socket.feed({ t: 'res', id, ok: false, err: { code, message: `${code}: realpath` } });
      await expect(failed).rejects.toMatchObject({ code });
    }
    expect(dropReason(logs)).toBeUndefined();
    const none = { hasValue: true, value: '/a' };
    expect(() => fileResultOf(fileCalls.realpath('/a').request, { ...none, bytes: Buffer.from('x') })).toThrow('output for a realpath call');
    expect(() => fileResultOf(fileCalls.realpath('/a').request, { ...none, bytes: Buffer.alloc(0), list: { count: 0, entries: [] } }))
      .toThrow('a list answer for a realpath call');
  });

  it.each([
    ['no value', undefined, 'a readlink answer with no value'],
    ['empty', '', 'bad readlink answer'],
    ['a text with NUL', 'a\0b', 'bad readlink answer'],
    ['a text past MAX_LINK_TARGET', 'a'.repeat(4097), 'bad readlink answer'],
    ['a stat-shaped answer', { kind: 'symlink', size: 1, mode: 0o777, mtimeMs: 1 }, 'bad readlink answer'],
    ['a number', 7, 'bad readlink answer'],
  ])('a readlink answer that is %s is a lie (S5b2-2d part 7c-3)', async (_name, value, reason) => {
    const { socket, connection, logs } = connect();
    const call = connection.file(fileCalls.readlink('/home/agent/ws/link'));
    socket.feed(value === undefined ? { t: 'res', id: 1, ok: true } : { t: 'res', id: 1, ok: true, value });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
  });

  it('a readlink answers the link text as stored (relative, with ..); bytes or a list for it are lies; its errno passes through', async () => {
    const { socket, connection, logs } = connect();
    const call = connection.file(fileCalls.readlink('/home/agent/ws/link'));
    expect(socket.sent.find((m) => m.id === 1)).toEqual({ t: 'req', id: 1, op: 'file', call: 'readlink', path: '/home/agent/ws/link' });
    socket.feed({ t: 'res', id: 1, ok: true, value: '../shared/real.md' });
    expect(await call).toBe('../shared/real.md');
    for (const code of ['ENOENT', 'EACCES', 'EINVAL', 'ENOTDIR']) {
      const failed = connection.file(fileCalls.readlink('/home/agent/ws/x'));
      const id = (socket.sent.at(-1) as { id: number }).id;
      socket.feed({ t: 'res', id, ok: false, err: { code, message: `${code}: readlink` } });
      await expect(failed).rejects.toMatchObject({ code });
    }
    expect(dropReason(logs)).toBeUndefined();
    const none = { hasValue: true, value: 'x' };
    expect(() => fileResultOf(fileCalls.readlink('/a').request, { ...none, bytes: Buffer.from('x') })).toThrow('output for a readlink call');
    expect(() => fileResultOf(fileCalls.readlink('/a').request, { ...none, bytes: Buffer.alloc(0), list: { count: 0, entries: [] } }))
      .toThrow('a list answer for a readlink call');
  });

  it('a stat that does not follow may answer a link; a list may name one', async () => {
    const { socket, connection, logs } = connect();
    const stat = connection.file(fileCalls.stat('/home/agent/ws/a', { follow: false }));
    const list = listOf(connection);
    socket.feed({ t: 'res', id: 1, ok: true, value: { kind: 'symlink', size: 4, mode: 0o777, mtimeMs: 1.5 } });
    socket.feed({ t: 'ls', id: 2, count: 2 });
    socket.feed({ t: 'ent', id: 2, entries: [{ name: 'l', kind: 'symlink' }, { name: '.hidden', kind: 'file' }] });
    socket.feed({ t: 'res', id: 2, ok: true });
    expect(await stat).toEqual({ kind: 'symlink', size: 4, mode: 0o777, mtimeMs: 1.5 });
    expect(await list).toEqual([{ name: 'l', kind: 'symlink' }, { name: '.hidden', kind: 'file' }]);
    expect(dropReason(logs)).toBeUndefined();
  });

  it('the answer check alone refuses bytes for a call that is not a read (the second layer)', () => {
    const none = { hasValue: false, value: undefined };
    expect(() => fileResultOf(fileCalls.write('/a', 'x').request, { ...none, bytes: Buffer.from('x') })).toThrow('output for a write call');
    expect(() => fileResultOf(fileCalls.stat('/a').request, { hasValue: true, value: { kind: 'file', size: 0, mode: 0, mtimeMs: 0 }, bytes: Buffer.from('x') }))
      .toThrow('output for a stat call');
    expect(fileResultOf(fileCalls.read('/a').request, { ...none, bytes: Buffer.from('x') })).toBe('x');
    // JSON carries no Infinity or NaN; the check holds for a value that comes some other way.
    for (const mtimeMs of [Infinity, -Infinity, NaN]) {
      expect(() => fileResultOf(fileCalls.stat('/a').request, { hasValue: true, value: { kind: 'file', size: 0, mode: 0, mtimeMs }, bytes: Buffer.alloc(0) }))
        .toThrow('bad stat mtimeMs');
    }
  });

  it('a value for an exec request is a lie', async () => {
    const { socket, connection, logs } = connect();
    const call = execOne(connection);
    socket.feed({ t: 'res', id: 1, ok: true, value: [] });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe('a value for exec request 1');
  });

  it('a read at its bound decodes as text; a write sends its bytes as win chunks after the request', async () => {
    const { socket, connection } = connect();
    const read = connection.file(fileCalls.read('/home/agent/f', { maxBytes: 4 }));
    socket.feed({ t: 'out', id: 1, fd: 1, b64: Buffer.from('héllo!').toString('base64') });
    socket.feed({ t: 'res', id: 1, ok: true });
    expect(await read).toBe('héllo!');
    const data = Buffer.alloc(3 * MAX_CHUNK_BYTES + 1, 7);
    const write = connection.file(fileCalls.write('/home/agent/big', data, { atomic: true }));
    const sent = socket.sent.filter((m) => m.id === 2);
    expect(sent[0]).toEqual({ t: 'req', id: 2, op: 'file', call: 'write', path: '/home/agent/big', size: data.length, atomic: true });
    expect(sent.slice(1).map((m) => m.t)).toEqual(['win', 'win', 'win', 'win']);
    expect(Buffer.concat(sent.slice(1).map((m) => Buffer.from(m.b64 as string, 'base64')))).toEqual(data);
    socket.feed({ t: 'res', id: 2, ok: true });
    expect(await write).toBeUndefined();
  });

  it.each([
    ['ENOENT', 'ENOENT'],
    ['EEXIST', 'EEXIST'],
    ['the confinement refusal', PATH_CONFINEMENT_CODE],
    ['the read bound', 'agent-file-too-large'],
  ])('an error keeps its code: %s', async (_name, code) => {
    const { socket, connection, logs } = connect();
    const call = connection.file(fileCalls.read('/home/agent/f'));
    socket.feed({ t: 'res', id: 1, ok: false, err: { message: 'no', code } });
    await expect(call).rejects.toMatchObject({ code, message: 'no' });
    expect(dropReason(logs)).toBeUndefined();
  });

  it.each([
    ['a relative path', { op: 'file', call: 'rm', path: 'home/agent/f', recursive: false, force: false, dir: false }],
    ['a path with `..`', { op: 'file', call: 'read', path: '/home/agent/../../etc/shadow', maxBytes: 10 }],
    ['atomic and exclusive', { op: 'file', call: 'write', path: '/home/agent/f', size: 0, atomic: true, exclusive: true }],
  ] as const)('the connection refuses %s built past the grammar (EINVAL), and nothing goes out', async (_name, request) => {
    // The builders refuse first (fileCalls, the shared grammar; runner-files.test runs each refusal on both sides).
    // A request built by hand still meets the connection's own check.
    const { socket, connection } = connect();
    await expect(connection.file({ request: { ...request } as never })).rejects.toMatchObject({ code: 'EINVAL' });
    expect(socket.sent).toEqual([]);
    expect(connection.isOpen).toBe(true);
  });

  it('a write over 64 MiB is refused before it goes out', async () => {
    const { socket, connection } = connect();
    const call = connection.file({ request: { op: 'file', call: 'write', path: '/home/agent/f', size: 64 * 1024 * 1024 + 1 }, data: Buffer.alloc(0) });
    await expect(call).rejects.toMatchObject({ code: 'EINVAL' });
    expect(socket.sent).toEqual([]);
  });

  it('a file call with no answer rejects ETIMEDOUT at its deadline', async () => {
    const { connection } = connect({ fileAnswerMs: 20 });
    await expect(connection.file(fileCalls.list('/home/agent'))).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(connection.isOpen).toBe(true);
  });
});
