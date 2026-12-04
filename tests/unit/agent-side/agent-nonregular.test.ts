import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import fsp from 'fs/promises';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { startRunner } from '@/lib/agent-side/runner';
import { startRunnerServer } from '@/lib/agent-side/runner-server';
import { RUNNER_TIMINGS } from '@/lib/agent-side/runner-side';
import { AGENT_NOT_REGULAR, type IAgentFiles } from '@/lib/agent-side/types';
import { PATH_CONFINEMENT_CODE } from '@/lib/confine';

// #146 r1 gate: an agent read or write of a FIFO (or a socket, or a device) must never hold a threadpool thread. A
// blocking open of a FIFO with no writer waits for ever; libuv has four threads, so four such reads stop every file
// call of the server. The open is O_NONBLOCK, and the descriptor must be a regular file before a byte moves. Both modes
// use the local side's files (the runner calls them), so each case runs locally and through a real runner.

const UID = process.getuid?.() ?? 0;
const noLog = () => {};
let pidSeq = 80_000;
const stubCred = () => ({ pid: (pidSeq += 1), uid: UID, gid: 0 });
let n = 0;
const cleanups: Array<() => unknown> = [];
let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-fifo-')));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const runnerFiles = async (): Promise<IAgentFiles> => {
  n += 1;
  const socketPath = `\0pmux-fifo-test-${process.pid}-${n}`;
  const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: stubCred, log: noLog, timings: RUNNER_TIMINGS });
  await server.listening;
  cleanups.push(() => server.close());
  const handle = startRunner({ socketPath, log: noLog, side: LOCAL_AGENT_SIDE, retryMs: 20 });
  cleanups.push(() => handle.stop());
  const until = Date.now() + 5_000;
  while (server.side.live === null) {
    if (Date.now() > until) throw new Error('no runner');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return server.side.files;
};

const mkfifo = (file: string): void => {
  const made = spawnSync('mkfifo', ['-m', '0600', file]);
  if (made.status !== 0) throw new Error(`mkfifo failed: ${String(made.stderr)}`);
};

/** The call's error code, or 'ok'; a call that has not settled in `ms` gives 'hung' (the bug this gate stops). */
const settle = (call: Promise<unknown>, ms = 2_000): Promise<unknown> => {
  let timer: NodeJS.Timeout | undefined;
  const hung = new Promise((resolve) => {
    timer = setTimeout(() => resolve('hung'), ms);
  });
  const outcome = call.then(() => 'ok', (error: NodeJS.ErrnoException) => error.code);
  return Promise.race([outcome, hung]).finally(() => clearTimeout(timer));
};

/** Opens the read end of a FIFO without waiting, so a later write open finds a reader; closed after the test. */
const holdReader = (file: string): void => {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  cleanups.push(() => fs.closeSync(fd));
};

describe.skipIf(process.platform !== 'linux').each([
  ['single-user mode (the local side)', async () => LOCAL_AGENT_SIDE.files],
  ['service-user mode (through the runner)', runnerFiles],
] as const)('%s', (_mode, filesOf) => {
  it('a read of a FIFO with no writer refuses at once, with the not-regular code', async () => {
    const files = await filesOf();
    const fifo = path.join(dir, 'pipe');
    mkfifo(fifo);
    const started = Date.now();
    expect(await settle(files.read(fifo))).toBe(AGENT_NOT_REGULAR);
    expect(Date.now() - started).toBeLessThan(1_000);
    // Four refusals in parallel (the size of the threadpool) leave the next regular read free.
    expect(await Promise.all([1, 2, 3, 4].map(() => settle(files.read(fifo))))).toEqual(Array(4).fill(AGENT_NOT_REGULAR));
    fs.writeFileSync(path.join(dir, 'after'), 'still served');
    expect(await settle(files.read(path.join(dir, 'after')))).toBe('ok');
  });

  it('a read of a FIFO through a link, and of a FIFO with a writer, also refuses before a byte moves', async () => {
    const files = await filesOf();
    const fifo = path.join(dir, 'pipe');
    mkfifo(fifo);
    fs.symlinkSync(fifo, path.join(dir, 'link'));
    expect(await settle(files.read(path.join(dir, 'link')))).toBe(AGENT_NOT_REGULAR);
    holdReader(fifo);
    const writer = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    cleanups.push(() => fs.closeSync(writer));
    fs.writeSync(writer, 'bytes in the pipe');
    expect(await settle(files.read(fifo))).toBe(AGENT_NOT_REGULAR);
  });

  it('the check reads the opened descriptor, not the path: a regular file renamed over the FIFO after the open', async () => {
    const files = await filesOf();
    const fifo = path.join(dir, 'pipe');
    mkfifo(fifo);
    holdReader(fifo);
    const realOpen = fsp.open.bind(fsp);
    const swapAfterOpen = vi.spyOn(fsp, 'open').mockImplementation((async (file: fs.PathLike, flags?: number, mode?: number) => {
      const handle = await realOpen(file, flags, mode);
      if (String(file) === fifo) {
        fs.writeFileSync(path.join(dir, 'plain'), 'a regular file');
        fs.renameSync(path.join(dir, 'plain'), fifo);
      }
      return handle;
    }) as never);
    try {
      expect(await settle(files.read(fifo))).toBe(AGENT_NOT_REGULAR);
      expect(fs.lstatSync(fifo).isFile()).toBe(true);
      // The write: the FIFO is made again, opened (a reader holds it), then a regular file goes over the path.
      fs.rmSync(fifo);
      mkfifo(fifo);
      holdReader(fifo);
      expect(await settle(files.write(fifo, 'never written'))).toBe(AGENT_NOT_REGULAR);
      expect(fs.readFileSync(fifo, 'utf-8')).toBe('a regular file');
    } finally {
      swapAfterOpen.mockRestore();
    }
  });

  it('a read of a unix socket file refuses with the not-regular code', async () => {
    const files = await filesOf();
    const sock = path.join(dir, 'sock');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    expect(await settle(files.read(sock))).toBe(AGENT_NOT_REGULAR);
  });

  it('a read of a character device refuses with the not-regular code', async () => {
    const files = await filesOf();
    expect(await settle(files.read('/dev/null'))).toBe(AGENT_NOT_REGULAR);
  });

  it('a read of a folder keeps EISDIR', async () => {
    const files = await filesOf();
    expect(await settle(files.read(dir))).toBe('EISDIR');
    expect(await settle(files.read(dir))).toBe(await settle(LOCAL_AGENT_SIDE.files.read(dir)));
  });

  it('a read of a regular file is unchanged: content, the size bound, a missing file', async () => {
    const files = await filesOf();
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'héllo');
    expect(await files.read(file)).toBe('héllo');
    expect(await files.read(file, { maxBytes: 6 })).toBe('héllo');
    expect(await settle(files.read(file, { maxBytes: 5 }))).toBe(await settle(LOCAL_AGENT_SIDE.files.read(file, { maxBytes: 5 })));
    fs.writeFileSync(path.join(dir, 'empty'), '');
    expect(await files.read(path.join(dir, 'empty'))).toBe('');
    expect(await settle(files.read(path.join(dir, 'missing')))).toBe('ENOENT');
  });

  it('a write to a FIFO with no reader refuses at once; nothing is made or changed', async () => {
    const files = await filesOf();
    const fifo = path.join(dir, 'pipe');
    mkfifo(fifo);
    const started = Date.now();
    expect(await settle(files.write(fifo, 'x'))).toBe(AGENT_NOT_REGULAR);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fs.lstatSync(fifo).isFIFO()).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(['pipe']);
  });

  it('a write to a FIFO with a reader refuses too: no byte reaches the pipe', async () => {
    const files = await filesOf();
    const fifo = path.join(dir, 'pipe');
    mkfifo(fifo);
    const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    cleanups.push(() => fs.closeSync(reader));
    expect(await settle(files.write(fifo, 'never sent'))).toBe(AGENT_NOT_REGULAR);
    // The refused open closed its write end: the pipe holds no byte, so the read is at its end (0), not data.
    expect(fs.readSync(reader, Buffer.alloc(64))).toBe(0);
  });

  it('an exclusive write to a FIFO keeps EEXIST; a write to a device or a folder refuses', async () => {
    const files = await filesOf();
    const fifo = path.join(dir, 'pipe');
    mkfifo(fifo);
    expect(await settle(files.write(fifo, 'x', { exclusive: true }))).toBe('EEXIST');
    expect(await settle(files.write('/dev/null', 'x'))).toBe(AGENT_NOT_REGULAR);
    expect(await settle(files.write(dir, 'x'))).toBe('EISDIR');
  });

  it('a write to a regular file is unchanged: truncate, the mode on create, exclusive', async () => {
    const files = await filesOf();
    const file = path.join(dir, 'f');
    await files.write(file, 'a longer first text', { mode: 0o640 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    await files.write(file, 'short', { mode: 0o600 });
    expect(fs.readFileSync(file, 'utf-8')).toBe('short');
    // As fs.writeFile: the mode applies only when the write makes the file.
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    await files.write(path.join(dir, 'g'), Buffer.from([0, 1, 2, 255]), { exclusive: true, mode: 0o600 });
    expect([...fs.readFileSync(path.join(dir, 'g'))]).toEqual([0, 1, 2, 255]);
    expect(fs.statSync(path.join(dir, 'g')).mode & 0o777).toBe(0o600);
    expect(await settle(files.write(path.join(dir, 'g'), 'y', { exclusive: true }))).toBe('EEXIST');
    await files.write(path.join(dir, 'g'), '');
    expect(fs.readFileSync(path.join(dir, 'g'), 'utf-8')).toBe('');
    // The default mode is fs.writeFile's (0666 less the umask).
    await files.write(path.join(dir, 'h'), 'x');
    const umask = process.umask();
    expect(fs.statSync(path.join(dir, 'h')).mode & 0o777).toBe(0o666 & ~umask);
    // A link to a regular file is still followed, as before.
    fs.symlinkSync(file, path.join(dir, 'link'));
    await files.write(path.join(dir, 'link'), 'through the link');
    expect(fs.readFileSync(file, 'utf-8')).toBe('through the link');
  });
});

// #160 r1 (2): a service is a session leader with no controlling terminal (setsid). An open of a tty without O_NOCTTY
// makes it the session's controlling terminal, and a later hangup of that tty ends the service with SIGHUP. A setsid
// child calls each open on a fresh pty slave and reads its own tty_nr (/proc/self/stat field 7) after each.
const ttyNrScript = `(async () => {
  const fs = require('fs');
  const pick = (m) => (m.default ?? m);
  const { LOCAL_AGENT_SIDE } = pick(await import('@/lib/agent-side/local'));
  const { openChecked } = pick(await import('@/lib/confine'));
  const slave = process.argv[process.argv.length - 1];
  const ttyNr = () => Number(fs.readFileSync('/proc/self/stat', 'utf-8').split(') ')[1].split(' ')[4]);
  const codeOf = (call) => call.then(() => 'ok', (error) => error.code);
  const out = { start: ttyNr() };
  out.read = [await codeOf(LOCAL_AGENT_SIDE.files.read(slave)), ttyNr()];
  out.write = [await codeOf(LOCAL_AGENT_SIDE.files.write(slave, 'x')), ttyNr()];
  out.openChecked = [await codeOf(openChecked(slave, () => true, '/dev')), ttyNr()];
  // The control: an open with no O_NOCTTY does take the tty, so the three checks above can fail.
  fs.closeSync(fs.openSync(slave, fs.constants.O_RDWR));
  out.control = ttyNr();
  console.log(JSON.stringify(out));
})()`;

// A host with no setsid, no python3 or no usable /dev/ptmx (os.openpty raises) skips the test; it never waits it out.
const hasSetsid = process.platform === 'linux'
  && spawnSync('sh', ['-c', 'command -v setsid && command -v python3']).status === 0
  && spawnSync('python3', ['-I', '-c', 'import os; os.openpty()']).status === 0;

describe.skipIf(!hasSetsid)('a tty under the agent paths never becomes the controlling terminal (O_NOCTTY)', () => {
  it('a setsid process reads, writes and opens a fresh pty slave, and keeps tty_nr 0', async () => {
    // A fresh pty: the master stays open in a helper; the slave is closed there, so no session holds it.
    const helper = spawn('python3', ['-I', '-c', 'import os,sys\nm,s=os.openpty()\nprint(os.ttyname(s), flush=True)\nos.close(s)\nsys.stdin.read()'], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    cleanups.push(() => helper.kill());
    const slave = await new Promise<string>((resolve, reject) => {
      helper.stdout.once('data', (chunk: Buffer) => resolve(chunk.toString().trim()));
      helper.once('error', reject);
    });
    expect(slave).toMatch(/^\/dev\/pts\/\d+$/);
    // node itself is the session leader (the tsx CLI would run the script in a child): node --import tsx.
    const child = spawnSync('setsid', ['-w', process.execPath, '--import', 'tsx', '-e', ttyNrScript, slave], {
      cwd: process.cwd(), encoding: 'utf-8', timeout: 60_000,
    });
    expect(child.status, child.stderr).toBe(0);
    const out = JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '{}');
    expect(out.start).toBe(0);
    expect(out.read).toEqual([AGENT_NOT_REGULAR, 0]);
    expect(out.write).toEqual([AGENT_NOT_REGULAR, 0]);
    expect(out.openChecked).toEqual([PATH_CONFINEMENT_CODE, 0]);
    expect(out.control).not.toBe(0);
  }, 90_000);
});
