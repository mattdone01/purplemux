import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_POOL_ENV } from '@/lib/agent-side/thread-budgets';

// A mount that hangs, beside a single-user server, on a real kernel (later_local_hung_fs, lead ruling 5). In single-user
// mode the local side runs in the server's own process, so before this change four calls on a hung mount took the
// whole pool (the server's own files waited too) and one watch there stopped its main thread. Two server-shaped
// children (tests/fixtures/server-shaped) boot their agent side as server.ts does: one with libuv's default pool of 4 (the
// live unit today, with no key), one with the server's pool of 64. The stand-in is #219's: sshfs in passive mode fed by
// a local sftp-server over a pipe, and SIGSTOP on the sftp-server hangs every call under the mount.
//
// Every path is on scratch under the temp folder, HOME included. The scratch is made in beforeAll, so a host that skips
// makes nothing. Cleanup runs in afterAll, after a failure too: SIGKILL of each server-shaped child's whole process
// group (tsx starts node as a child of its own), then of sshfs (its end aborts the FUSE connection, so every blocked call
// ends and those kills land), then of sftp-server, then a lazy unmount, then the scratch folder. The heartbeat is a pass condition: a gap over 1 s in
// either child's beats fails the test.

const ROOT = path.resolve(__dirname, '../../..');
const SFTP_SERVER = '/usr/lib/openssh/sftp-server';
const CHILD = path.join(ROOT, 'tests/fixtures/server-shaped/server-shaped.fixture.ts');
const MAX_BEAT_GAP_MS = 1_000;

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

const waitFor = async (check: () => boolean, ms: number, what: string): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`no ${what} in ${ms} ms`);
};

/** One server-shaped child: its stdin, its answers by label, its lanes' log lines and its heartbeat. */
class ServerChild {
  readonly answers = new Map<string, { result: string; ms: number }>();
  readonly logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  private lastBeat = 0;
  maxGap = 0;
  ready = false;
  private buffer = '';

  constructor(readonly name: string, readonly process: ChildProcess) {
    process.stdout!.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString();
      let at = this.buffer.indexOf('\n');
      while (at >= 0) {
        this.line(this.buffer.slice(0, at));
        this.buffer = this.buffer.slice(at + 1);
        at = this.buffer.indexOf('\n');
      }
    });
  }

  private line(line: string): void {
    const [kind, ...rest] = line.split(' ');
    if (kind === 'ready') this.ready = true;
    if (kind === 'beat') {
      const at = Number(rest[0]);
      if (this.lastBeat > 0) this.maxGap = Math.max(this.maxGap, at - this.lastBeat);
      this.lastBeat = at;
    }
    if (kind === 'answer') this.answers.set(rest[0], { result: rest[1], ms: Number(rest[2]) });
    if (kind === 'log') this.logs.push({ event: rest[0], fields: JSON.parse(rest.slice(1).join(' ')) as Record<string, unknown> });
  }

  send(command: string, target: string, label: string): void {
    this.process.stdin!.write(`${command} ${target} ${label}\n`);
  }

  async answer(label: string, ms = 4_000): Promise<{ result: string; ms: number }> {
    await waitFor(() => this.answers.has(label), ms, `${this.name} answer ${label}`).catch(() => {});
    return this.answers.get(label) ?? { result: 'no answer', ms };
  }

  /** The beat gap so far, the time since the last beat included: a main thread that stopped shows here at once. */
  gapNow(): number {
    return Math.max(this.maxGap, this.lastBeat > 0 ? Date.now() - this.lastBeat : 0);
  }
}

describe.skipIf(missing !== null)(`a single-user server beside a mount that hangs (real kernel)${missing ? `: skipped, ${missing}` : ''}`, () => {
  let scratch = '';
  let src = '';
  let mnt = '';
  let home = '';
  let local = '';
  let own = '';
  const children: ChildProcess[] = [];
  /** The server-shaped children's process groups (detached: each leads its own). */
  const groups: number[] = [];
  let sftp: ChildProcess;
  const servers: ServerChild[] = [];

  beforeAll(async () => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-local-hung-')));
    [src, mnt, home] = ['src', 'mnt', 'home'].map((name) => path.join(scratch, name));
    local = path.join(scratch, 'local.txt');
    own = path.join(home, 'own-state.json');
    expect(scratch.startsWith(fs.realpathSync(os.tmpdir()) + path.sep)).toBe(true);
    fs.chmodSync(scratch, 0o755);
    for (const dir of [src, mnt, home]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(src, 'f.txt'), 'on the mount\n');
    fs.writeFileSync(local, 'local\n');
    fs.writeFileSync(own, '{}\n');

    sftp = spawn(SFTP_SERVER, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    children.push(sftp);
    const sshfs = spawn('sshfs', ['-f', '-o', 'passive', `:${src}`, mnt], { stdio: [sftp.stdout!, sftp.stdin!, 'ignore'] });
    children.push(sshfs);
    await waitFor(() => fs.readFileSync('/proc/self/mountinfo', 'utf-8').includes(` ${mnt} `), 5_000, 'mount');

    // The live unit today (no key: libuv's pool of 4) and the server with its key (64).
    for (const [name, pool] of [['pool-4', {}], ['pool-64', SERVER_POOL_ENV]] as const) {
      const child = spawn(
        process.execPath,
        [path.join(ROOT, 'node_modules/.bin/tsx'), '--tsconfig', path.join(ROOT, 'tsconfig.json'), CHILD],
        { cwd: scratch, env: { NODE_ENV: 'test', PATH: '/usr/bin:/bin', HOME: home, ...pool }, stdio: ['pipe', 'pipe', 'ignore'], detached: true },
      );
      if (child.pid !== undefined) groups.push(child.pid);
      servers.push(new ServerChild(name, child));
    }
    await waitFor(() => servers.every((server) => server.ready), 30_000, 'children ready');
  }, 60_000);

  afterAll(async () => {
    // The server-shaped groups first: the tsx wrapper and the node it starts (a kill of a call stuck on the mount stays
    // pending); then sshfs, whose end aborts the FUSE connection so those kills land; then sftp-server.
    for (const group of groups) {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // The group is gone.
      }
    }
    for (const child of children.reverse()) {
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill('SIGKILL');
    }
    if (mnt !== '') spawnSync('fusermount3', ['-u', '-z', mnt], { stdio: 'ignore' });
    if (scratch !== '') fs.rmSync(scratch, { recursive: true, force: true });
    if (mnt !== '') expect(fs.readFileSync('/proc/self/mountinfo', 'utf-8').includes(` ${mnt} `)).toBe(false);
  }, 30_000);

  it('the hung mount holds only its lane: the server\'s own file, a local file and exec answer, a watch there is refused, the main thread never stops, and the mount heals', async () => {
    const [small, sized] = servers;
    for (const server of servers) server.send('stat', path.join(mnt, 'f.txt'), 'before');
    for (const server of servers) expect(await server.answer('before')).toMatchObject({ result: 'ok' });
    expect(small.logs.map((line) => line.event)).toEqual(['server-threadpool-small']);
    expect(small.logs[0].fields).toMatchObject({ size: 4, need: 64, budgets: { files: 1, tails: 1, server: 1 } });
    expect(sized.logs).toEqual([]);

    // The far end stops. Four stats under the mount from each server (before this change: the pool of 4, all of it).
    sftp.kill('SIGSTOP');
    for (const server of servers) for (const n of [1, 2, 3, 4]) server.send('stat', path.join(mnt, `f${n}.txt`), `hung${n}`);
    await new Promise((resolve) => setTimeout(resolve, 500));

    // The server's own state file, a local file and exec, on both pools.
    for (const server of servers) {
      server.send('own', own, 'own');
      server.send('stat', local, 'local');
      server.send('exec', '-', 'exec');
    }
    // The server's own read is outside the lanes, on a thread the lanes leave free: it answers on both pools.
    for (const server of servers) {
      const answer = await server.answer('own', 2_000);
      expect({ server: server.name, own: answer.result, fast: answer.ms < 1_000 }).toEqual({ server: server.name, own: 'ok', fast: true });
      expect({ server: server.name, exec: (await server.answer('exec', 4_000)).result }).toEqual({ server: server.name, exec: 'ok' });
    }
    // A local file: with the key it answers at once. With no key the files row is 1 and the stuck call holds it, so the
    // local call waits its bound and is refused (EFSBUSY): a bounded refusal, never a hang. This is the deploy note's case.
    const sizedLocal = await sized.answer('local', 2_000);
    expect({ result: sizedLocal.result, fast: sizedLocal.ms < 1_000 }).toEqual({ result: 'ok', fast: true });
    const smallLocal = await small.answer('local', 7_000);
    expect(smallLocal.result).toBe('EFSBUSY');
    expect(smallLocal.ms).toBeLessThan(6_500);

    // Past the stuck bound the mount is marked; a call there is refused at once, and a watch is refused, never armed.
    for (const server of servers) {
      await waitFor(() => server.logs.some((line) => line.event === 'server-mount-not-answering'), 10_000, `${server.name} mark`);
      expect(server.logs.find((line) => line.event === 'server-mount-not-answering')?.fields).toMatchObject({ mount: mnt, stuckMs: 5_000 });
      server.send('stat', path.join(mnt, 'f5.txt'), 'refused');
      server.send('watch', path.join(mnt, 'sub'), 'watch');
    }
    for (const server of servers) {
      const refused = await server.answer('refused', 2_000);
      expect({ server: server.name, result: refused.result }).toEqual({ server: server.name, result: 'EFSHUNG' });
      expect(refused.ms).toBeLessThan(1_000);
      expect({ server: server.name, watch: (await server.answer('watch', 2_000)).result }).toEqual({ server: server.name, watch: 'EFSHUNG' });
      server.send('exec', '-', 'after-watch');
      expect({ server: server.name, exec: (await server.answer('after-watch', 4_000)).result }).toEqual({ server: server.name, exec: 'ok' });
    }
    // The queued calls of the small pool were refused at the mark, not left to wait.
    for (const n of [2, 3, 4]) expect(['EFSHUNG', 'EFSBUSY']).toContain(small.answers.get(`hung${n}`)?.result);

    // The far end answers again: the stuck calls end, and the mount is served.
    sftp.kill('SIGCONT');
    for (const server of servers) {
      await waitFor(() => server.logs.some((line) => line.event === 'server-mount-answering'), 10_000, `${server.name} heal`);
      server.send('stat', path.join(mnt, 'f.txt'), 'healed');
      expect({ server: server.name, healed: (await server.answer('healed')).result }).toEqual({ server: server.name, healed: 'ok' });
    }

    // The pass condition: neither server's main thread stopped.
    for (const server of servers) expect({ server: server.name, gapUnder: server.gapNow() < MAX_BEAT_GAP_MS }).toEqual({ server: server.name, gapUnder: true });
  }, 90_000);
});
