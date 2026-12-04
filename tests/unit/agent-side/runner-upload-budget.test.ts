import { EventEmitter } from 'events';
import net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { fileCalls } from '@/lib/agent-side/file-wire';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import {
  AGENT_UPLOAD_BUDGET_FULL, encodeFrame, FrameReader, MAX_CHUNK_BYTES, MAX_FILE_BYTES, MAX_IN_FLIGHT, MAX_UPLOAD_BYTES_IN_FLIGHT, PROTOCOL_VERSION,
} from '@/lib/agent-side/protocol';
import { runRunnerSession, startRunner } from '@/lib/agent-side/runner';
// The unit's pool, so the tail and write budgets are the table's, not scaled to this test process's pool.
import { RUNNER_POOL_ENV } from '@/lib/agent-side/runner-budgets';
import { startRunnerServer } from '@/lib/agent-side/runner-server';
import { MAX_QUEUED, RunnerConnection, RUNNER_TIMINGS, type IRunnerSocket, type IRunnerTimings } from '@/lib/agent-side/runner-side';
import type { IAgentSide } from '@/lib/agent-side/types';

// A total bound on the bytes of writes in flight to the runner (#146 r1 gate). The runner holds a write's bytes whole
// until it runs, so with no total, 64 writes of 64 MiB hold 4 GiB. The server's queue keeps the total; the runner
// refuses a write past it anyway (a backstop) with a file error code, for that write alone: the connection stays.

const MiB = 1024 * 1024;
const UID = process.getuid?.() ?? 0;

/** An in-memory runner end: it keeps every frame but the bytes of a write, which it counts per id. */
class BudgetSocket extends EventEmitter implements IRunnerSocket {
  readonly frames: Record<string, unknown>[] = [];
  readonly winBytes = new Map<number, number>();
  destroyed = false;
  private readonly reader = new FrameReader();

  write(data: Buffer): boolean {
    // Each write is one whole frame. A write chunk is counted from its text, unparsed: 128 MiB of JSON per test is slow.
    const head = /^\{"t":"win","id":(\d+),"b64":"/.exec(data.subarray(4, 64).toString('latin1'));
    if (head) {
      const id = Number(head[1]);
      const b64 = data.subarray(4 + head[0].length, data.length - 2).toString('latin1');
      const size = (b64.length / 4) * 3 - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
      this.winBytes.set(id, (this.winBytes.get(id) ?? 0) + size);
      return true;
    }
    this.frames.push(...this.reader.push(data));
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

  /** The paths of the write requests sent, in order. */
  get writesSent(): string[] {
    return this.frames.filter((frame) => frame.t === 'req' && frame.call === 'write').map((frame) => frame.path as string);
  }

  idOf(path: string): number {
    const frame = this.frames.find((f) => f.t === 'req' && f.path === path);
    if (!frame) throw new Error(`no request for ${path}`);
    return frame.id as number;
  }
}

const opened: RunnerConnection[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const connection of opened.splice(0)) connection.close('test end');
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const connect = (timings: Partial<IRunnerTimings> = {}) => {
  const socket = new BudgetSocket();
  const logs: Array<[string, Record<string, unknown>]> = [];
  const connection = new RunnerConnection(socket, 4242, (event, fields) => logs.push([event, fields]), { ...RUNNER_TIMINGS, ...timings });
  opened.push(connection);
  socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
  return { socket, connection, logs };
};

/** One buffer per size, shared by the writes of the test: the server never changes it. */
const buffers = new Map<number, Buffer>();
const bytes = (size: number): Buffer => {
  if (!buffers.has(size)) buffers.set(size, Buffer.alloc(size, 0x61));
  return buffers.get(size)!;
};
/** A write on the fake connection; a rejection the test does not read (the connection's end) is handled. */
const write = (connection: RunnerConnection, path: string, size: number): Promise<unknown> => {
  const call = connection.file(fileCalls.write(path, bytes(size)));
  call.catch(() => {});
  return call;
};
const settled = (call: Promise<unknown>) => call.then(() => 'ok', (error: NodeJS.ErrnoException) => error.code);

describe('the server queue keeps the total of write bytes in flight', () => {
  it('the bound holds two of the largest writes', () => {
    expect(MAX_UPLOAD_BYTES_IN_FLIGHT).toBe(2 * MAX_FILE_BYTES);
  });

  it('at the edge: two writes of the largest size go out, one more byte waits; an answer lets it go', async () => {
    const { socket, connection } = connect();
    const a = write(connection, '/home/agent/a', MAX_FILE_BYTES);
    const b = write(connection, '/home/agent/b', MAX_FILE_BYTES);
    const c = write(connection, '/home/agent/c', 1);
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b']);
    expect(connection.uploadBytesInFlight).toBe(MAX_UPLOAD_BYTES_IN_FLIGHT);
    expect(socket.winBytes.get(socket.idOf('/home/agent/a'))).toBe(MAX_FILE_BYTES);
    expect(connection.inFlight).toBe(2);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/a'), ok: true });
    expect(await a).toBeUndefined();
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b', '/home/agent/c']);
    expect(connection.uploadBytesInFlight).toBe(MAX_FILE_BYTES + 1);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/b'), ok: true });
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/c'), ok: true });
    await Promise.all([b, c]);
    expect(connection.uploadBytesInFlight).toBe(0);
  });

  it('N parallel writes past the total: the rest wait in their order, and every one goes out and ends', async () => {
    const { socket, connection } = connect();
    const size = 40 * MiB;
    const paths = ['/home/agent/w1', '/home/agent/w2', '/home/agent/w3', '/home/agent/w4', '/home/agent/w5'];
    const calls = paths.map((path) => write(connection, path, size));
    // 3 x 40 MiB fit in 128 MiB; a fourth does not.
    expect(socket.writesSent).toEqual(paths.slice(0, 3));
    let most = connection.uploadBytesInFlight;
    for (let answered = 0; answered < paths.length; answered += 1) {
      socket.feed({ t: 'res', id: socket.idOf(paths[answered]), ok: true });
      most = Math.max(most, connection.uploadBytesInFlight);
    }
    expect(await Promise.all(calls.map(settled))).toEqual(Array(5).fill('ok'));
    expect(socket.writesSent).toEqual(paths);
    expect(most).toBe(3 * size);
    expect(most).toBeLessThanOrEqual(MAX_UPLOAD_BYTES_IN_FLIGHT);
    for (const path of paths) expect(socket.winBytes.get(socket.idOf(path))).toBe(size);
    expect(connection.uploadBytesInFlight).toBe(0);
  });

  it('a call with no bytes goes past a waiting write; a smaller write does not', async () => {
    const { socket, connection } = connect();
    void write(connection, '/home/agent/a', MAX_FILE_BYTES);
    void write(connection, '/home/agent/b', 40 * MiB);
    const big = write(connection, '/home/agent/big', MAX_FILE_BYTES);
    const small = write(connection, '/home/agent/small', 1);
    const stat = connection.file(fileCalls.stat('/home/agent/a'));
    // The stat goes out at once; the 1-byte write would fit, but it waits behind the larger one, which is never passed.
    expect(socket.frames.filter((frame) => frame.t === 'req').map((frame) => frame.path)).toEqual(['/home/agent/a', '/home/agent/b', '/home/agent/a']);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/a'), ok: true });
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b', '/home/agent/big', '/home/agent/small']);
    for (const path of ['/home/agent/b', '/home/agent/big', '/home/agent/small']) socket.feed({ t: 'res', id: socket.idOf(path), ok: true });
    await Promise.all([big, small]);
    void stat.catch(() => {});
  });

  it('a freed byte count lets no write pass an earlier one that still does not fit', async () => {
    const { socket, connection } = connect();
    for (const [path, size] of [['/home/agent/a', MAX_FILE_BYTES], ['/home/agent/b', 40 * MiB], ['/home/agent/c', 20 * MiB]] as const) {
      void write(connection, path, size);
    }
    void write(connection, '/home/agent/big', MAX_FILE_BYTES);
    void write(connection, '/home/agent/small', 1);
    // 124 MiB out. The answer to c leaves 104: big (168) still does not fit; small (105) would, and still waits.
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/c'), ok: true });
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b', '/home/agent/c']);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/b'), ok: true });
    expect(socket.writesSent.slice(3)).toEqual(['/home/agent/big']);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/a'), ok: true });
    expect(socket.writesSent.slice(3)).toEqual(['/home/agent/big', '/home/agent/small']);
  });

  it('a call queued for a slot goes when one frees, past a write that waits for bytes', async () => {
    const { socket, connection } = connect();
    void write(connection, '/home/agent/a', MAX_FILE_BYTES);
    void write(connection, '/home/agent/b', MAX_FILE_BYTES);
    const stats = Array.from({ length: MAX_IN_FLIGHT - 2 }, (_, i) => connection.file(fileCalls.stat(`/home/agent/s${i}`)));
    for (const stat of stats) stat.catch(() => {});
    expect(connection.inFlight).toBe(MAX_IN_FLIGHT);
    void write(connection, '/home/agent/waits', 1);
    const late = connection.file(fileCalls.stat('/home/agent/late'));
    late.catch(() => {});
    expect(socket.frames.some((frame) => frame.path === '/home/agent/late')).toBe(false);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/s0'), ok: false, err: { message: 'gone', code: 'ENOENT' } });
    expect(socket.frames.some((frame) => frame.path === '/home/agent/late')).toBe(true);
    expect(socket.writesSent).not.toContain('/home/agent/waits');
  });

  it('the runner\'s refusal reaches the caller with its code, and the connection stays', async () => {
    const { socket, connection } = connect();
    const a = write(connection, '/home/agent/a', 1);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/a'), ok: false, err: { message: 'full', code: AGENT_UPLOAD_BUDGET_FULL } });
    expect(await settled(a)).toBe(AGENT_UPLOAD_BUDGET_FULL);
    expect(socket.destroyed).toBe(false);
    expect(connection.uploadBytesInFlight).toBe(0);
  });

  it('a refused write frees its bytes as an ok answer does', async () => {
    const { socket, connection } = connect();
    const a = write(connection, '/home/agent/a', MAX_FILE_BYTES);
    void write(connection, '/home/agent/b', MAX_FILE_BYTES);
    const c = write(connection, '/home/agent/c', 2);
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/a'), ok: false, err: { message: 'denied', code: 'EACCES' } });
    expect(await settled(a)).toBe('EACCES');
    expect(socket.writesSent).toContain('/home/agent/c');
    expect(connection.uploadBytesInFlight).toBe(MAX_FILE_BYTES + 2);
    void c.catch(() => {});
  });

  it('a waiting write that passes its deadline leaves the queue unsent, and the write behind it goes at once', async () => {
    const { socket, connection, logs } = connect({ fileAnswerMs: 150 });
    const a = write(connection, '/home/agent/a', MAX_FILE_BYTES);
    void a.catch(() => {});
    // 64 + 40 MiB out; 64 MiB more does not fit and waits; 1 byte waits behind it.
    void write(connection, '/home/agent/b', 40 * MiB).catch(() => {});
    const waiting = write(connection, '/home/agent/waiting', MAX_FILE_BYTES);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const behind = write(connection, '/home/agent/behind', 1);
    void behind.catch(() => {});
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b']);
    expect(await settled(waiting)).toBe('ETIMEDOUT');
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b', '/home/agent/behind']);
    expect(connection.uploadBytesInFlight).toBe(MAX_FILE_BYTES + 40 * MiB + 1);
    expect(socket.destroyed).toBe(false);
    // One line is the trace of the cause (r1 N2): a and b passed their deadlines first, so their bytes are tombstones.
    expect(logs.filter(([event]) => event === 'runner-upload-queue-timeout')).toEqual([
      ['runner-upload-queue-timeout', { pid: 4242, size: MAX_FILE_BYTES, uploadBytes: MAX_FILE_BYTES + 40 * MiB, tombstoneBytes: MAX_FILE_BYTES + 40 * MiB }],
    ]);
  });

  it('a sent write past its deadline keeps its bytes until the runner answers it (the runner still holds them)', async () => {
    const { socket, connection } = connect({ fileAnswerMs: 80 });
    const a = write(connection, '/home/agent/a', MAX_FILE_BYTES);
    expect(await settled(a)).toBe('ETIMEDOUT');
    expect(connection.abandoned).toBe(1);
    expect(connection.uploadBytesInFlight).toBe(MAX_FILE_BYTES);
    void write(connection, '/home/agent/b', MAX_FILE_BYTES).catch(() => {});
    const c = write(connection, '/home/agent/c', 1);
    void c.catch(() => {});
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b']);
    // The late answer frees the bytes.
    socket.feed({ t: 'res', id: socket.idOf('/home/agent/a'), ok: true });
    expect(connection.abandoned).toBe(0);
    expect(socket.writesSent).toEqual(['/home/agent/a', '/home/agent/b', '/home/agent/c']);
    expect(connection.uploadBytesInFlight).toBe(MAX_FILE_BYTES + 1);
  });

  it('the end of the connection rejects the waiting writes and frees every byte', async () => {
    const { socket, connection } = connect();
    const calls = ['/home/agent/a', '/home/agent/b', '/home/agent/c'].map((path) => write(connection, path, MAX_FILE_BYTES));
    socket.destroy();
    expect(await Promise.all(calls.map(settled))).toEqual(['ERUNNERLOST', 'ERUNNERLOST', 'ERUNNERLOST']);
    expect(connection.uploadBytesInFlight).toBe(0);
  });

  it('writes that wait for bytes count against the queue bound, with free slots', async () => {
    const { connection } = connect();
    void write(connection, '/home/agent/a', MAX_FILE_BYTES).catch(() => {});
    void write(connection, '/home/agent/b', MAX_FILE_BYTES).catch(() => {});
    expect(connection.inFlight).toBeLessThan(MAX_IN_FLIGHT);
    for (let i = 0; i < MAX_QUEUED; i += 1) void write(connection, `/home/agent/q${i}`, 1).catch(() => {});
    expect(await settled(write(connection, '/home/agent/over', 1))).toBe('EAGAIN');
    // A call with no bytes still goes out: it waits for no bytes.
    const stat = connection.file(fileCalls.stat('/home/agent/a'));
    void stat.catch(() => {});
    expect(connection.inFlight).toBe(3);
  });
});

/** Two connected sockets over an abstract unix socket. */
let n = 0;
const socketPair = async (): Promise<{ serverEnd: net.Socket; runnerEnd: net.Socket }> => {
  n += 1;
  const path = `\0pmux-upload-pair-${process.pid}-${n}`;
  const listener = net.createServer();
  const accepted = new Promise<net.Socket>((resolve) => listener.once('connection', resolve));
  await new Promise<void>((resolve) => listener.listen(path, resolve));
  const runnerEnd = net.createConnection(path);
  const serverEnd = await accepted;
  cleanups.push(() => {
    serverEnd.destroy();
    runnerEnd.destroy();
    listener.close();
  });
  return { serverEnd, runnerEnd };
};

const waitFor = async (check: () => boolean, ms = 5_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe.skipIf(process.platform !== 'linux')('the runner refuses a write past the total, and only that write', () => {
  it('past the total: that write is refused after its chunks, its bytes dropped; the connection stays; an answer frees', async () => {
    const pair = await socketPair();
    const logs: Array<[string, Record<string, unknown>]> = [];
    const writes: Array<[string, number]> = [];
    const release: Array<() => void> = [];
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: {
        ...LOCAL_AGENT_SIDE.files,
        write: (file, data) => {
          writes.push([file, Buffer.byteLength(data)]);
          return new Promise<void>((resolve) => release.push(resolve));
        },
      },
    };
    let ended = false;
    void runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side }).then(() => {
      ended = true;
    });
    const answers: Record<string, unknown>[] = [];
    const reader = new FrameReader();
    pair.serverEnd.on('data', (chunk: Buffer) => {
      for (const frame of reader.push(chunk)) if (frame.t === 'res') answers.push(frame);
    });
    const send = (frame: object) => pair.serverEnd.write(encodeFrame(frame));
    const req = (id: number, size: number) => send({ t: 'req', id, op: 'file', call: 'write', path: `/home/agent/f${id}`, size });
    const win = (id: number, data: Buffer) => send({ t: 'win', id, b64: data.toString('base64') });
    // 64 MiB + (64 MiB - 1) declared and held (their bytes never come), then 1 byte: exactly the total.
    req(1, MAX_FILE_BYTES);
    req(2, MAX_FILE_BYTES - 1);
    req(3, 1);
    win(3, Buffer.from('x'));
    await waitFor(() => writes.length === 1);
    expect(writes).toEqual([['/home/agent/f3', 1]]);
    // One byte more is past the total: refused after both of its chunks, and its bytes never reach the side.
    req(4, MAX_CHUNK_BYTES + 1);
    win(4, Buffer.alloc(MAX_CHUNK_BYTES, 0x62));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(answers).toEqual([]);
    win(4, Buffer.from('c'));
    await waitFor(() => answers.length === 1);
    expect(answers[0]).toMatchObject({ t: 'res', id: 4, ok: false, err: { code: AGENT_UPLOAD_BUDGET_FULL } });
    expect(writes).toHaveLength(1);
    expect(logs.find(([event]) => event === 'runner-upload-refused')?.[1]).toMatchObject({ id: 4, size: MAX_CHUNK_BYTES + 1, held: MAX_UPLOAD_BYTES_IN_FLIGHT });
    // The connection stays (the next test shows the refused id is clear).
    expect(ended).toBe(false);
    // The 1-byte write ends: its byte is free, and a new 1-byte write runs.
    release[0]();
    await waitFor(() => answers.length === 2);
    expect(answers[1]).toMatchObject({ t: 'res', id: 3, ok: true });
    req(5, 1);
    win(5, Buffer.from('y'));
    await waitFor(() => writes.length === 2);
    expect(writes[1]).toEqual(['/home/agent/f5', 1]);
    expect(logs.filter(([event]) => event === 'runner-upload-refused')).toHaveLength(1);
    expect(ended).toBe(false);
  });

  it('after a refusal, a chunk for the refused id is a protocol error (the id is cleared)', async () => {
    const pair = await socketPair();
    const logs: Array<[string, Record<string, unknown>]> = [];
    const side: IAgentSide = { ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, write: () => new Promise<void>(() => {}) } };
    const done = runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side });
    const send = (frame: object) => pair.serverEnd.write(encodeFrame(frame));
    send({ t: 'req', id: 1, op: 'file', call: 'write', path: '/home/agent/a', size: MAX_FILE_BYTES });
    send({ t: 'req', id: 2, op: 'file', call: 'write', path: '/home/agent/b', size: MAX_FILE_BYTES });
    send({ t: 'req', id: 3, op: 'file', call: 'write', path: '/home/agent/c', size: 1 });
    send({ t: 'win', id: 3, b64: 'eA==' });
    send({ t: 'win', id: 3, b64: 'eA==' });
    await done;
    expect(logs.at(-1)).toEqual(['runner-protocol-error', { reason: 'file bytes for id 3, which takes none' }]);
  });
});

describe.skipIf(process.platform !== 'linux')('through a real runner', () => {
  it('N parallel writes past the total all land; the runner never holds more than the total and refuses none', async () => {
    let held = 0;
    let most = 0;
    const landed: number[] = [];
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: {
        ...LOCAL_AGENT_SIDE.files,
        write: async (_file, data) => {
          const size = Buffer.byteLength(data);
          held += size;
          most = Math.max(most, held);
          await new Promise((resolve) => setTimeout(resolve, 20));
          held -= size;
          landed.push(size);
        },
      },
    };
    const socketPath = `\0pmux-upload-runner-${process.pid}`;
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid: 90_001, uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    const runnerLogs: string[] = [];
    const handle = startRunner({ socketPath, log: (event) => runnerLogs.push(event), side, retryMs: 20, env: RUNNER_POOL_ENV });
    cleanups.push(() => handle.stop());
    await waitFor(() => server.side.live !== null);
    const live = server.side.live;
    const size = 48 * MiB;
    const data = bytes(size);
    const calls = [1, 2, 3, 4].map((i) => settled(server.side.files.write(`/home/agent/n${i}`, data)));
    // Two of 48 MiB went out; the other two wait in the server's queue.
    expect(live?.uploadBytesInFlight).toBe(2 * size);
    expect(await Promise.all(calls)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(landed).toEqual([size, size, size, size]);
    expect(most).toBeLessThanOrEqual(MAX_UPLOAD_BYTES_IN_FLIGHT);
    expect(live?.uploadBytesInFlight).toBe(0);
    expect(runnerLogs).not.toContain('runner-upload-refused');
    expect(runnerLogs).not.toContain('runner-protocol-error');
    expect(server.side.live).toBe(live);
  }, 30_000);
});

describe.skipIf(process.platform !== 'linux')('the runner counts write bytes for the process, not the session (#164 r1 L1)', () => {
  it('writes that hang past a reconnect still count: the next session refuses past the total and keeps its connection', async () => {
    const hung: Array<() => void> = [];
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: { ...LOCAL_AGENT_SIDE.files, write: () => new Promise<void>((resolve) => hung.push(resolve)) },
    };
    const socketPath = `\0pmux-upload-reconnect-${process.pid}`;
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid: 90_002, uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    const runnerLogs: Array<[string, Record<string, unknown>]> = [];
    const handle = startRunner({ socketPath, log: (event, fields) => runnerLogs.push([event, fields]), side, retryMs: 20, env: RUNNER_POOL_ENV });
    cleanups.push(() => handle.stop());
    await waitFor(() => server.side.live !== null);
    const first = server.side.live!;
    // Session 1: two writes of the largest size reach the side and hang there, holding the whole total.
    const hanging = [1, 2].map((i) => settled(server.side.files.write(`/home/agent/h${i}`, bytes(MAX_FILE_BYTES))));
    await waitFor(() => hung.length === 2, 10_000);
    first.close('test: the connection ends while the writes run');
    expect(await Promise.all(hanging)).toEqual(['ERUNNERLOST', 'ERUNNERLOST']);
    await waitFor(() => server.side.live !== null && server.side.live !== first);
    const second = server.side.live!;
    // Session 2: the server's count starts at 0, so it sends; the runner still holds 128 MiB and refuses that write only.
    expect(await settled(server.side.files.write('/home/agent/next', 'x'))).toBe(AGENT_UPLOAD_BUDGET_FULL);
    expect(runnerLogs.find(([event]) => event === 'runner-upload-refused')?.[1]).toMatchObject({ size: 1, held: MAX_UPLOAD_BYTES_IN_FLIGHT });
    expect(server.side.live).toBe(second);
    expect(await settled(server.side.files.stat('/'))).toBe('ok');
    // The hung writes settle: their bytes are free, and the next write runs.
    for (const release of hung.splice(0)) release();
    const next = server.side.files.write('/home/agent/after', 'y');
    await waitFor(() => hung.length === 1);
    hung[0]();
    expect(await settled(next)).toBe('ok');
    expect(server.side.live).toBe(second);
  }, 60_000);

  it('a refused write that ends with its session frees nothing: it was never counted (#164 r2)', async () => {
    const pair = await socketPair();
    const uploadBudget = { held: MAX_UPLOAD_BYTES_IN_FLIGHT };
    const done = runRunnerSession(pair.runnerEnd, { log: () => {}, side: LOCAL_AGENT_SIDE, uploadBudget });
    pair.serverEnd.write(encodeFrame({ t: 'req', id: 1, op: 'file', call: 'write', path: '/home/agent/refused', size: 2 }));
    pair.serverEnd.write(encodeFrame({ t: 'win', id: 1, b64: Buffer.from('a').toString('base64') }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    pair.serverEnd.destroy();
    await done;
    expect(uploadBudget.held).toBe(MAX_UPLOAD_BYTES_IN_FLIGHT);
  });

  it('a session that ends before a write\'s chunks all came frees that write\'s bytes', async () => {
    const pair = await socketPair();
    const uploadBudget = { held: 0 };
    const done = runRunnerSession(pair.runnerEnd, { log: () => {}, side: LOCAL_AGENT_SIDE, uploadBudget });
    pair.serverEnd.write(encodeFrame({ t: 'req', id: 1, op: 'file', call: 'write', path: '/home/agent/part', size: MAX_FILE_BYTES }));
    pair.serverEnd.write(encodeFrame({ t: 'win', id: 1, b64: Buffer.from('ab').toString('base64') }));
    await waitFor(() => uploadBudget.held === MAX_FILE_BYTES);
    pair.serverEnd.destroy();
    await done;
    expect(uploadBudget.held).toBe(0);
  });
});
