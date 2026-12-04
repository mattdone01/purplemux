import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execBounded, LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';

// A working folder on a mount that hangs, on a real kernel (later_spawn_cwd_hung). A direct spawn waits for the child's
// exec, and the child waits in chdir, so the server's thread stops. The stand-in is #219's: sshfs in passive mode over a
// local sftp-server on a pipe, then SIGSTOP on the sftp-server. Each case starts a watchdog that resumes the
// sftp-server after RESUME_S, so a thread that stops comes back and the test fails on the gap it measures, never hangs.
// Every path is on scratch under the temp folder. afterAll resumes and kills the sftp-server and sshfs, then unmounts.

const SFTP_SERVER = '/usr/lib/openssh/sftp-server';
const RESUME_S = 5;
/** The longest pause of a 10 ms interval that still counts as a thread that kept its pace. */
const MAX_GAP_MS = 500;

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

describe.skipIf(missing !== null)(`a working folder on a mount that hangs (real kernel)${missing ? `: skipped, ${missing}` : ''}`, () => {
  let scratch = '';
  let mnt = '';
  let sftp: ChildProcess | null = null;
  let sshfs: ChildProcess | null = null;
  let names = 0;

  /** A folder name the kernel has not looked up yet: its lookup goes to the stopped sftp-server. */
  const hungFolder = (): string => path.join(mnt, `never-${(names += 1)}`);

  beforeAll(async () => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-spawn-hung-')));
    const src = path.join(scratch, 'src');
    mnt = path.join(scratch, 'mnt');
    fs.mkdirSync(src);
    fs.mkdirSync(mnt);
    sftp = spawn(SFTP_SERVER, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    sshfs = spawn('sshfs', ['-f', '-o', 'passive', `:${src}`, mnt], { stdio: [sftp.stdout!, sftp.stdin!, 'ignore'] });
    for (let i = 0; i < 100 && spawnSync('mountpoint', ['-q', mnt]).status !== 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(spawnSync('mountpoint', ['-q', mnt]).status).toBe(0);
  });

  afterAll(() => {
    try { sftp?.kill('SIGCONT'); } catch { /* gone */ }
    try { sshfs?.kill('SIGKILL'); } catch { /* gone */ }
    try { sftp?.kill('SIGKILL'); } catch { /* gone */ }
    if (mnt) spawnSync('fusermount3', ['-uz', mnt]);
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  });

  /**
   * Stops the mount, runs `call`, and gives the longest pause of a 10 ms interval from the call's start to its end and
   * `settleMs` after. The watchdog resumes the mount RESUME_S later; the case waits for it before it returns.
   */
  const gapWhileHung = async (call: () => Promise<unknown>, settleMs = 300): Promise<number> => {
    sftp!.kill('SIGSTOP');
    const watchdog = spawn('/bin/sh', ['-c', `sleep ${RESUME_S}; kill -CONT ${sftp!.pid}`], { stdio: 'ignore' });
    const resumed = new Promise((resolve) => watchdog.on('close', resolve));
    let last = Date.now();
    let worst = 0;
    const tick = setInterval(() => {
      const now = Date.now();
      worst = Math.max(worst, now - last);
      last = now;
    }, 10);
    try {
      await call();
      await new Promise((resolve) => setTimeout(resolve, settleMs));
    } finally {
      clearInterval(tick);
      worst = Math.max(worst, Date.now() - last);
      await resumed;
    }
    return worst;
  };

  it('the server exec keeps the thread, and ends at its timeout', async () => {
    let outcome: unknown = null;
    let endedMs = 0;
    const started = Date.now();
    const gap = await gapWhileHung(() => LOCAL_AGENT_SIDE.exec({ file: '/bin/true', args: [], cwd: hungFolder(), timeoutMs: 500, maxBuffer: 1024 })
      .then(() => 'ok', (err: { code?: unknown; killed?: unknown }) => { outcome = err; endedMs = Date.now() - started; }));
    expect(gap).toBeLessThan(MAX_GAP_MS);
    // The bound ended the sh that waits in cd, long before the mount answered again.
    expect(outcome).toMatchObject({ killed: true });
    expect(endedMs).toBeLessThan(RESUME_S * 1000 - 1000);
  }, 20_000);

  it('the runner exec keeps the thread, and ends at its timeout', async () => {
    let outcome: unknown = null;
    let endedMs = 0;
    const started = Date.now();
    const gap = await gapWhileHung(() => execBounded({ file: '/bin/true', args: [], cwd: hungFolder(), timeoutMs: 500, maxBuffer: 1024 }, 200)
      .then(() => 'ok', (err: unknown) => { outcome = err; endedMs = Date.now() - started; }));
    expect(gap).toBeLessThan(MAX_GAP_MS);
    expect(outcome).toMatchObject({ code: 'ETIMEDOUT' });
    expect(endedMs).toBeLessThan(RESUME_S * 1000 - 1000);
  }, 20_000);

  it('a process keeps the thread', async () => {
    let closed: Promise<unknown> = Promise.resolve();
    const gap = await gapWhileHung(async () => {
      const child = LOCAL_AGENT_SIDE.process({ file: '/bin/true', args: [], cwd: hungFolder(), detached: true, stdin: 'ignore' });
      closed = new Promise((resolve) => child.onExit(resolve));
      child.onError(() => {});
    });
    expect(gap).toBeLessThan(MAX_GAP_MS);
    // Once the mount answers, the child moves on: the folder is not there, so it ends.
    await closed;
  }, 20_000);

  it('a pty keeps the thread with no folder step: its fork does not wait for the exec (measured)', async () => {
    let exited: Promise<unknown> = Promise.resolve();
    const gap = await gapWhileHung(async () => {
      const pty = LOCAL_AGENT_SIDE.pty({ file: '/bin/true', args: [], cols: 80, rows: 24, cwd: hungFolder() });
      exited = new Promise((resolve) => pty.onExit(resolve));
    });
    expect(gap).toBeLessThan(MAX_GAP_MS);
    // Once the mount answers, the pty's child cannot move to the folder, and ends.
    await exited;
  }, 20_000);
});
