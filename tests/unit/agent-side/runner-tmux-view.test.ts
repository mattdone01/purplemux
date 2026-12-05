import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  RUNNER_REFUSED_EXIT,
  runnerStartProblem,
  runnerTmuxServerProblem,
  runnerTmuxViewProblem,
  tmuxSocketFile,
  type IRunnerHostReads,
} from '@/lib/agent-side/runner-tmux-view';
import { RUNNER_POOL_ENV, runnerPoolNeed } from '@/lib/agent-side/thread-budgets';

// S8a-4 ruling: the runner refuses to start when it would look for tmux in another folder (step 1, TMUX_TMPDIR) or in
// another /tmp (step 2': a sandbox, then the live tmux server's own view) than the live server's.

const ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's8a4-runner-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The runner entry's environment: only what a unit gives it, never this test process's. */
const unitEnv = (extra: Record<string, string>): NodeJS.ProcessEnv =>
  ({ NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: scratch, PMUX_RUNNER_SOCKET: path.join(scratch, 'none.sock'), ...RUNNER_POOL_ENV, ...extra });

const lines = (text: string): Array<Record<string, unknown>> =>
  text.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Record<string, unknown>);

describe('the runner start guard (S8a-4)', () => {
  it('passes with TMUX_TMPDIR unset or empty (tmux reads empty as unset), and refuses any other value', () => {
    expect(runnerTmuxViewProblem({})).toBeNull();
    expect(runnerTmuxViewProblem({ TMUX_TMPDIR: '' })).toBeNull();
    expect(runnerTmuxViewProblem({ TMUX_TMPDIR: '/var/tmp' })).toEqual({
      reason: 'TMUX_TMPDIR is set, so tmux would look for its server outside /tmp, where the live one listens',
      measured: 'TMUX_TMPDIR=/var/tmp',
      expected: 'TMUX_TMPDIR unset (the unit has UnsetEnvironment=TMUX_TMPDIR)',
    });
    expect(runnerTmuxViewProblem({ TMUX_TMPDIR: '/tmp' })).not.toBeNull();
  });

  it('the entry exits 3 with one log line before any dial when TMUX_TMPDIR is set', () => {
    const done = spawnSync(TSX, [path.join(ROOT, 'runner.ts')], { env: unitEnv({ TMUX_TMPDIR: '/var/tmp' }), encoding: 'utf-8', timeout: 60_000 });
    expect(done.status, done.stderr).toBe(RUNNER_REFUSED_EXIT);
    expect(lines(done.stderr).map(({ time: _time, ...rest }) => rest)).toEqual([{
      event: 'runner-tmux-view-refused',
      reason: 'TMUX_TMPDIR is set, so tmux would look for its server outside /tmp, where the live one listens',
      measured: 'TMUX_TMPDIR=/var/tmp',
      expected: 'TMUX_TMPDIR unset (the unit has UnsetEnvironment=TMUX_TMPDIR)',
    }]);
  });

  it('the entry dials when TMUX_TMPDIR is unset', async () => {
    const child = spawn(TSX, [path.join(ROOT, 'runner.ts')], { env: unitEnv({}), stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no dial line: ${err}`)), 60_000);
        child.stderr!.on('data', (chunk: Buffer) => {
          err += chunk.toString();
          if (err.includes('runner-dial-failed')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } finally {
      child.kill('SIGTERM');
    }
    expect(lines(err)[0]).toMatchObject({ event: 'runner-dial-failed', socket: path.join(scratch, 'none.sock'), code: 'ENOENT' });
    expect(err).not.toContain('runner-tmux-view-refused');
  }, 70_000);

  it('an entry whose pool started under what its thread budgets need logs it once, then dials (later_runner_proc D2)', async () => {
    const { UV_THREADPOOL_SIZE: _size, ...env } = unitEnv({});
    const child = spawn(TSX, [path.join(ROOT, 'runner.ts')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no dial line: ${err}`)), 60_000);
        child.stderr!.on('data', (chunk: Buffer) => {
          err += chunk.toString();
          if (err.includes('runner-dial-failed')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } finally {
      child.kill('SIGTERM');
    }
    expect(lines(err).map(({ time: _time, ...rest }) => rest).slice(0, 2)).toEqual([
      // under the floor every row is 1 (thread-budgets.ts)
      { event: 'runner-threadpool-small', size: 4, need: runnerPoolNeed(), budgets: { files: 1, tails: 1, procs: 1, finds: 1 } },
      expect.objectContaining({ event: 'runner-dial-failed', code: 'ENOENT' }),
    ]);
    expect(err.split('runner-threadpool-small').length - 1).toBe(1);
  }, 70_000);
});

const SOCK = '/tmp/tmux-1000/purple';
const HEADER = 'Num       RefCount Protocol Flags    Type St Inode Path';
const HOST_MAP = '         0          0 4294967295\n';
const SANDBOX = "the runner runs in a user namespace, a sandbox of its unit: its /tmp and its network may not be the host's";

/** A /proc/net/unix line; by default a stream socket that listens. */
const unixLine = (inode: number, file: string, kind: { flags?: string; type?: string; st?: string } = {}): string =>
  `0000000000000000: 00000002 00000000 ${kind.flags ?? '00010000'} ${kind.type ?? '0001'} ${kind.st ?? '01'} ${inode}${file ? ` ${file}` : ''}`;

const table = (...lines: string[]): string => [HEADER, ...lines].join('\n');

/** A process of the fixture host: its comm, its descriptors (or the error of their list) and its view of SOCK. */
interface IProc {
  comm: string;
  fds: Record<string, string> | string;
  view?: string;
}

/** A fixture host: its uid_map, the /proc/net/unix texts in read order (the last one repeats), the runner's view of SOCK, the processes. */
interface IHost {
  uidMap: string;
  tables: string[];
  own: string;
  procs: Record<string, IProc>;
}

const live = (over: Partial<IHost> = {}): IHost => ({
  uidMap: HOST_MAP,
  tables: [table(unixLine(4242, SOCK))],
  own: '47:345',
  procs: {
    '1': { comm: 'systemd', fds: 'EACCES' },
    '2396': { comm: 'systemd', fds: 'EACCES' },
    '3505': { comm: 'tmux: server', fds: { '0': '/dev/null', '5': 'socket:[4242]' }, view: '47:345' },
    '4000': { comm: 'bash', fds: { '0': '/dev/pts/1' } },
  },
  ...over,
});

/** The processes of live() with [changes]. */
const procsWith = (changes: Record<string, IProc>): Record<string, IProc> => ({ ...live().procs, ...changes });

/** The tmux server of live() with another view of SOCK. */
const serverView = (view: string): Record<string, IProc> => procsWith({ '3505': { ...live().procs['3505'], view } });

/** The reads of [host]; an E... value is thrown as that fs error. `calls` records each list, read and lstat. */
const hostReads = (host: IHost): IRunnerHostReads & { calls: string[] } => {
  const calls: string[] = [];
  let tableReads = 0;
  const fail = (code: string): never => {
    throw Object.assign(new Error(code), { code });
  };
  const value = (text: string): string => (/^E[A-Z]+$/.test(text) ? fail(text) : text);
  const procOf = (pattern: RegExp, file: string): [IProc | undefined, RegExpExecArray | null] => {
    const match = pattern.exec(file);
    return [match ? host.procs[match[1]] : undefined, match];
  };
  return {
    calls,
    read: (file) => {
      calls.push(`read ${file}`);
      if (file === '/proc/self/uid_map') return value(host.uidMap);
      if (file === '/proc/net/unix') return value(host.tables[Math.min(tableReads++, host.tables.length - 1)]);
      const [proc] = procOf(/^\/proc\/(\d+)\/comm$/, file);
      return proc ? `${proc.comm}\n` : fail('ENOENT');
    },
    list: (folder) => {
      calls.push(`list ${folder}`);
      if (folder === '/proc') return [...Object.keys(host.procs), 'self', 'net', 'sys'];
      const [proc] = procOf(/^\/proc\/(\d+)\/fd$/, folder);
      if (!proc) return fail('ENOENT');
      return typeof proc.fds === 'string' ? fail(proc.fds) : Object.keys(proc.fds);
    },
    readlink: (link) => {
      const [proc, match] = procOf(/^\/proc\/(\d+)\/fd\/(\d+)$/, link);
      const target = proc && match && typeof proc.fds !== 'string' ? proc.fds[match[2]] : undefined;
      return target ?? fail('ENOENT');
    },
    fileKey: (file) => {
      calls.push(`lstat ${file}`);
      if (file === SOCK) return value(host.own);
      const [proc, match] = procOf(/^\/proc\/(\d+)\/root(\/.*)$/, file);
      return proc?.view !== undefined && match?.[2] === SOCK ? value(proc.view) : fail('ENOENT');
    },
  };
};

/** Step 2' on [host]: the problem, the notes it gave, and the reads it made. */
const check = (host: IHost) => {
  const reads = hostReads(host);
  const notes: string[] = [];
  const problem = runnerTmuxServerProblem(1000, { reads, note: (text) => notes.push(text) });
  return { problem, notes, calls: reads.calls };
};

const fdLists = (calls: string[]): string[] => calls.filter((call) => /^list \/proc\/\d+\/fd$/.test(call));
const lstats = (calls: string[]): string[] => calls.filter((call) => call.startsWith('lstat'));

/** The note of a listener at SOCK with no tmux holder that the runner can read. */
const notOurs = (inode: number, closed = 0): string =>
  `a listener at ${SOCK} (socket inode ${inode}) has no tmux holder that this runner can read: not the agents' server` +
  (closed > 0 ? `; tmux processes closed to this runner: ${closed}` : '');

describe('the runner start guard, step 2\': a sandbox, then the live tmux server\'s own view (S8a-4 r1 finding 2, r2 findings 1 and 3)', () => {
  it('a runner outside the host\'s user namespace refuses before any other read, with or without a listener in sight', () => {
    for (const [map, measured] of [
      ['      1000       1000          1\n', '/proc/self/uid_map: 1000 1000 1'],
      ['         0       1000          1\n         1     100000      65536\n', '/proc/self/uid_map: 0 1000 1; 1 100000 65536'],
      ['', '/proc/self/uid_map: empty'],
    ]) {
      // PrivateNetwork gives the unit its own /proc/net/unix, with no listener in it (r2 finding 3).
      for (const tables of [[table(unixLine(4242, SOCK))], [table()]]) {
        const { problem, notes, calls } = check(live({ uidMap: map, tables }));
        expect(problem).toEqual({ reason: SANDBOX, measured, expected: '0 0 4294967295 (the host\'s user namespace)' });
        expect(notes).toEqual([]);
        expect(calls).toEqual(['read /proc/self/uid_map']);
      }
    }
    expect(check(live({ uidMap: 'EACCES' })).problem).toEqual({
      reason: 'the runner cannot read /proc/self/uid_map, so it cannot tell whether it runs in a sandbox',
      measured: 'read /proc/self/uid_map: EACCES',
      expected: '0 0 4294967295 (the host\'s user namespace)',
    });
    expect(check(live({ uidMap: '0 0 4294967295' })).problem).toBeNull();
  });

  it('no live server at the socket passes and reads no file: only a stream socket that listens at the exact path is one', () => {
    for (const lines of [
      [],
      [unixLine(1, SOCK, { type: '0002', flags: '00000000' })],
      [unixLine(2, SOCK, { flags: '00000000', st: '03' })],
      // Each line below fails one condition only: a datagram, a stream that does not listen, a stream in another state.
      [unixLine(8, SOCK, { type: '0002' })],
      [unixLine(9, SOCK, { flags: '00000000' })],
      [unixLine(10, SOCK, { st: '03' })],
      [unixLine(3, '/tmp/tmux-1001/purple'), unixLine(4, '/tmp/tmux-1000/default'), unixLine(5, `${SOCK} x`)],
      [unixLine(6, `@${SOCK}`), unixLine(7, ''), 'a line that does not parse'],
    ]) {
      const { problem, notes, calls } = check(live({ tables: [table(...lines)] }));
      expect(problem, lines.join(' | ')).toBeNull();
      expect(notes).toEqual([]);
      expect(lstats(calls)).toEqual([]);
    }
  });

  it('the same file in both views passes with no note; only tmux processes are read, and the scan ends at the holder', () => {
    const { problem, notes, calls } = check(live({ procs: procsWith({ '3600': { comm: 'tmux: client', fds: { '3': 'socket:[5555]' } } }) }));
    expect(problem).toBeNull();
    expect(notes).toEqual([]);
    expect(fdLists(calls)).toEqual(['list /proc/3505/fd']);
    expect(lstats(calls)).toEqual([`lstat ${SOCK}`, `lstat /proc/3505/root${SOCK}`]);
  });

  it('a listener with no tmux holder that the runner can read is not the agents\' server: a note, never a refusal (r2 finding 1)', () => {
    // A line that a socket path with a newline wrote, or another uid's listener in its own mount namespace: no tmux
    // process of this uid holds it, and the runner's own /tmp has no file there.
    const forged = check(live({ tables: [table(unixLine(999, SOCK))], own: 'ENOENT' }));
    expect(forged).toMatchObject({ problem: null, notes: [notOurs(999)] });
    expect(lstats(forged.calls)).toEqual([]);
    // The inode of a socket that a process of this uid holds, but not a tmux process (an agent in a sandbox, say).
    const other = check(live({
      tables: [table(unixLine(999, SOCK))],
      procs: procsWith({ '5000': { comm: 'node', fds: { '7': 'socket:[999]' }, view: '48:1' } }),
    }));
    expect(other).toMatchObject({ problem: null, notes: [notOurs(999)] });
    expect(fdLists(other.calls)).not.toContain('list /proc/5000/fd');
    // tmux processes whose descriptors are closed to the runner; one that exits during the scan is not counted.
    const shut = check(live({
      tables: [table(unixLine(999, SOCK))],
      procs: procsWith({ '3505': { comm: 'tmux: server', fds: 'EACCES' }, '3600': { comm: 'tmux: client', fds: 'ENOENT' } }),
    }));
    expect(shut).toMatchObject({ problem: null, notes: [notOurs(999, 1)] });
    // Beside the live server, a false line changes nothing but its note.
    expect(check(live({ tables: [table(unixLine(4242, SOCK), unixLine(999, SOCK))] }))).toMatchObject({ problem: null, notes: [notOurs(999)] });
  });

  it('a found tmux holder that sees another file refuses: another inode, or a file in one view only', () => {
    expect(check(live({ procs: serverView('47:999') })).problem).toEqual({
      reason: `the tmux server (pid 3505) sees another file at ${SOCK} than this runner`,
      measured: 'this runner: 47:345; pid 3505: 47:999 (device:inode)',
      expected: 'the same file in both views',
    });
    expect(check(live({ own: 'ENOENT' })).problem?.measured).toBe('this runner: no file; pid 3505: 47:345 (device:inode)');
    expect(check(live({ procs: serverView('ENOENT') })).problem?.measured).toBe('this runner: 47:345; pid 3505: no file (device:inode)');
  });

  it('no file in either view refuses (r3): tmux finds no server while it lives; the reason names kill -USR1', () => {
    const gone = check(live({ own: 'ENOENT', procs: serverView('ENOENT') }));
    expect(gone.problem).toEqual({
      reason: `the tmux server (pid 3505) listens, but its socket file is gone, so tmux finds no server: \`kill -USR1 3505\` makes it create ${SOCK} again (its folder must exist)`,
      measured: `socket inode 4242 listens; no file at ${SOCK} in either view`,
      expected: `the live tmux server's socket file at ${SOCK}`,
    });
    expect(gone.notes).toEqual([]);
    expect(gone.calls.filter((call) => call === 'read /proc/net/unix')).toHaveLength(2);
  });

  it('a closed view refuses: the found server\'s, or the runner\'s own', () => {
    expect(check(live({ procs: serverView('EACCES') })).problem).toEqual({
      reason: 'the tmux server\'s view (pid 3505) is closed to this runner',
      measured: `lstat /proc/3505/root${SOCK}: EACCES`,
      expected: `what this runner sees at ${SOCK} (47:345)`,
    });
    expect(check(live({ own: 'EACCES' })).problem).toEqual({
      reason: `this runner cannot read ${SOCK}`,
      measured: `lstat ${SOCK}: EACCES`,
      expected: 'the socket file, or no file',
    });
  });

  it('a refusal is read twice: a server that exits between the reads passes; the notes are those of the read that decides', () => {
    const gone = check(live({ own: 'ENOENT', tables: [table(unixLine(4242, SOCK), unixLine(999, SOCK)), table(unixLine(999, SOCK))] }));
    expect(gone).toMatchObject({ problem: null, notes: [notOurs(999)] });
    const stays = check(live({ own: 'ENOENT' }));
    expect(stays.problem).not.toBeNull();
    expect(stays.calls.filter((call) => call === 'read /proc/net/unix')).toHaveLength(2);
    const once = check(live({ tables: [table(unixLine(4242, SOCK), unixLine(999, SOCK))] }));
    expect(once.calls.filter((call) => call === 'read /proc/net/unix')).toHaveLength(1);
    expect(once.notes).toEqual([notOurs(999)]);
  });

  it('a /proc/net/unix that cannot be read refuses', () => {
    expect(check(live({ tables: ['EACCES'] })).problem).toEqual({
      reason: 'the runner cannot read /proc/net/unix, so it cannot find the live tmux server',
      measured: 'read /proc/net/unix: EACCES',
      expected: 'a readable /proc/net/unix',
    });
  });

  it('two live servers at the socket: each found tmux holder must see the runner\'s file', () => {
    const two = (view: string) => check(live({
      procs: procsWith({ '7000': { comm: 'tmux: server', fds: { '3': 'socket:[4343]' }, view } }),
      tables: [table(unixLine(4242, SOCK), unixLine(4343, SOCK))],
    })).problem;
    expect(two('47:345')).toBeNull();
    expect(two('48:12')?.measured).toBe('this runner: 47:345; pid 7000: 48:12 (device:inode)');
  });

  it.skipIf(process.platform !== 'linux')('on this host\'s /proc: a tmux-named process that listens there passes; with its file removed, a refusal', async () => {
    const file = path.join(scratch, 'purple');
    const code = `process.title = 'tmux: server'; require('net').createServer().listen(${JSON.stringify(file)}, () => console.log('ready'));`;
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout!.on('data', (chunk: Buffer) => {
          if (chunk.toString().includes('ready')) resolve();
        });
        child.once('exit', (status) => reject(new Error(`the listener exited ${status}`)));
      });
      const uid = process.getuid?.() ?? -1;
      const notes: string[] = [];
      expect(runnerTmuxServerProblem(uid, { file, note: (text) => notes.push(text) })).toBeNull();
      expect(notes).toEqual([]);
      fs.unlinkSync(file);
      expect(runnerTmuxServerProblem(uid, { file, note: (text) => notes.push(text) })?.reason).toContain(`\`kill -USR1 ${child.pid}\``);
      expect(notes).toEqual([]);
    } finally {
      child.kill('SIGTERM');
    }
  });

  it('the entry check: step 1 refuses first and reads nothing; with step 1 passed, step 2\' decides and its notes reach the caller', () => {
    const reads = hostReads(live({ own: 'ENOENT' }));
    expect(runnerStartProblem({ TMUX_TMPDIR: '/var/tmp' }, 1000, { reads })?.measured).toBe('TMUX_TMPDIR=/var/tmp');
    expect(reads.calls).toEqual([]);
    expect(runnerStartProblem({ TMUX_TMPDIR: '' }, 1000, { reads })?.measured).toBe('this runner: no file; pid 3505: 47:345 (device:inode)');
    expect(runnerStartProblem({}, 1000, { reads: hostReads(live()) })).toBeNull();
    expect(runnerStartProblem({}, 1000, { reads: hostReads(live({ uidMap: '1000 1000 1' })) })?.reason).toBe(SANDBOX);
    const notes: string[] = [];
    expect(runnerStartProblem({}, 1000, { reads: hostReads(live({ tables: [table(unixLine(999, SOCK))] })), note: (text) => notes.push(text) })).toBeNull();
    expect(notes).toEqual([notOurs(999)]);
  });

  it('the guard checks the socket that the tmux commands use, and the entry runs both steps, with a note logger, before its first dial', () => {
    expect(tmuxSocketFile(1000)).toBe(SOCK);
    for (const file of ['src/lib/tmux.ts', 'src/lib/terminal-server.ts']) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf-8');
      expect(text, file).toContain("import { TMUX_SOCKET } from '@/lib/tmux-socket';");
      expect(text, file).not.toMatch(/const TMUX_SOCKET\s*=/);
    }
    const entry = fs.readFileSync(path.join(ROOT, 'runner.ts'), 'utf-8');
    const at = entry.indexOf("const view = runnerStartProblem(process.env, process.getuid?.() ?? -1, { note: (note) => log('runner-tmux-view-note', { note }) });");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(entry.indexOf('startRunner({'));
  });
});
