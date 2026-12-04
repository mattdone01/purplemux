import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import net from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { localProcOn, type ILocalProcIo } from '@/lib/agent-side/local-proc';
import { AGENT_PROC_ENV_VALUE_BYTES } from '@/lib/agent-side/proc';
import {
  AGENT_PROC_BUDGET_FULL, encodeFrame, FrameReader, MAX_FINDS, MAX_PROCS, PROTOCOL_VERSION,
} from '@/lib/agent-side/protocol';
import type { TProcRequest } from '@/lib/agent-side/proc-wire';
import { runRunnerSession, startRunner } from '@/lib/agent-side/runner';
import { RUNNER_POOL_ENV } from '@/lib/agent-side/runner-budgets';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import { RUNNER_TIMINGS, RunnerAgentSide, RunnerConnection, type IRunnerSocket, type IRunnerTimings } from '@/lib/agent-side/runner-side';
import type {
  IAgentExecError, IAgentProc, IAgentProcFindRequest, IAgentProcFindResult, IAgentProcRequest, IAgentSide,
} from '@/lib/agent-side/types';

// later_runner_proc: the agent process reads (`proc`) and scans (`procFind`) over the runner protocol (version 6). The
// server sends one request; the runner reads on its own side and answers the record. Every answer is checked against
// its request (proc-wire.ts), and a lie drops the runner. A connection holds at most MAX_PROCS reads and MAX_FINDS
// scans at the runner; the runner process holds at most its rows of the thread budgets (runner-budgets.ts). D3: the
// reads of one pid share a held read (runner-proc-flights.ts), so a process in D state holds one slot, not one a proof.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Waits, at most 10 s, until `check` holds. */
const waitFor = async (check: () => boolean): Promise<void> => {
  const until = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const req = (pid: number, fields: TProcRequest['fields'], extra: Partial<TProcRequest> = {}): TProcRequest =>
  ({ op: 'proc', pid, fields, ...extra });

// --- a fake runner ------------------------------------------------------------------------------------------------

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
  feed(message: object): void {
    this.emit('data', encodeFrame(message));
  }

  sentRequests(): Record<string, unknown>[] {
    return this.sent.filter((frame) => frame.t === 'req');
  }
}

type TLogLine = [string, Record<string, unknown>];

const connect = (timings: Partial<IRunnerTimings> = {}) => {
  const socket = new FakeSocket();
  const logs: TLogLine[] = [];
  const connection = new RunnerConnection(socket, 4242, (event, fields) => logs.push([event, fields]), { ...RUNNER_TIMINGS, ...timings });
  cleanups.push(() => connection.close('test end'));
  socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
  return { socket, connection, logs };
};

const dropReason = (logs: TLogLine[]): unknown => logs.find(([event]) => event === 'runner-dropped')?.[1].reason;

/** A value no rule may print: a lie that carries it must not bring it into a log. */
const PRIVATE_VALUE = 'VALUE-XYZ-7';

/** A scan that found nothing and read every process it looked at. */
const NO_MATCH = { matches: [], unread: 0 };

describe('a fake runner: a proc answer is exactly the read it asked for', () => {
  it('a read goes out as one frame, and a true answer resolves to a copy of it', async () => {
    const { socket, connection, logs } = connect();
    const read = connection.proc(req(4242, ['argv', 'env', 'startTime'], { env: ['TMUX'], expectStart: '77' }));
    expect(socket.sentRequests()).toEqual([
      { t: 'req', id: 1, op: 'proc', pid: 4242, fields: ['argv', 'env', 'startTime'], env: ['TMUX'], expectStart: '77' },
    ]);
    expect(connection.procsInFlight).toBe(1);
    const value = { pid: 4242, gone: false, argv: ['tmux', 'attach'], env: { TMUX: ['/tmp/tmux-1/default,1,0'] }, startTime: '77' };
    socket.feed({ t: 'res', id: 1, ok: true, value });
    expect(await read).toEqual(value);
    expect(connection.procsInFlight).toBe(0);
    expect(dropReason(logs)).toBeUndefined();
  });

  it('a gone record: every field null', async () => {
    const { socket, connection } = connect();
    const read = connection.proc(req(4242, ['state', 'argv']));
    socket.feed({ t: 'res', id: 1, ok: true, value: { pid: 4242, gone: true, state: null, argv: null } });
    expect(await read).toEqual({ pid: 4242, gone: true, state: null, argv: null });
  });

  it.each([
    ['another pid', { pid: 4243, gone: false, argv: ['x'] }, 'proc answer: pid: not the pid asked'],
    ['a field not asked', { pid: 4242, gone: false, argv: ['x'], cwd: '/' }, 'proc answer: record: not the fields asked'],
    ['a value in a gone record', { pid: 4242, gone: true, argv: [PRIVATE_VALUE] }, 'proc answer: argv: a value in a gone record'],
    ['an argv part that is no word', { pid: 4242, gone: false, argv: [PRIVATE_VALUE, 7] }, 'proc answer: argv: a part that is not a word'],
  ])('a lie (%s) drops the runner; the log names the field and the rule, never a value', async (_name, value, reason) => {
    const { socket, connection, logs } = connect();
    const read = connection.proc(req(4242, ['argv']));
    socket.feed({ t: 'res', id: 1, ok: true, value });
    await expect(read).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
    expect(JSON.stringify(logs)).not.toContain(PRIVATE_VALUE);
    expect(connection.isOpen).toBe(false);
    expect(connection.procsInFlight).toBe(0);
  });

  it('an env answer with a name not asked drops the runner, and neither the name nor its value reaches the log', async () => {
    const { socket, connection, logs } = connect();
    const read = connection.proc(req(4242, ['env'], { env: ['PMUX_TAB_ID'] }));
    socket.feed({ t: 'res', id: 1, ok: true, value: { pid: 4242, gone: false, env: { PMUX_TAB_ID: ['tab-1'], PMUX_URL: [PRIVATE_VALUE] } } });
    await expect(read).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe('proc answer: env: not the names asked');
    expect(JSON.stringify(logs)).not.toMatch(new RegExp(`${PRIVATE_VALUE}|PMUX_URL`));
  });

  it('a start time other than the one expected is a lie: the runner must answer gone', async () => {
    const { socket, connection, logs } = connect();
    const read = connection.proc(req(4242, ['startTime'], { expectStart: '77' }));
    socket.feed({ t: 'res', id: 1, ok: true, value: { pid: 4242, gone: false, startTime: '78' } });
    await expect(read).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe('proc answer: startTime: not the start time expected');
  });

  it('a refusal from the runner reaches the caller with its code, and the connection stays', async () => {
    const { socket, connection } = connect();
    const read = connection.proc(req(4242, ['state']));
    socket.feed({ t: 'res', id: 1, ok: false, err: { message: 'the runner runs 64 proc calls now', code: AGENT_PROC_BUDGET_FULL } });
    await expect(read).rejects.toMatchObject({ code: AGENT_PROC_BUDGET_FULL, message: 'the runner runs 64 proc calls now' });
    expect(connection.isOpen).toBe(true);
    expect(connection.procsInFlight).toBe(0);
  });

  it('a scan: its matches and its unread count, checked; the start bound goes on the wire', async () => {
    const { socket, connection, logs } = connect();
    const scan = connection.procFind({ op: 'procFind', env: { name: 'PMUX_TAB_ID', value: 'tab-1' }, startedAfter: '41' });
    expect(socket.sentRequests()).toEqual([
      { t: 'req', id: 1, op: 'procFind', env: { name: 'PMUX_TAB_ID', value: 'tab-1' }, startedAfter: '41' },
    ]);
    const value = { matches: [{ pid: 300, startTime: '9' }, { pid: 301, startTime: '10' }], unread: 2 };
    socket.feed({ t: 'res', id: 1, ok: true, value });
    expect(await scan).toEqual(value);
    expect(dropReason(logs)).toBeUndefined();
  });

  it.each([
    ['matches out of order', { matches: [{ pid: 301, startTime: '9' }, { pid: 300, startTime: '10' }], unread: 0 }, 'proc answer: match pid: not ascending pids above 1'],
    ['the list of matches alone (protocol 5)', [{ pid: 300, startTime: '9' }], 'proc answer: scan: not matches and an unread count'],
    ['no unread count', { matches: [] }, 'proc answer: scan: not matches and an unread count'],
    ['an unread count that is text', { matches: [], unread: '1' }, 'proc answer: unread: not a count of processes'],
    ['a negative unread count', { matches: [], unread: -1 }, 'proc answer: unread: not a count of processes'],
  ])('a scan lie (%s) drops the runner', async (_name, value, reason) => {
    const { socket, connection, logs } = connect();
    const lie = connection.procFind({ op: 'procFind' });
    socket.feed({ t: 'res', id: 1, ok: true, value });
    await expect(lie).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
  });
});

describe(`a connection holds at most ${MAX_PROCS} proc reads and ${MAX_FINDS} scans at the runner`, () => {
  it(`the read past ${MAX_PROCS} waits in the queue; a scan passes it; an answer sends it`, async () => {
    const { socket, connection } = connect();
    const reads = Array.from({ length: MAX_PROCS + 1 }, (_, i) => connection.proc(req(1000 + i, ['state'])));
    cleanups.push(() => Promise.all(reads.map((read) => read.catch(() => {}))));
    expect(socket.sentRequests().map((frame) => frame.op)).toEqual(Array(MAX_PROCS).fill('proc'));
    expect(connection.procsInFlight).toBe(MAX_PROCS);
    // an id is given when a call goes out: the scan goes now, the waiting read after it
    const scan = connection.procFind({ op: 'procFind' });
    expect(socket.sentRequests().at(-1)).toMatchObject({ op: 'procFind', id: MAX_PROCS + 1 });
    socket.feed({ t: 'res', id: MAX_PROCS + 1, ok: true, value: NO_MATCH });
    expect(await scan).toEqual(NO_MATCH);
    expect(socket.sentRequests()).toHaveLength(MAX_PROCS + 1);
    socket.feed({ t: 'res', id: 1, ok: true, value: { pid: 1000, gone: false, state: 'S' } });
    await reads[0];
    expect(socket.sentRequests().at(-1)).toMatchObject({ op: 'proc', id: MAX_PROCS + 2, pid: 1000 + MAX_PROCS });
    expect(connection.procsInFlight).toBe(MAX_PROCS);
    connection.close('test end');
    expect(connection.procsInFlight).toBe(0);
    await Promise.all(reads.map((read) => read.catch(() => {})));
  });

  it(`the scan past ${MAX_FINDS} waits in the queue, and goes when one answers`, async () => {
    const { socket, connection } = connect();
    const scans = Array.from({ length: MAX_FINDS + 1 }, () => connection.procFind({ op: 'procFind' }));
    cleanups.push(() => Promise.all(scans.map((scan) => scan.catch(() => {}))));
    expect(socket.sentRequests().map((frame) => frame.op)).toEqual(Array(MAX_FINDS).fill('procFind'));
    socket.feed({ t: 'res', id: 1, ok: true, value: NO_MATCH });
    await scans[0];
    expect(socket.sentRequests().map((frame) => frame.id)).toEqual([1, 2, 3]);
    connection.close('test end');
    await Promise.all(scans.map((scan) => scan.catch(() => {})));
  });

  it('a read past its deadline keeps its slot until the runner answers it: its error carries the hold', async () => {
    const { socket, connection, logs } = connect();
    const late = await connection.proc(req(4242, ['argv']), 20).catch((error: IAgentExecError) => error);
    expect(late).toMatchObject({ code: 'ETIMEDOUT' });
    expect((late as IAgentExecError).held).toBeInstanceOf(Promise);
    expect(connection.procsInFlight).toBe(1);
    let ended = false;
    void (late as IAgentExecError).held!.then(() => { ended = true; });
    socket.feed({ t: 'res', id: 1, ok: true, value: { pid: 4242, gone: false, argv: ['x'] } });
    await waitFor(() => ended);
    expect(connection.procsInFlight).toBe(0);
    expect(dropReason(logs)).toBeUndefined();
  });
});

// --- a runner session: the runner's own side, its bounds and its budget -------------------------------------------

let pairSeq = 0;
const socketPair = async (): Promise<{ serverEnd: net.Socket; runnerEnd: net.Socket }> => {
  pairSeq += 1;
  const where = `\0pmux-runner-proc-pair-${process.pid}-${pairSeq}`;
  const listener = net.createServer();
  const accepted = new Promise<net.Socket>((resolve) => listener.once('connection', resolve));
  await new Promise<void>((resolve) => listener.listen(where, resolve));
  const runnerEnd = net.createConnection(where);
  const serverEnd = await accepted;
  cleanups.push(() => {
    serverEnd.destroy();
    runnerEnd.destroy();
    listener.close();
  });
  return { serverEnd, runnerEnd };
};

/** The frames a fake server reads from a runner, from now on. */
const frameLog = (socket: net.Socket): Record<string, unknown>[] => {
  const reader = new FrameReader();
  const frames: Record<string, unknown>[] = [];
  socket.on('data', (chunk: Buffer) => frames.push(...reader.push(chunk)));
  return frames;
};
const answers = (frames: Record<string, unknown>[]): Record<string, unknown>[] => frames.filter((frame) => frame.t === 'res');

const procFrame = (id: number, pid: number, fields: TProcRequest['fields'] = ['state']) => encodeFrame({ t: 'req', id, op: 'proc', pid, fields });
const findFrame = (id: number) => encodeFrame({ t: 'req', id, op: 'procFind' });

/** A side whose reads wait until the test ends them; each read is recorded. */
const heldSide = () => {
  const reads: Array<{ request: IAgentProcRequest | IAgentProcFindRequest; end: () => void }> = [];
  const side: IAgentSide = {
    ...LOCAL_AGENT_SIDE,
    proc: (request) => new Promise<IAgentProc>((resolve) => {
      reads.push({ request, end: () => resolve({ pid: request.pid, gone: false, state: 'S' } as IAgentProc) });
    }),
    procFind: (request) => new Promise<IAgentProcFindResult>((resolve) => {
      reads.push({ request, end: () => resolve({ matches: [], unread: 0 }) });
    }),
  };
  return { side, reads };
};

describe.skipIf(process.platform !== 'linux')('the runner reads a process on its own side', () => {
  it('a read and a scan run on the side the runner was given, and each answer goes back by its id', async () => {
    const pair = await socketPair();
    const asked: unknown[] = [];
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      proc: async (request) => {
        asked.push(request);
        return { pid: request.pid, gone: false, comm: 'bash' } as IAgentProc;
      },
      procFind: async (request, options) => {
        asked.push(request, options);
        return { matches: [{ pid: 600, startTime: '5' }], unread: 1 };
      },
    };
    const logs: TLogLine[] = [];
    void runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side, findEnvironAtOnce: 1 });
    const frames = frameLog(pair.serverEnd);
    pair.serverEnd.write(procFrame(1, 600, ['comm']));
    pair.serverEnd.write(encodeFrame({ t: 'req', id: 2, op: 'procFind', env: { name: 'PMUX_TAB_ID', value: 'tab-7' }, startedAfter: '3' }));
    await waitFor(() => answers(frames).length === 2);
    // the scan reads at most the environs at once that the session's finds row allows (#223 r1 (1))
    expect(asked).toEqual([
      { pid: 600, fields: ['comm'] },
      { env: { name: 'PMUX_TAB_ID', value: 'tab-7' }, startedAfter: '3' }, { environAtOnce: 1 },
    ]);
    expect(answers(frames).sort((a, b) => (a.id as number) - (b.id as number))).toEqual([
      { t: 'res', id: 1, ok: true, value: { pid: 600, gone: false, comm: 'bash' } },
      { t: 'res', id: 2, ok: true, value: { matches: [{ pid: 600, startTime: '5' }], unread: 1 } },
    ]);
    expect(logs).toEqual([]);
  });

  it('past the process limit a read is refused with its code and logged, the session stays, and a scan still runs', async () => {
    const pair = await socketPair();
    const { side, reads } = heldSide();
    const logs: TLogLine[] = [];
    const procBudget = { procs: 0, finds: 0 };
    void runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side, procBudget, procLimit: 1, findLimit: 1 });
    const frames = frameLog(pair.serverEnd);
    pair.serverEnd.write(procFrame(1, 700));
    await waitFor(() => reads.length === 1);
    pair.serverEnd.write(procFrame(2, 701));
    await waitFor(() => answers(frames).length === 1);
    expect(answers(frames)).toEqual([
      { t: 'res', id: 2, ok: false, err: { message: 'the runner runs 1 proc calls now', code: AGENT_PROC_BUDGET_FULL } },
    ]);
    expect(logs).toEqual([['runner-proc-refused', { id: 2, op: 'proc', held: 1, max: 1 }]]);
    expect(procBudget).toEqual({ procs: 1, finds: 0 });
    // the scan's row is its own
    pair.serverEnd.write(findFrame(3));
    await waitFor(() => reads.length === 2);
    expect(procBudget).toEqual({ procs: 1, finds: 1 });
    for (const { end } of reads) end();
    await waitFor(() => answers(frames).length === 3);
    expect(procBudget).toEqual({ procs: 0, finds: 0 });
  });

  it.each([
    ['proc reads', MAX_PROCS, (id: number) => procFrame(id, 800 + id), `more than ${MAX_PROCS} proc reads in flight`],
    ['proc scans', MAX_FINDS, findFrame, `more than ${MAX_FINDS} proc scans in flight`],
  ])('a server that sends more %s at once than a connection holds is dropped by the runner', async (_name, max, frame, reason) => {
    const pair = await socketPair();
    const { side, reads } = heldSide();
    cleanups.push(() => { for (const { end } of reads) end(); });
    const logs: TLogLine[] = [];
    const done = runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side });
    for (let id = 1; id <= max; id += 1) pair.serverEnd.write(frame(id));
    await waitFor(() => reads.length === max);
    expect(logs).toEqual([]);
    pair.serverEnd.write(frame(max + 1));
    await done;
    expect(logs).toEqual([['runner-protocol-error', { reason }]]);
  });
});

// --- a real runner -----------------------------------------------------------------------------------------------

const UID = process.getuid?.() ?? 0;
let serverSeq = 0;

/**
 * A server and a runner dialed to it, in this process; the runner reads through `side`. It starts with the unit's
 * pool (RUNNER_POOL_ENV), so its rows are the table's: the test process's own pool would scale them down.
 */
const realRunner = async (side: IAgentSide = LOCAL_AGENT_SIDE, serverSide?: RunnerAgentSide): Promise<IRunnerServer> => {
  serverSeq += 1;
  const socketPath = `\0pmux-runner-proc-test-${process.pid}-${serverSeq}`;
  const server = startRunnerServer({
    path: socketPath, allowedUid: UID, peercred: () => ({ pid: 71_000 + serverSeq, uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS,
    ...(serverSide ? { side: serverSide } : {}),
  });
  await server.listening;
  cleanups.push(() => server.close());
  const handle = startRunner({ socketPath, log: () => {}, side, retryMs: 20, env: RUNNER_POOL_ENV });
  cleanups.push(() => handle.stop());
  await waitFor(() => server.side.live !== null);
  return server;
};

/** A child of this process that sleeps, with the tab marker in its environment. */
const sleeper = async (marker: string): Promise<ChildProcess & { pid: number }> => {
  const child = spawn('sleep', ['30'], { env: { ...process.env, PMUX_TAB_ID: marker }, stdio: 'ignore' });
  cleanups.push(() => { child.kill('SIGKILL'); });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  // the environ is the new program's once exec ends: comm reads `sleep`
  await waitFor(() => {
    try {
      return fs.readFileSync(`/proc/${child.pid}/comm`, 'utf-8').trim() === 'sleep';
    } catch {
      return false;
    }
  });
  return child as ChildProcess & { pid: number };
};

const outcome = (call: Promise<unknown>): Promise<unknown> =>
  call.then((value) => ({ value }), (error: NodeJS.ErrnoException) => ({ code: error.code ?? error.constructor.name }));

describe.skipIf(process.platform !== 'linux')('process reads through a real runner answer as the local side does', () => {
  it('reads, a start time that names another process, a gone pid, a refused request, and a scan by the marker', async () => {
    const server = await realRunner();
    const marker = `tab-runner-proc-${process.pid}`;
    const child = await sleeper(marker);
    const start = (await LOCAL_AGENT_SIDE.proc({ pid: child.pid, fields: ['startTime'] })).startTime!;
    const ended = spawn('true', [], { stdio: 'ignore' });
    await new Promise((resolve) => ended.once('exit', resolve));
    const requests: IAgentProcRequest[] = [
      { pid: child.pid, fields: ['state', 'ppid', 'pgid', 'startTime', 'comm', 'argv', 'cwd', 'children', 'env'], env: ['PMUX_TAB_ID', 'TMUX'] },
      { pid: child.pid, fields: ['argv', 'startTime'], expectStart: start },
      // the wire asks startTime too, checks it, and the side drops it again (#223 r1 (7))
      { pid: child.pid, fields: ['argv'], expectStart: start },
      { pid: child.pid, fields: ['argv'], expectStart: String(BigInt(start) + BigInt(1)) },
      { pid: ended.pid!, fields: ['state', 'argv'] },
      { pid: 1, fields: ['state'] },
      { pid: child.pid, fields: [] },
    ];
    // The sleeper's state may read R (running) for a moment, between two reads: the comparison reads it as S.
    const steady = (read: unknown): unknown => {
      const value = (read as { value?: { state?: string | null } }).value;
      return value?.state === 'R' ? { ...(read as object), value: { ...value, state: 'S' } } : read;
    };
    for (const request of requests) {
      const label = JSON.stringify(request);
      expect(steady(await outcome(server.side.proc(request))), label).toEqual(steady(await outcome(LOCAL_AGENT_SIDE.proc(request))));
    }
    const read = await server.side.proc(requests[0]);
    expect(read).toMatchObject({ pid: child.pid, gone: false, comm: 'sleep', argv: ['sleep', '30'], env: { PMUX_TAB_ID: [marker], TMUX: [] } });
    expect(await server.side.proc({ pid: child.pid, fields: ['argv'], expectStart: start })).toEqual({ pid: child.pid, gone: false, argv: ['sleep', '30'] });
    // The unread count reads the whole host, so only its type is pinned here; proc.test.ts pins its rule (#223 r1 (2)).
    const scan: IAgentProcFindRequest = { env: { name: 'PMUX_TAB_ID', value: marker }, startedAfter: start };
    const found = await server.side.procFind(scan);
    expect(found.matches).toEqual([{ pid: child.pid, startTime: start }]);
    expect(Number.isSafeInteger(found.unread) && found.unread >= 0).toBe(true);
    expect(found.matches).toEqual((await LOCAL_AGENT_SIDE.procFind(scan)).matches);
    expect(await outcome(server.side.procFind({ env: { name: 'HOME', value: 'x' } } as unknown as IAgentProcFindRequest)))
      .toEqual(await outcome(LOCAL_AGENT_SIDE.procFind({ env: { name: 'HOME', value: 'x' } } as unknown as IAgentProcFindRequest)));
  });
});

describe.skipIf(process.platform !== 'linux')('a read that waited in a full queue goes again for a later caller (#223 r1 (3))', () => {
  it('the first caller fails at its own deadline; a caller that joined later gets the record when a slot frees', async () => {
    const deadline = 1_000;
    const held: Array<() => void> = [];
    cleanups.push(() => { for (const end of held.splice(0)) end(); });
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      proc: async (request) => {
        if (request.pid !== 7777) await new Promise<void>((resolve) => held.push(resolve));
        return { pid: request.pid, gone: false, state: 'S' } as IAgentProc;
      },
    };
    const server = await realRunner(side, new RunnerAgentSide(() => {}, deadline));
    // MAX_PROCS reads of other pids fill the connection; the side holds them
    const fill = Array.from({ length: MAX_PROCS }, (_, i) => outcome(server.side.proc({ pid: 9000 + i, fields: ['state'] })));
    await waitFor(() => held.length === MAX_PROCS);
    const first = outcome(server.side.proc({ pid: 7777, fields: ['state'] }));
    await new Promise((resolve) => setTimeout(resolve, deadline / 2));
    const later = outcome(server.side.proc({ pid: 7777, fields: ['state'] }));
    expect(await first).toEqual({ code: 'ETIMEDOUT' });
    // never sent: the read goes again for the later caller and waits for a slot; one held read ends and frees it
    held.shift()!();
    expect(await later).toEqual({ value: { pid: 7777, gone: false, state: 'S' } });
    for (const end of held.splice(0)) end();
    await Promise.all(fill);
  });
});

describe.skipIf(process.platform !== 'linux')('the size rule through a real runner (#223 r1 (6))', () => {
  it('a record past AGENT_PROC_ANSWER_BYTES reaches the server as unreadable (every field null), never gone, and the runner stays', async () => {
    // 3 names of 16 values of 4,096 control bytes: each byte is 6 bytes of JSON, so about 1.2 MB, past the frame too.
    const value = '\u0001'.repeat(AGENT_PROC_ENV_VALUE_BYTES);
    const names = ['PMUX_TAB_ID', 'PMUX_URL', 'TMUX'] as const;
    const environ = Buffer.from(`${names.flatMap((name) => Array.from({ length: 16 }, () => `${name}=${value}`)).join('\0')}\0`);
    const io: ILocalProcIo = {
      platform: 'linux',
      euid: () => UID,
      selfPid: process.pid,
      readFile: async (file) => {
        if (file === '/proc/4242/stat') return Buffer.from(`4242 (big) S 1 4242 ${Array(16).fill('0').join(' ')} 77 0 0\n`);
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      readHead: async (file, max) => {
        if (file !== '/proc/4242/environ') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return { data: environ.subarray(0, max), more: environ.length > max };
      },
      readlink: async () => '/w',
      readdir: async () => ['4242'],
      ownerUid: async () => UID,
    };
    const server = await realRunner({ ...LOCAL_AGENT_SIDE, proc: localProcOn(io).proc });
    const all = await server.side.proc({ pid: 4242, fields: ['cwd', 'env'], env: [...names] });
    expect(all).toEqual({ pid: 4242, gone: false, cwd: null, env: null });
    expect((await server.side.proc({ pid: 4242, fields: ['env'], env: ['TMUX'] })).env?.TMUX).toHaveLength(16);
    expect(server.side.live).not.toBeNull();
  });
});

describe.skipIf(process.platform !== 'linux')('a scan through a real runner leaves out the runner itself (#223 r1 (8))', () => {
  it('procFind({}) lists the runner\'s own processes but not the runner\'s pid', async () => {
    // The runner runs in this test process: its pid is process.pid, and the sleeper is its child.
    const server = await realRunner();
    const child = await sleeper(`tab-runner-self-${process.pid}`);
    const found = await server.side.procFind({});
    const pids = found.matches.map(({ pid }) => pid);
    expect(pids).toContain(child.pid);
    expect(pids).not.toContain(process.pid);
    expect((await LOCAL_AGENT_SIDE.procFind({})).matches.map(({ pid }) => pid)).not.toContain(process.pid);
  });
});

describe.skipIf(process.platform !== 'linux')('D3: the reads of a process in D state hold one slot (lead ruling)', () => {
  it('two proofs that read one D-state pid hold one slot; a different read waits; a healthy read of another pid answers', async () => {
    const STUCK = 424_242;
    const sideReads: IAgentProcRequest[] = [];
    let unstick: () => void = () => {};
    const stuck = new Promise<void>((resolve) => { unstick = resolve; });
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      proc: async (request) => {
        sideReads.push(request);
        if (request.pid === STUCK) await stuck;
        return { pid: request.pid, gone: false, ...Object.fromEntries(request.fields.map((field) => [field, field === 'env' ? {} : null])) } as IAgentProc;
      },
    };
    const deadline = 150;
    const server = await realRunner(side, new RunnerAgentSide(() => {}, deadline));
    const live = server.side.live!;
    const stuckReads = () => sideReads.filter(({ pid }) => pid === STUCK).length;
    // two proofs read the pid's argv, a third its env
    const proofs = [
      outcome(server.side.proc({ pid: STUCK, fields: ['argv'] })),
      outcome(server.side.proc({ pid: STUCK, fields: ['argv'] })),
      outcome(server.side.proc({ pid: STUCK, fields: ['env'], env: ['PMUX_TAB_ID'] })),
    ];
    await waitFor(() => stuckReads() === 1);
    expect(live.procsInFlight).toBe(1);
    // a healthy read of another pid is never held behind it
    expect(await server.side.proc({ pid: 5151, fields: ['state'] })).toEqual({ pid: 5151, gone: false, state: null });
    // each proof fails at its own deadline, and the runner still holds the one read
    expect(await Promise.all(proofs)).toEqual([{ code: 'ETIMEDOUT' }, { code: 'ETIMEDOUT' }, { code: 'ETIMEDOUT' }]);
    expect(live.procsInFlight).toBe(1);
    expect(stuckReads()).toBe(1);
    // a later proof joins the held read: still one slot
    const later = outcome(server.side.proc({ pid: STUCK, fields: ['argv'] }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stuckReads()).toBe(1);
    expect(live.procsInFlight).toBe(1);
    // the process leaves D state: the late answer frees the slot, and the proof that still waits reads again
    unstick();
    expect(await later).toEqual({ value: { pid: STUCK, gone: false, argv: null } });
    expect(stuckReads()).toBe(2);
    await waitFor(() => live.procsInFlight === 0);
  });
});
