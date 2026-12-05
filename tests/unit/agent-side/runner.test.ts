import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_HOME_CWD } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { encodeFrame, KILL_GRACE_MS, MAX_IN_FLIGHT, PROTOCOL_VERSION } from '@/lib/agent-side/protocol';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { startRunner } from '@/lib/agent-side/runner';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import { RUNNER_TIMINGS, type IRunnerTimings } from '@/lib/agent-side/runner-side';

// The runner end to end (S5c; design §R2-D1): a server and a runner in this process, over an abstract unix socket.
// The kernel gate is tests/unit/agent-side/runner-gate.test.ts; here a stub gives each connection a new pid.

const MB = 1024 * 1024;
const T = 10_000;
const UID = process.getuid?.() ?? 0;

type TLogLine = [string, Record<string, unknown>];
let logs: TLogLine[] = [];
const log = (event: string, fields: Record<string, unknown>) => logs.push([event, fields]);
const runnerLogs: TLogLine[] = [];
const runnerLog = (event: string, fields: Record<string, unknown>) => runnerLogs.push([event, fields]);

let pidSeq = 50_000;
const stubCred = () => ({ pid: (pidSeq += 1), uid: UID, gid: 0 });

let n = 0;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  logs = [];
});

const serve = async (timings: Partial<IRunnerTimings> = {}): Promise<{ server: IRunnerServer; path: string }> => {
  n += 1;
  const path = `\0pmux-s5c-test-${process.pid}-${n}`;
  const server = startRunnerServer({ path, allowedUid: UID, peercred: stubCred, log, timings: { ...RUNNER_TIMINGS, ...timings } });
  await server.listening;
  cleanups.push(() => server.close());
  return { server, path };
};

const runner = (path: string, side?: IAgentSide, extra: { heartbeatMs?: number; deadAfterMs?: number; killGraceMs?: number } = {}) => {
  const handle = startRunner({ socketPath: path, log: runnerLog, side, retryMs: 20, ...extra });
  cleanups.push(() => handle.stop());
  return handle;
};

const waitFor = async (check: () => boolean, ms = 5_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** A server with one runner connected and ready. */
const ready = async (side?: IAgentSide, timings: Partial<IRunnerTimings> = {}, extra: { killGraceMs?: number } = {}) => {
  const { server, path } = await serve(timings);
  const handle = runner(path, side, extra);
  // The hello attaches the side.
  await waitFor(() => server.side.live !== null);
  return { server, path, handle };
};

const exec = (server: IRunnerServer, request: Partial<IAgentExecRequest> & Pick<IAgentExecRequest, 'file' | 'args'>) =>
  server.side.exec({ maxBuffer: MB, timeoutMs: T, ...request });

describe.skipIf(process.platform !== 'linux')('exec through the runner', () => {
  it('returns stdout and stderr, and writes the input', async () => {
    const { server } = await ready();
    expect(await exec(server, { file: 'sh', args: ['-c', 'printf out; printf err >&2'] })).toEqual({ stdout: 'out', stderr: 'err' });
    expect((await exec(server, { file: 'cat', args: [], input: 'from stdin' })).stdout).toBe('from stdin');
    expect((await exec(server, { file: 'cat', args: [], input: Buffer.from([0, 255, 10]), encoding: 'buffer' })).stdout).toEqual(Buffer.from([0, 255, 10]));
  });

  it('returns the exact bytes for a buffer, and text for UTF-8', async () => {
    const { server } = await ready();
    const bytes = await exec(server, { file: 'printf', args: ['\\303\\251\\377'], encoding: 'buffer' });
    expect(bytes.stdout).toEqual(Buffer.from([0xc3, 0xa9, 0xff]));
    expect((await exec(server, { file: 'printf', args: ['\\303\\251'] })).stdout).toBe('é');
  });

  it('rejects as execFile does: the code, the partial output, a timeout, maxBuffer, a missing file', async () => {
    const { server } = await ready();
    await expect(exec(server, { file: 'sh', args: ['-c', 'printf partial; printf why >&2; exit 3'] }))
      .rejects.toMatchObject({ code: 3, stdout: 'partial', stderr: 'why', killed: false });
    await expect(exec(server, { file: 'sleep', args: ['5'], timeoutMs: 100 })).rejects.toMatchObject({ killed: true, signal: 'SIGTERM' });
    await expect(exec(server, { file: 'head', args: ['-c', '2000', '/dev/zero'], maxBuffer: 1000 })).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    await expect(exec(server, { file: '/no/such/program', args: [] })).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a child that ignores SIGTERM: its group gets SIGKILL after the grace, that call alone rejects ETIMEDOUT, and a call beside it succeeds (review r1 F1)', async () => {
    const { server } = await ready(undefined, {}, { killGraceMs: 300 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's5c-term-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pidFile = path.join(dir, 'pid');
    const started = Date.now();
    const stubborn = exec(server, { file: 'sh', args: ['-c', `trap "" TERM; sleep 30 & echo $! > ${pidFile}; wait`], timeoutMs: 200 });
    const beside = exec(server, { file: 'printf', args: ['beside'] });
    expect((await beside).stdout).toBe('beside');
    await expect(stubborn).rejects.toMatchObject({ code: 'ETIMEDOUT', killed: true, signal: 'SIGKILL' });
    expect(Date.now() - started).toBeLessThan(2_000);
    const grandchild = Number(fs.readFileSync(pidFile, 'utf-8'));
    await waitFor(() => {
      try {
        process.kill(grandchild, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(logs.some(([e]) => e === 'runner-dropped')).toBe(false);
    expect((await exec(server, { file: 'printf', args: ['after'] })).stdout).toBe('after');
  });

  it('a side that never settles is answered ETIMEDOUT at timeout plus grace, and the connection stays', async () => {
    const hang: IAgentSide = { ...LOCAL_AGENT_SIDE, exec: () => new Promise(() => {}) };
    const { server } = await ready(hang, {}, { killGraceMs: 100 });
    const pid = server.side.live!.pid;
    await expect(exec(server, { file: 'x', args: [], timeoutMs: 100 })).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    expect(server.side.live?.pid).toBe(pid);
    expect(server.side.live?.abandoned).toBe(0);
  });

  it('the runner\'s own grace is 2 s', () => {
    expect(KILL_GRACE_MS).toBe(2_000);
  });

  it('text past maxBuffer, in characters of three bytes, rejects as execFile does and the connection stays (review r1 F4)', async () => {
    const { server } = await ready();
    const pid = server.side.live!.pid;
    await expect(exec(server, { file: 'printf', args: ['€'.repeat(20)], maxBuffer: 10 }))
      .rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout: '€'.repeat(10) });
    expect(server.side.live?.pid).toBe(pid);
    expect(logs.some(([e]) => e === 'runner-dropped')).toBe(false);
  });

  it('an overflow reads as execFile\'s: equal code, message and stdout, and no killed or signal (review r2 hunk check)', async () => {
    const { server } = await ready();
    const request: IAgentExecRequest = { file: 'head', args: ['-c', '2000', '/dev/zero'], timeoutMs: T, maxBuffer: 1000 };
    const failure = (call: Promise<unknown>) => call.then(
      () => { throw new Error('the overflow resolved'); },
      (error: unknown) => error as Record<string, unknown>,
    );
    const local = await failure(LOCAL_AGENT_SIDE.exec(request));
    const remote = await failure(server.side.exec(request));
    const facts = (error: Record<string, unknown>) => ({ code: error.code, message: error.message, stdout: error.stdout });
    expect(facts(remote)).toEqual(facts(local));
    expect(local.code).toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    expect((local.stdout as string).length).toBe(1000);
    for (const error of [local, remote]) {
      expect(error.killed).toBeFalsy();
      expect(error.signal).toBeFalsy();
    }
  });

  it('text counts its bytes against maxBuffer, as execFile does; a cut character at the end reads U+FFFD (review r2 N2)', async () => {
    const { server } = await ready();
    // 4 characters of 3 bytes: 12 bytes, so maxBuffer 11 overflows, and the cut keeps 11 - 0 characters of the chunk.
    await expect(exec(server, { file: 'printf', args: ['€€€€'], maxBuffer: 11 })).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    expect((await exec(server, { file: 'printf', args: ['€€€€'], maxBuffer: 12 })).stdout).toBe('€€€€');
    expect((await exec(server, { file: 'printf', args: ['a\\342\\202'] })).stdout).toBe('a\uFFFD');
  });

  it('carries output larger than a frame, in 64 KiB chunks, to the byte', async () => {
    const { server } = await ready();
    const { stdout } = await exec(server, { file: 'head', args: ['-c', String(3 * MB), '/dev/urandom'], maxBuffer: 4 * MB, encoding: 'buffer' });
    expect((stdout as Buffer).length).toBe(3 * MB);
  });

  it('applies env changes and the home cwd on the runner\'s side', async () => {
    const { server } = await ready();
    const { stdout } = await exec(server, { file: 'sh', args: ['-c', 'printf "%s|%s|%s" "$S5C_SET" "${S5C_GONE-unset}" "$(pwd)"'], env: { S5C_SET: 'set', S5C_GONE: null }, cwd: AGENT_HOME_CWD });
    expect(stdout).toBe(`set|unset|${fs.realpathSync(PRISTINE_ENV.HOME || '/')}`);
  });

  it('a request the runner would refuse is refused to the caller, and the connection stays', async () => {
    const { server } = await ready();
    await expect(exec(server, { file: 'x', args: [], cwd: 'relative' })).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(exec(server, { file: 'cat', args: [], input: 'x'.repeat(MB + 1) })).rejects.toMatchObject({ code: 'E2BIG' });
    expect((await exec(server, { file: 'printf', args: ['still'] })).stdout).toBe('still');
  });
});

describe.skipIf(process.platform !== 'linux')('signal through the runner', () => {
  it('ends a process group, and answers ESRCH and EINVAL as the local side does', async () => {
    const { server } = await ready();
    const child = LOCAL_AGENT_SIDE.process({ file: 'sleep', args: ['30'], detached: true });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.onExit((_code, signal) => resolve(signal)));
    await server.side.signal({ pid: child.pid!, signal: 'SIGTERM', group: true });
    expect(await exited).toBe('SIGTERM');
    await expect(server.side.signal({ pid: child.pid!, signal: 'SIGTERM' })).rejects.toMatchObject({ code: 'ESRCH' });
    await expect(server.side.signal({ pid: 1, signal: 'SIGTERM' })).rejects.toMatchObject({ code: 'EINVAL' });
  });
});

describe.skipIf(process.platform !== 'linux')('limits', () => {
  it('never has more than 64 requests in flight; the rest wait and all finish', async () => {
    let running = 0;
    let most = 0;
    const counting: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      exec: async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 30));
        running -= 1;
        return { stdout: 'ok', stderr: '' };
      },
    };
    const { server } = await ready(counting);
    const results = await Promise.all(Array.from({ length: 150 }, () => exec(server, { file: 'x', args: [] })));
    expect(results.every((r) => r.stdout === 'ok')).toBe(true);
    expect(most).toBe(MAX_IN_FLIGHT);
  });

  it('a server that opens a 65th request at a runner is dropped by the runner', async () => {
    // The runner's own check: a fake server opens 65 requests at a runner session.
    const pair = await socketPair();
    const { runRunnerSession } = await import('@/lib/agent-side/runner');
    const slow: IAgentSide = { ...LOCAL_AGENT_SIDE, exec: () => new Promise(() => {}) };
    const done = runRunnerSession(pair.runnerEnd, { log: runnerLog, side: slow });
    for (let id = 1; id <= MAX_IN_FLIGHT + 1; id += 1) {
      pair.serverEnd.write(encodeFrame({ t: 'req', id, op: 'exec', file: 'x', args: [], timeoutMs: 1000, maxBuffer: 10, encoding: 'utf-8' }));
    }
    await done;
    expect(runnerLogs.at(-1)).toEqual(['runner-protocol-error', { reason: 'more than 64 requests in flight' }]);
  });

  it.each([
    ['file bytes for an id that is not open', [{ t: 'win', id: 7, b64: 'eA==' }], 'file bytes for id 7, which takes none'],
    ['file bytes for a call that takes none', [
      { t: 'req', id: 1, op: 'file', call: 'list', path: '/nonexistent-s5c2' }, { t: 'win', id: 1, b64: 'eA==' },
    ], 'file bytes for id 1, which takes none'],
    ['file bytes past the size', [
      { t: 'req', id: 1, op: 'file', call: 'write', path: '/nonexistent-s5c2/f', size: 1 }, { t: 'win', id: 1, b64: 'eHg=' },
    ], 'file bytes past the size of request 1'],
    ['a file request with a relative path', [{ t: 'req', id: 1, op: 'file', call: 'rm', path: 'rel', recursive: true, force: true, dir: false }], 'bad path'],
  ])('a server that sends %s is dropped by the runner, and nothing is written', async (_name, frames, reason) => {
    const pair = await socketPair();
    const { runRunnerSession } = await import('@/lib/agent-side/runner');
    const writes: string[] = [];
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: { ...LOCAL_AGENT_SIDE.files, write: async (file) => { writes.push(file); }, rm: async (file) => { writes.push(file); } },
    };
    const done = runRunnerSession(pair.runnerEnd, { log: runnerLog, side });
    for (const frame of frames) pair.serverEnd.write(encodeFrame(frame));
    await done;
    expect(runnerLogs.at(-1)).toEqual(['runner-protocol-error', { reason }]);
    expect(writes).toEqual([]);
  });

  it('a write waits for all its bytes, then runs once with them', async () => {
    const pair = await socketPair();
    const { runRunnerSession } = await import('@/lib/agent-side/runner');
    const writes: Array<[string, Buffer]> = [];
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: { ...LOCAL_AGENT_SIDE.files, write: async (file, data) => { writes.push([file, Buffer.from(data)]); } },
    };
    void runRunnerSession(pair.runnerEnd, { log: runnerLog, side });
    pair.serverEnd.write(encodeFrame({ t: 'req', id: 1, op: 'file', call: 'write', path: '/x/f', size: 3 }));
    pair.serverEnd.write(encodeFrame({ t: 'win', id: 1, b64: Buffer.from('ab').toString('base64') }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toEqual([]);
    pair.serverEnd.write(encodeFrame({ t: 'win', id: 1, b64: Buffer.from('c').toString('base64') }));
    await waitFor(() => writes.length === 1);
    expect(writes).toEqual([['/x/f', Buffer.from('abc')]]);
  });
});

/** Two connected sockets over an abstract unix socket. */
const socketPair = async (): Promise<{ serverEnd: net.Socket; runnerEnd: net.Socket }> => {
  n += 1;
  const path = `\0pmux-s5c-pair-${process.pid}-${n}`;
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

describe.skipIf(process.platform !== 'linux')('one runner, takeover, and a lost runner', () => {
  it('with no runner every call rejects: the server never runs a command itself', async () => {
    const { server } = await serve();
    await expect(exec(server, { file: 'true', args: [] })).rejects.toMatchObject({ code: 'ERUNNERDOWN' });
    await expect(server.side.signal({ pid: 4242, signal: 'SIGTERM' })).rejects.toMatchObject({ code: 'ERUNNERDOWN' });
    const files = server.side.files;
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['read', () => files.read('/tmp/s5c2')],
      ['write', () => files.write('/tmp/s5c2', 'x')],
      ['stat', () => files.stat('/tmp/s5c2')],
      ['list', () => files.list('/tmp')],
      ['realpath', () => files.realpath('/tmp/s5c2')],
      ['readlink', () => files.readlink('/tmp/s5c2')],
      ['rm', () => files.rm('/tmp/s5c2')],
      ['mkdir', () => files.mkdir('/tmp/s5c2')],
      ['symlink', () => files.symlink('x', '/tmp/s5c2')],
      ['rename', () => files.rename('/tmp/s5c2', '/tmp/s5c2b')],
      ['chmod', () => files.chmod('/tmp/s5c2', 0o600)],
      ['createConfined', () => files.createConfined('/tmp/s5c2', 'x', { roots: ['/tmp'] })],
      // S5c-4: a tail goes over the wire as the other calls do (tests/unit/agent-side/runner-tail.test.ts).
      ['tail', () => files.tail('/tmp/s5c2', { offset: 0, maxBytes: 1, rule: { root: '/tmp' } })],
    ];
    expect(calls.map(([name]) => name).sort()).toEqual(Object.keys(files).sort());
    for (const [, call] of calls) await expect(call()).rejects.toMatchObject({ code: 'ERUNNERDOWN' });
    // later_runner_proc: process reads go to the runner as the other calls do; with none they reject, and none reads a
    // local /proc (tests/unit/agent-side/runner-proc.test.ts).
    await expect(server.side.proc({ pid: 4242, fields: ['state'] })).rejects.toMatchObject({ code: 'ERUNNERDOWN' });
    await expect(server.side.procFind({})).rejects.toMatchObject({ code: 'ERUNNERDOWN' });
    // A terminal and a process with no runner: tests/unit/agent-side/runner-streams.test.ts.
    // A watch with no runner waits for one (S5c-3): its ready stays pending, and no handler runs; a close settles it.
    const onChange = vi.fn();
    const watch = server.side.watch({ path: '/tmp', kind: 'dir' }, { onChange, onLost: onChange });
    const settled = vi.fn();
    void watch.ready.then(settled, settled);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).not.toHaveBeenCalled();
    watch.close();
    await watch.ready;
    expect(onChange).not.toHaveBeenCalled();
  });

  it('refuses a second connection while one runner lives, and logs it', async () => {
    const { path } = await ready();
    const second = net.createConnection(path).resume();
    await new Promise((resolve) => second.once('close', resolve));
    expect(logs.find(([e]) => e === 'runner-refused')?.[1]).toMatchObject({ reason: expect.stringMatching(/a runner is connected/) });
  });

  it('a runner that dies: open calls reject, and the next runner takes over with a runner-change line', async () => {
    const hang: IAgentSide = { ...LOCAL_AGENT_SIDE, exec: () => new Promise(() => {}) };
    const { server, path, handle } = await ready(hang);
    const open = exec(server, { file: 'x', args: [] });
    await waitFor(() => (server.side.live?.inFlight ?? 0) === 1);
    const firstPid = server.side.live!.pid;
    handle.stop();
    await expect(open).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    runner(path);
    await waitFor(() => logs.some(([e]) => e === 'runner-change'));
    expect(logs.find(([e]) => e === 'runner-change')?.[1]).toEqual({ oldPid: firstPid, newPid: firstPid + 1 });
    await waitFor(() => server.side.live !== null);
    expect((await exec(server, { file: 'printf', args: ['back'] })).stdout).toBe('back');
  });

  it('onAttach fires once per hello (a reconnect fires again); the unsubscribe stops it; a throwing listener blocks nothing (#152 r1)', async () => {
    const { server, path } = await serve();
    const heard: string[] = [];
    server.side.onAttach(() => { throw new Error('listener fault'); });
    const off = server.side.onAttach(() => heard.push('a'));
    server.side.onAttach(() => heard.push('b'));
    const first = runner(path);
    await waitFor(() => server.side.live !== null);
    expect(heard).toEqual(['a', 'b']);
    expect(logs).toContainEqual(['runner-attach-listener-failed', { message: 'listener fault' }]);
    expect((await exec(server, { file: 'printf', args: ['up'] })).stdout).toBe('up');
    first.stop();
    await waitFor(() => server.side.live === null);
    off();
    runner(path);
    await waitFor(() => server.side.live !== null);
    expect(heard).toEqual(['a', 'b', 'b']);
  });

  it('drops a runner that sends no hello, and one that goes silent', async () => {
    const { path } = await serve({ helloWithinMs: 50, heartbeatMs: 20, deadAfterMs: 80 });
    const mute = net.createConnection(path).resume();
    await new Promise((resolve) => mute.once('close', resolve));
    expect(logs.find(([e]) => e === 'runner-dropped')?.[1]).toMatchObject({ reason: 'no hello' });
    logs = [];
    const quiet = net.createConnection(path).resume();
    quiet.write(encodeFrame({ t: 'hello', v: PROTOCOL_VERSION }));
    await new Promise((resolve) => quiet.once('close', resolve));
    expect(logs.find(([e]) => e === 'runner-dropped')?.[1]).toMatchObject({ reason: 'silent' });
  });

  it('a silent runner is dropped within a second of its limit, not at the next heartbeat (review r1 F7)', async () => {
    const { path } = await serve({ heartbeatMs: 5_000, deadAfterMs: 100 });
    const quiet = net.createConnection(path).resume();
    quiet.write(encodeFrame({ t: 'hello', v: PROTOCOL_VERSION }));
    const started = Date.now();
    await new Promise((resolve) => quiet.once('close', resolve));
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(logs.find(([e]) => e === 'runner-dropped')?.[1]).toMatchObject({ reason: 'silent' });
  });

  it('a runner whose server goes silent ends the session', async () => {
    const pair = await socketPair();
    const { runRunnerSession } = await import('@/lib/agent-side/runner');
    await runRunnerSession(pair.runnerEnd, { log: runnerLog, heartbeatMs: 20, deadAfterMs: 80 });
    expect(runnerLogs.at(-1)).toEqual(['runner-protocol-error', { reason: 'the server is silent' }]);
  });
});
