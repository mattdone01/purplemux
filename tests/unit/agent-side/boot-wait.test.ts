import { EventEmitter } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import {
  awaitServiceUserAgentSide,
  EXIT_AGENT_SIDE_REFUSED,
  RUNNER_BOOT_WAIT_MS,
  startServiceUserAgentSide,
  stopServiceUserAgentSide,
} from '@/lib/agent-side/boot';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { encodeFrame, PROTOCOL_VERSION } from '@/lib/agent-side/protocol';
import { REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import type { TRunnerLog } from '@/lib/agent-side/runner-side';

// S5f: in service-user mode the boot goes on only once a runner sent its hello (the S5f consult ruling, option A). No
// usable gate refuses at once, a failed listen refuses with its code, and no hello within the wait refuses then; a
// refusal logs, closes the socket and exits 3 before any boot step reads the agent side. Single-user mode: nothing.

const SINGLE = {};
const SERVICE = { PMUX_AGENT_USER: 'pmux-agents' };
const UID = process.getuid?.() ?? 0;
const WAIT_MS = 300;

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's5f-boot-'));
// The socket's folder must be a 0755 folder of the server (S8a-4, runner-socket.ts): mkdtemp makes it 0700.
fs.chmodSync(scratch, 0o755);
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

type TLogLine = [string, Record<string, unknown>];
let logs: TLogLine[] = [];
const log: TRunnerLog = (event, fields) => logs.push([event, fields]);
const clients: net.Socket[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await stopServiceUserAgentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
  logs = [];
  vi.restoreAllMocks();
});

let n = 0;
const socketPath = (): string => {
  n += 1;
  return path.join(scratch, `boot-${n}.sock`);
};

/** A runner server whose gate takes this process's uid, through the real start in boot.ts. */
const startOn = (file: string): IRunnerServer | null =>
  startServiceUserAgentSide(log, SERVICE, (seen) =>
    startRunnerServer({ path: file, allowedUid: UID, peercred: () => ({ uid: UID, gid: 0, pid: process.pid }), log: seen }),
  );

/** A runner that connects, and sends its hello unless told not to. */
const runner = async (file: string, hello = true): Promise<net.Socket> => {
  const client = net.createConnection(file);
  clients.push(client);
  client.on('error', () => {});
  client.resume();
  await new Promise<void>((resolve) => client.once('connect', () => resolve()));
  if (hello) client.write(encodeFrame({ t: 'hello', v: PROTOCOL_VERSION }));
  return client;
};

const refusal = () => {
  const writes: string[] = [];
  const exits: number[] = [];
  let atExit: { side: unknown; socketGone?: boolean } | null = null;
  return {
    writes,
    exits,
    atExit: () => atExit,
    options: (file?: string) => ({
      env: SERVICE,
      waitMs: WAIT_MS,
      writeSync: (line: string) => writes.push(line),
      exit: (code: number) => {
        exits.push(code);
        atExit = { side: agentSide(), socketGone: file ? !fs.existsSync(file) : undefined };
      },
    }),
  };
};

const lineOf = (event: string): Record<string, unknown> | undefined => logs.find(([e]) => e === event)?.[1];

describe('awaitServiceUserAgentSide', () => {
  it('the wait is 30 s and the refusal exits 3', () => {
    expect(RUNNER_BOOT_WAIT_MS).toBe(30_000);
    expect(EXIT_AGENT_SIDE_REFUSED).toBe(3);
  });

  it('single-user mode: returns at once, with no timer, no log line and no exit', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const r = refusal();
    const signals = new EventEmitter();
    const on = vi.spyOn(signals, 'on');
    await awaitServiceUserAgentSide(log, { ...r.options(), env: SINGLE, signals });
    expect(timers).not.toHaveBeenCalled();
    expect(on).not.toHaveBeenCalled();
    expect(logs).toEqual([]);
    expect(r.exits).toEqual([]);
    expect(r.writes).toEqual([]);
    expect(agentSide()).toBe(LOCAL_AGENT_SIDE);
  });

  it("no usable gate: refused at once with the gate's reason, written to stderr, then exit 3", async () => {
    setAgentSide(null);
    startServiceUserAgentSide(log, SERVICE, (seen) => {
      seen('runner-gate-unavailable', { reason: 'PMUX_AGENT_UID is not a uid' });
      return null;
    });
    const r = refusal();
    const started = Date.now();
    await awaitServiceUserAgentSide(log, r.options());
    expect(Date.now() - started).toBeLessThan(WAIT_MS);
    expect(lineOf('agent-side-boot-refused')).toMatchObject({ reason: 'PMUX_AGENT_UID is not a uid' });
    expect(r.writes).toHaveLength(1);
    expect(JSON.parse(r.writes[0])).toMatchObject({ event: 'agent-side-boot-refused', reason: 'PMUX_AGENT_UID is not a uid' });
    expect(r.writes[0].endsWith('\n')).toBe(true);
    expect(r.exits).toEqual([3]);
    expect(r.atExit()?.side).toBe(REFUSING_AGENT_SIDE);
  });

  it('by default the refusal line goes to stderr, before the exit', async () => {
    setAgentSide(null);
    startServiceUserAgentSide(log, SERVICE, () => null);
    const order: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
      order.push(`stderr ${String(line)}`);
      return true;
    });
    await awaitServiceUserAgentSide(log, { env: SERVICE, waitMs: WAIT_MS, exit: (code) => order.push(`exit ${code}`) });
    expect(order).toHaveLength(2);
    expect(order[0]).toMatch(/^stderr \{"event":"agent-side-boot-refused","waitedMs":\d+,"reason":"no runner server is listening"\}\n$/);
    expect(order[1]).toBe('exit 3');
  });

  it('a listen that fails: refused at once with its code, then exit 3', async () => {
    const file = socketPath();
    fs.writeFileSync(file, 'not a socket');
    startOn(file);
    const r = refusal();
    const started = Date.now();
    await awaitServiceUserAgentSide(log, r.options());
    expect(Date.now() - started).toBeLessThan(WAIT_MS);
    // S8a-4: a file that is not a socket refuses before the listen (EEXIST), and it stays.
    expect(lineOf('agent-side-boot-refused')).toMatchObject({ reason: 'listen EEXIST' });
    expect(r.exits).toEqual([3]);
    expect(r.atExit()?.side).toBe(REFUSING_AGENT_SIDE);
  });

  it('a listen that fails after the place check passed: a socket path over the limit, listen EINVAL, refused at once (S8a-4 r2)', async () => {
    // The folder is a 0755 folder of the server and no file is at the path, so the place check passes; the socket path
    // limit (108 bytes) then fails the listen itself, which only the server's error listener reports.
    const file = path.join(scratch, `${'x'.repeat(120)}.sock`);
    startOn(file);
    const r = refusal();
    const started = Date.now();
    await awaitServiceUserAgentSide(log, r.options());
    expect(Date.now() - started).toBeLessThan(WAIT_MS);
    expect(logs.filter(([event]) => event === 'runner-socket-refused')).toEqual([]);
    expect(lineOf('agent-side-boot-refused')).toMatchObject({ reason: 'listen EINVAL' });
    expect(r.exits).toEqual([3]);
    expect(r.atExit()?.side).toBe(REFUSING_AGENT_SIDE);
  });

  it.each(['SIGTERM', 'SIGINT'])('a %s during the wait closes the socket, unlinks its file and exits 0 (r1 item 3a)', async (signal) => {
    const file = socketPath();
    const server = startOn(file)!;
    await server.listening;
    const signals = new EventEmitter();
    const r = refusal();
    const waiting = awaitServiceUserAgentSide(log, { ...r.options(file), signals });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(signals.listenerCount(signal)).toBe(1);
    const started = Date.now();
    signals.emit(signal, signal);
    await waiting;
    expect(Date.now() - started).toBeLessThan(WAIT_MS);
    expect(lineOf('agent-side-boot-stopped')).toMatchObject({ signal });
    expect(lineOf('agent-side-boot-refused')).toBeUndefined();
    expect(r.exits).toEqual([0]);
    expect(r.atExit()).toEqual({ side: REFUSING_AGENT_SIDE, socketGone: true });
    expect(signals.listenerCount('SIGTERM') + signals.listenerCount('SIGINT')).toBe(0);
  });

  it("by default the wait listens on the process's own SIGTERM and SIGINT, and takes the handlers off after", async () => {
    const file = socketPath();
    const server = startOn(file)!;
    await server.listening;
    const before = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') };
    const r = refusal();
    const waiting = awaitServiceUserAgentSide(log, r.options(file));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const added = process.listeners('SIGTERM').filter((listener) => !before.SIGTERM.includes(listener));
    expect(added).toHaveLength(1);
    expect(process.listeners('SIGINT').filter((listener) => !before.SIGINT.includes(listener))).toHaveLength(1);
    (added[0] as (signal: string) => void)('SIGTERM');
    await waiting;
    expect(r.exits).toEqual([0]);
    expect(r.atExit()).toEqual({ side: REFUSING_AGENT_SIDE, socketGone: true });
    expect(process.listeners('SIGTERM')).toEqual(before.SIGTERM);
    expect(process.listeners('SIGINT')).toEqual(before.SIGINT);
  });

  it('a runner that sends its hello before the wait ends: the boot goes on, with no exit and no signal handler left', async () => {
    const file = socketPath();
    const server = startOn(file)!;
    await server.listening;
    const r = refusal();
    const signals = new EventEmitter();
    const waiting = awaitServiceUserAgentSide(log, { ...r.options(file), signals });
    await runner(file);
    await waiting;
    expect(signals.listenerCount('SIGTERM') + signals.listenerCount('SIGINT')).toBe(0);
    expect(lineOf('agent-side-boot-ready')).toMatchObject({ pid: process.pid });
    expect(lineOf('agent-side-boot-ready')?.waitedMs).toEqual(expect.any(Number));
    expect(lineOf('agent-side-boot-refused')).toBeUndefined();
    expect(r.exits).toEqual([]);
    expect(agentSide().isLive()).toBe(true);
  });

  it('the first hello resolves the wait before any attach listener runs; a throwing listener does not hold the boot (#154 r1 note 2)', async () => {
    const file = socketPath();
    const server = startOn(file)!;
    await server.listening;
    const side = server.side as unknown as { resolveLive: () => void };
    const resolveLive = vi.spyOn(side, 'resolveLive');
    const seen: number[] = [];
    server.side.onAttach(() => {
      seen.push(resolveLive.mock.calls.length);
      throw new Error('listener fault');
    });
    server.side.onAttach(() => seen.push(resolveLive.mock.calls.length));
    const r = refusal();
    const waiting = awaitServiceUserAgentSide(log, r.options(file));
    await runner(file);
    await waiting;
    expect(seen).toEqual([1, 1]);
    expect(lineOf('agent-side-boot-ready')).toBeDefined();
    expect(lineOf('runner-attach-listener-failed')).toMatchObject({ message: 'listener fault' });
    expect(r.exits).toEqual([]);
  });

  it('a runner already live before the wait: ready at once', async () => {
    const file = socketPath();
    const server = startOn(file)!;
    await server.listening;
    await runner(file);
    await server.side.whenLive();
    const r = refusal();
    const started = Date.now();
    await awaitServiceUserAgentSide(log, r.options(file));
    expect(Date.now() - started).toBeLessThan(WAIT_MS);
    expect(r.exits).toEqual([]);
  });

  it('a runner that connects and sends no hello: refused when the wait ends; the socket is closed', async () => {
    const file = socketPath();
    const server = startOn(file)!;
    await server.listening;
    await runner(file, false);
    const r = refusal();
    const started = Date.now();
    await awaitServiceUserAgentSide(log, r.options(file));
    expect(Date.now() - started).toBeGreaterThanOrEqual(WAIT_MS - 5);
    expect(lineOf('agent-side-boot-refused')).toMatchObject({ reason: `no runner hello within ${WAIT_MS} ms` });
    expect(r.exits).toEqual([3]);
    expect(r.atExit()).toEqual({ side: REFUSING_AGENT_SIDE, socketGone: true });
  });

  it('nothing connects: refused when the wait ends, the stop comes before the exit, and the socket file is gone', async () => {
    const file = socketPath();
    const server = startOn(file)!;
    await server.listening;
    expect(fs.existsSync(file)).toBe(true);
    const r = refusal();
    await awaitServiceUserAgentSide(log, r.options(file));
    const refused = lineOf('agent-side-boot-refused');
    expect(refused).toMatchObject({ reason: `no runner hello within ${WAIT_MS} ms` });
    expect(refused?.waitedMs as number).toBeGreaterThanOrEqual(WAIT_MS - 5);
    expect(r.exits).toEqual([3]);
    expect(r.atExit()).toEqual({ side: REFUSING_AGENT_SIDE, socketGone: true });
  });
});

describe('the server boot order (S5f consult ruling, item 2)', () => {
  it('the wait comes right after the runner server starts, before every step that can read the agent side', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../server.ts'), 'utf-8');
    const body = source.slice(source.indexOf('export const start = async'));
    const at = (text: string): number => {
      const index = body.indexOf(text);
      expect(index, text).toBeGreaterThan(-1);
      return index;
    };
    const wait = at('await awaitServiceUserAgentSide(');
    expect(at('startServiceUserAgentSide(')).toBeLessThan(wait);
    for (const later of ['initConfigStore()', 'initShellPath()', 'initAuthCredentials()', 'scanSessions()', 'initWorkspaceStore()', 'initTabTokens()', 'autoResumeOnStartup()', 'startDev(', 'startProd(']) {
      expect(at(later), later).toBeGreaterThan(wait);
    }
    const between = body.slice(at('startServiceUserAgentSide('), wait);
    expect(between.match(/await /g) ?? []).toEqual([]);
  });
});
