import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RUNNER_POOL_ENV } from '@/lib/agent-side/thread-budgets';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import { RUNNER_TIMINGS } from '@/lib/agent-side/runner-side';

// A mount that hangs, on a real kernel (later_runner_hung_fs, lead ruling 6). The stand-in is sshfs in passive mode, fed
// by a local sftp-server over a pipe: no ssh daemon and nothing installed. SIGSTOP on the sftp-server makes every call
// under the mount wait in the kernel, as an sshfs mount does when its far end stops answering. The runner is runner.ts,
// started as the unit starts it, in its own process with the unit's pool; the server runs in this process.
//
// Every path is on scratch under the temp folder, HOME included; the socket is this test's own, never the live
// server's. Cleanup runs in afterAll, which runs after a failure too: SIGKILL of the runner's whole process group (tsx
// starts node as a child of its own), then of sshfs (its end aborts the FUSE connection, so every blocked call ends and
// that kill lands), then of sftp-server, then a lazy unmount, then the scratch folder.

const ROOT = path.resolve(__dirname, '../../..');
const SFTP_SERVER = '/usr/lib/openssh/sftp-server';
const UID = process.getuid?.() ?? -1;

const onPath = (name: string): boolean => spawnSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' }).status === 0;

/** Why this host cannot run the test, or null. */
const missing = ((): string | null => {
  if (process.platform !== 'linux') return 'not Linux';
  try {
    fs.accessSync('/dev/fuse', fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return '/dev/fuse is missing or not open to this user';
  }
  if (!onPath('fusermount3')) return 'fusermount3 is not installed';
  if (!onPath('sshfs')) return 'sshfs is not installed';
  if (!fs.existsSync(SFTP_SERVER)) return `${SFTP_SERVER} is not installed`;
  return null;
})();

/** The server's file deadline here: under the runner's stuck bound, so the server gives up first, as in the proof. */
const FILE_ANSWER_MS = 1_500;

const waitFor = async (check: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no ${what} in ${ms} ms`);
};

/** A call's outcome and its time: 'ok', its code, or 'no answer' past `ms`. */
const outcome = async (call: Promise<unknown>, ms = 4_000): Promise<{ result: string; ms: number }> => {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    call.then(() => 'ok', (error: { code?: unknown; message?: string }) => String(error?.code ?? error?.message)),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve('no answer'), ms);
    }),
  ]);
  clearTimeout(timer);
  return { result, ms: Date.now() - started };
};

describe.skipIf(missing !== null)(`a runner beside a mount that hangs (real kernel)${missing ? `: skipped, ${missing}` : ''}`, () => {
  // Made in beforeAll, never in the describe body: a host that skips this test makes no folder (#219 r1 (3)).
  let scratch = '';
  let src = '';
  let mnt = '';
  let home = '';
  let local = '';
  let socketPath = '';
  const children: ChildProcess[] = [];
  /** The runner's process group (detached: it leads its own). */
  let runnerGroup: number | undefined;
  let sftp: ChildProcess;
  let server: IRunnerServer;
  let runnerErr = '';

  const runnerLines = (event: string): Array<Record<string, unknown>> =>
    runnerErr.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === event);

  beforeAll(async () => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-hung-mount-')));
    [src, mnt, home] = ['src', 'mnt', 'home'].map((name) => path.join(scratch, name));
    local = path.join(scratch, 'local.txt');
    socketPath = path.join(scratch, 'runner.sock');
    // Scratch only: under the temp folder, apart from every real home.
    expect(scratch.startsWith(fs.realpathSync(os.tmpdir()) + path.sep)).toBe(true);
    fs.chmodSync(scratch, 0o755);
    for (const dir of [src, mnt, home]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(src, 'f.txt'), 'on the mount\n');
    fs.writeFileSync(local, 'local\n');

    sftp = spawn(SFTP_SERVER, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(sftp);
    const sshfs = spawn('sshfs', ['-f', '-o', 'passive', `:${src}`, mnt], { stdio: [sftp.stdout!, sftp.stdin!, 'ignore'] });
    children.push(sshfs);
    await waitFor(() => fs.readFileSync('/proc/self/mountinfo', 'utf-8').includes(` ${mnt} `), 5_000, 'mount');

    server = startRunnerServer({
      path: socketPath,
      allowedUid: UID,
      peercred: () => ({ pid: 1, uid: UID, gid: 0 }),
      log: () => {},
      timings: { ...RUNNER_TIMINGS, fileAnswerMs: FILE_ANSWER_MS },
    });
    await server.listening;
    // runner.ts as the unit starts it (tsx, the tsconfig named), with the unit's pool and a scratch HOME.
    const runner = spawn(
      process.execPath,
      [path.join(ROOT, 'node_modules/.bin/tsx'), '--tsconfig', path.join(ROOT, 'tsconfig.json'), path.join(ROOT, 'runner.ts')],
      { cwd: scratch, env: { NODE_ENV: 'test', PATH: '/usr/bin:/bin', HOME: home, PMUX_RUNNER_SOCKET: socketPath, ...RUNNER_POOL_ENV }, stdio: ['ignore', 'ignore', 'pipe'], detached: true },
    );
    runnerGroup = runner.pid;
    runner.stderr!.on('data', (chunk: Buffer) => {
      runnerErr += chunk.toString();
    });
    await waitFor(() => server.side.live !== null, 30_000, 'runner hello');
  }, 60_000);

  afterAll(async () => {
    // The runner's group first: the tsx wrapper and the node it starts (a kill of a call stuck on the mount stays pending);
    // then sshfs, whose end aborts the FUSE connection so that kill lands; then sftp-server.
    if (runnerGroup !== undefined) {
      try {
        process.kill(-runnerGroup, 'SIGKILL');
      } catch {
        // The group is gone.
      }
    }
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill('SIGKILL');
    }
    if (mnt !== '') spawnSync('fusermount3', ['-u', '-z', mnt], { stdio: 'ignore' });
    await server?.close();
    if (scratch !== '') fs.rmSync(scratch, { recursive: true, force: true });
    if (mnt !== '') expect(fs.readFileSync('/proc/self/mountinfo', 'utf-8').includes(` ${mnt} `)).toBe(false);
  }, 30_000);

  it('the hung mount holds only its lane: the rest of the runner answers, a watch there is refused, and the mount heals', async () => {
    const { files } = server.side;
    expect(await outcome(files.stat(path.join(mnt, 'f.txt')))).toMatchObject({ result: 'ok' });
    expect(runnerLines('runner-threadpool-small')).toEqual([]);

    // The far end stops. Four calls fill the mount's lane; the server gives up on each at its deadline.
    sftp.kill('SIGSTOP');
    const hung = await Promise.all([1, 2, 3, 4].map((n) => outcome(files.stat(path.join(mnt, `f${n}.txt`)))));
    expect(hung.map((call) => call.result)).toEqual(['ETIMEDOUT', 'ETIMEDOUT', 'ETIMEDOUT', 'ETIMEDOUT']);

    // Past the stuck bound the mount is marked; then a call there is refused at once, and never takes a thread.
    await waitFor(() => runnerLines('runner-mount-not-answering').length > 0, 10_000, 'mark');
    expect(runnerLines('runner-mount-not-answering')).toEqual([expect.objectContaining({ mount: mnt, stuckMs: 5_000 })]);
    const refused = await outcome(files.stat(path.join(mnt, 'f5.txt')));
    expect(refused.result).toBe('EFSHUNG');
    expect(refused.ms).toBeLessThan(FILE_ANSWER_MS);

    // Whoever asks next, on another mount, is served (before the lanes, each of these timed out).
    expect(await outcome(files.stat(local))).toMatchObject({ result: 'ok' });
    expect(await outcome(files.list(scratch))).toMatchObject({ result: 'ok' });

    // A watch under the mount is refused, never armed on the runner's main thread; exec still answers after it.
    const watch = server.side.watch({ path: path.join(mnt, 'sub'), kind: 'dir' }, { onChange: () => {} });
    expect((await outcome(watch.ready)).result).toBe('EFSHUNG');
    watch.close();
    expect(await outcome(server.side.exec({ file: '/bin/true', args: [], timeoutMs: 3_000, maxBuffer: 1024 }))).toMatchObject({ result: 'ok' });

    // A drop and a redial: the new connection meets the same lanes, so the local file still answers.
    server.side.live?.close('test: drop');
    await waitFor(() => server.side.live === null, 5_000, 'drop');
    await waitFor(() => server.side.live !== null, 10_000, 'redial');
    expect(await outcome(files.stat(local))).toMatchObject({ result: 'ok' });
    expect((await outcome(files.stat(path.join(mnt, 'f6.txt')))).result).toBe('EFSHUNG');

    // The far end answers again: the stuck calls end, and the mount is served.
    sftp.kill('SIGCONT');
    await waitFor(() => runnerLines('runner-mount-answering').length > 0, 10_000, 'heal');
    expect(runnerLines('runner-mount-answering')).toEqual([expect.objectContaining({ mount: mnt })]);
    expect(await outcome(files.stat(path.join(mnt, 'f.txt')))).toMatchObject({ result: 'ok' });
  }, 90_000);
});
