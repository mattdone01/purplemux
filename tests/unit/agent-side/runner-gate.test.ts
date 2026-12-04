import { execFileSync, spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadPeercred, type TPeerCredFn } from '@/lib/agent-side/peercred';
import { PROTOCOL_VERSION } from '@/lib/agent-side/protocol';
import { runnerGateUid, socketFd, startRunnerServer, startServiceUserRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';

// The runner socket gate on kernel peer credentials (S5c; the S5 Q1 ruling, design §R3c-3). The addon is built from
// native/peercred for this test. A child node process connects, so the kernel's pid differs from this process's, and
// the child's hello may claim any identity: only the kernel's counts. A peer of another uid needs a second user; the
// S9 host probe does that (nobody and purplemux refused, the agents' user accepted). Here the allowed uid moves.

const ROOT = path.resolve(__dirname, '../../..');
const UID = process.getuid?.() ?? 0;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's5c-gate-'));
// The socket's folder must be a 0755 folder of the server (S8a-4, runner-socket.ts): mkdtemp makes it 0700.
fs.chmodSync(scratch, 0o755);
let peercred: TPeerCredFn | null = null;
let addonFile = '';

beforeAll(() => {
  if (process.platform !== 'linux') return;
  const out = path.join(scratch, 'addon');
  addonFile = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-peercred.cjs'), `--out=${out}`], { encoding: 'utf-8' }).trim().split('\n').at(-1)!;
  peercred = loadPeercred(addonFile);
}, 120_000);
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

type TLogLine = [string, Record<string, unknown>];
let logs: TLogLine[] = [];
const log = (event: string, fields: Record<string, unknown>) => logs.push([event, fields]);
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  logs = [];
});

let n = 0;
const socketPath = (): string => {
  n += 1;
  return path.join(scratch, `gate-${n}.sock`);
};

const serve = async (allowedUid: number, cred: TPeerCredFn = peercred!): Promise<{ server: IRunnerServer; file: string }> => {
  const file = socketPath();
  const server = startRunnerServer({ path: file, allowedUid, peercred: cred, log });
  await server.listening;
  cleanups.push(() => server.close());
  return { server, file };
};

/** A child node process that connects, sends one frame (and optional junk after it), and reads until the close. */
const CHILD = `
const net = require('net');
const frame = (text) => { const b = Buffer.from(text); const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
const s = net.createConnection(process.argv[1]);
s.on('connect', () => { s.write(frame(process.argv[2])); if (process.argv[3]) s.write(Buffer.from(process.argv[3])); });
s.on('error', () => process.exit(0));
s.on('close', () => process.exit(0));
s.resume();
setTimeout(() => process.exit(0), 10000);
`;

const child = (file: string, hello: object, junk = ''): ChildProcess => {
  const proc = spawn(process.execPath, ['-e', CHILD, file, JSON.stringify(hello), ...(junk ? [junk] : [])], { stdio: 'ignore' });
  cleanups.push(() => proc.kill('SIGKILL'));
  return proc;
};

const waitFor = async (check: () => boolean, ms = 5_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out; logs: ${JSON.stringify(logs)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const events = (): string[] => logs.map(([e]) => e);

describe.skipIf(process.platform !== 'linux')('the peer-credential addon', () => {
  it('loads, gives the kernel\'s uid and the peer\'s pid, and throws on what is not a connected socket', async () => {
    expect(peercred).toBeTypeOf('function');
    const file = socketPath();
    const listener = net.createServer();
    cleanups.push(() => listener.close());
    const accepted = new Promise<net.Socket>((resolve) => listener.once('connection', resolve));
    await new Promise<void>((resolve) => listener.listen(file, resolve));
    const client = net.createConnection(file);
    cleanups.push(() => client.destroy());
    const sock = await accepted;
    cleanups.push(() => sock.destroy());
    // Node's internal handle: a rename fails closed (no descriptor), and this pin says so first.
    expect(typeof socketFd(sock)).toBe('number');
    expect(peercred!(socketFd(sock) as number)).toEqual({ pid: process.pid, uid: UID, gid: process.getgid?.() });
    const fd = fs.openSync(addonFile, 'r');
    cleanups.push(() => fs.closeSync(fd));
    expect(() => peercred!(fd)).toThrow();
    expect(() => (peercred as unknown as (v: unknown) => unknown)('3')).toThrow(/not a number/);
    expect(() => peercred!(-1)).toThrow(/not a descriptor/);
  });

  it('a file that is not the addon does not load', () => {
    expect(loadPeercred(path.join(scratch, 'missing.node'))).toBeNull();
    expect(loadPeercred(path.join(ROOT, 'package.json'))).toBeNull();
  });
});

describe.skipIf(process.platform !== 'linux')('the gate', () => {
  it('listens with pauseOnConnect, on a socket of mode 0666: the uid gate is the only gate (review r1 F3)', async () => {
    const { server, file } = await serve(UID);
    expect((server.server as unknown as { pauseOnConnect?: boolean }).pauseOnConnect).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o666);
  });

  it('an error after the listen is logged, and the server keeps listening (review r1 F6)', async () => {
    const { server, file } = await serve(UID);
    server.server.emit('error', Object.assign(new Error('accept failed'), { code: 'EMFILE' }));
    expect(logs).toEqual([['runner-server-error', { code: 'EMFILE', message: 'accept failed' }]]);
    const proc = child(file, { t: 'hello', v: PROTOCOL_VERSION });
    await waitFor(() => server.side.live !== null);
    expect(logs[1]).toEqual(['runner-accepted', { pid: proc.pid, uid: UID }]);
  });

  it('accepts the allowed uid, and logs the kernel\'s pid, not the one the hello claims', async () => {
    const { server, file } = await serve(UID);
    const proc = child(file, { t: 'hello', v: PROTOCOL_VERSION });
    await waitFor(() => server.side.live !== null);
    expect(logs[0]).toEqual(['runner-accepted', { pid: proc.pid, uid: UID }]);
  });

  it('a hello that claims an identity is a protocol error, after the kernel check gave the real one', async () => {
    const { file } = await serve(UID);
    const proc = child(file, { t: 'hello', v: PROTOCOL_VERSION, uid: 0, pid: 1 });
    await waitFor(() => events().includes('runner-dropped'));
    expect(logs).toEqual([
      ['runner-accepted', { pid: proc.pid, uid: UID }],
      ['runner-dropped', { pid: proc.pid, reason: 'unknown key uid' }],
    ]);
  });

  it('refuses another uid before any frame is read: no accept, no protocol line', async () => {
    const { server, file } = await serve(UID + 1);
    const proc = child(file, { t: 'hello', v: PROTOCOL_VERSION }, 'junk that a read would drop as a bad frame');
    await new Promise((resolve) => proc.once('exit', resolve));
    expect(logs).toEqual([['runner-refused', { uid: UID, gid: process.getgid?.(), pid: proc.pid, reason: 'uid' }]]);
    expect(server.side.live).toBeNull();
  });

  it('an addon error refuses the peer; it never accepts one', async () => {
    const throwing: TPeerCredFn = () => {
      throw new Error('EBADF');
    };
    const { server, file } = await serve(UID, throwing);
    const proc = child(file, { t: 'hello', v: PROTOCOL_VERSION });
    await new Promise((resolve) => proc.once('exit', resolve));
    expect(logs).toEqual([['runner-refused', { uid: null, gid: null, pid: null, reason: 'peer credentials: EBADF' }]]);
    expect(server.side.live).toBeNull();
  });
});

describe('the gate\'s preconditions: no listener without a usable uid and the addon', () => {
  it('runnerGateUid takes a uid that is not the server\'s own', () => {
    expect(runnerGateUid('1000', 998)).toEqual({ uid: 1000 });
    expect(runnerGateUid(' 1000 ', 998)).toEqual({ uid: 1000 });
    for (const bad of [undefined, '', 'mdone', '-1', '1.5', '1e3', '99999999999999999999']) {
      expect(runnerGateUid(bad, 998)).toEqual({ refused: 'PMUX_AGENT_UID is not a uid' });
    }
    expect(runnerGateUid('998', 998)).toEqual({ refused: 'PMUX_AGENT_UID is the server\'s own uid' });
  });

  it.skipIf(process.platform !== 'linux')('does not listen: a bad uid, the server\'s own uid, an addon that does not load', async () => {
    const cases: Array<[Record<string, string>, () => TPeerCredFn | null, string]> = [
      [{ PMUX_AGENT_UID: 'mdone' }, () => peercred, 'PMUX_AGENT_UID is not a uid'],
      [{ PMUX_AGENT_UID: String(UID) }, () => peercred, 'PMUX_AGENT_UID is the server\'s own uid'],
      [{ PMUX_AGENT_UID: String(UID + 1) }, () => null, 'the peer-credential addon does not load'],
    ];
    for (const [env, load, reason] of cases) {
      logs = [];
      const file = socketPath();
      expect(startServiceUserRunnerServer(log, env, load, file)).toBeNull();
      expect(logs).toEqual([['runner-gate-unavailable', { reason }]]);
      const refused = await new Promise<string>((resolve) => {
        const probe = net.createConnection(file);
        probe.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
        probe.once('connect', () => { probe.destroy(); resolve('connected'); });
      });
      expect(refused).toBe('ENOENT');
    }
  });

  it.skipIf(process.platform !== 'linux')('listens with a uid of another user and the addon', async () => {
    const file = socketPath();
    const server = startServiceUserRunnerServer(log, { PMUX_AGENT_UID: String(UID + 1) }, () => peercred, file);
    expect(server).not.toBeNull();
    cleanups.push(() => server!.close());
    await server!.listening;
    expect(fs.statSync(file).isSocket()).toBe(true);
  });
});
