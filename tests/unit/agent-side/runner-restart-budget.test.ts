import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { RUNNER_REDIAL_MS } from '@/lib/agent-side/runner';

// The runner's part of a restart (S8 GATES, "runner restart under 31 s"). A runner restart is the unit's RestartSec,
// then the start of runner.ts, then its dial and hello. These tests start runner.ts the way the unit's ExecStart does
// (the server's node, the release's tsx with --tsconfig, from a folder with no tsconfig, as a user unit in the home)
// and time it against a plain socket: the hello is the runner's first frame. Measured on mdserver1, 4 Dec: 190 ms
// median warm, 290 ms with a cold tsx cache, 318 ms the most of 16 starts. The bound leaves room for a slow CI host.

/** The longest the start to hello may take here. */
const RUNNER_START_BOUND_MS = 5_000;

const ROOT = path.resolve(__dirname, '../../..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-budget-'));
const children: ChildProcess[] = [];
const servers: net.Server[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGTERM');
  for (const server of servers.splice(0)) server.close();
});
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

let n = 0;
const socketFile = (): string => {
  n += 1;
  return path.join(scratch, `r${n}.sock`);
};

/** runner.ts as the unit starts it, dialing [file]; its log lines on stderr are kept. */
const startRunner = (file: string): { child: ChildProcess; stderr: () => string } => {
  let err = '';
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules/.bin/tsx'), '--tsconfig', path.join(ROOT, 'tsconfig.json'), path.join(ROOT, 'runner.ts')],
    { cwd: scratch, env: { NODE_ENV: 'test', PATH: '/usr/bin:/bin', HOME: scratch, PMUX_RUNNER_SOCKET: file }, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  child.stderr!.on('data', (chunk: Buffer) => {
    err += chunk.toString();
  });
  children.push(child);
  return { child, stderr: () => err };
};

/** A plain socket at [file]; resolves the time of the first byte a client sends (the runner's hello). */
const listenForHello = (file: string): Promise<{ listening: bigint; hello: Promise<bigint> }> =>
  new Promise((resolve) => {
    let heard: (at: bigint) => void = () => {};
    const hello = new Promise<bigint>((done) => {
      heard = done;
    });
    const server = net.createServer((socket) => {
      socket.once('data', () => heard(process.hrtime.bigint()));
    });
    servers.push(server);
    server.listen(file, () => resolve({ listening: process.hrtime.bigint(), hello }));
  });

const ms = (from: bigint, to: bigint): number => Number(to - from) / 1e6;

const within = <T>(promise: Promise<T>, limit: number, what: () => string): Promise<T> =>
  Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(what())), limit))]);

describe('the runner\'s part of a restart (S8 GATES)', () => {
  it('runner.ts, started the unit\'s way, sends its hello within the start bound', async () => {
    const times: number[] = [];
    for (let k = 0; k < 3; k += 1) {
      const file = socketFile();
      const { hello } = await listenForHello(file);
      const started = process.hrtime.bigint();
      const runner = startRunner(file);
      times.push(ms(started, await within(hello, RUNNER_START_BOUND_MS, () => `no hello within ${RUNNER_START_BOUND_MS} ms: ${runner.stderr()}`)));
      runner.child.kill('SIGTERM');
    }
    expect(Math.max(...times)).toBeLessThan(RUNNER_START_BOUND_MS);
  }, 30_000);

  it('a runner that found no server says hello within one redial of the server listening again', async () => {
    const file = socketFile();
    const runner = startRunner(file);
    await within(
      new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (runner.stderr().includes('runner-dial-failed')) {
            clearInterval(timer);
            resolve();
          }
        }, 20);
      }),
      RUNNER_START_BOUND_MS,
      () => `no dial within ${RUNNER_START_BOUND_MS} ms: ${runner.stderr()}`,
    );
    const { listening, hello } = await listenForHello(file);
    const waited = ms(listening, await within(hello, RUNNER_REDIAL_MS + 2_000, () => `no hello: ${runner.stderr()}`));
    expect(RUNNER_REDIAL_MS).toBe(1_000);
    // One redial wait at most, plus the dial and the frame: the event loop of a loaded host gets 1 s more.
    expect(waited).toBeLessThan(RUNNER_REDIAL_MS + 1_000);
  }, 30_000);
});
