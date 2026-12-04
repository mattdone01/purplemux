import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  HOST_READS,
  RUNNER_REFUSED_EXIT,
  runnerStartProblem,
  runnerTmuxServerProblem,
  runnerTmuxViewProblem,
  tmuxSocketFile,
  type IRunnerHostReads,
} from '@/lib/agent-side/runner-tmux-view';

// S8a-4 ruling: the runner refuses to start when it would look for tmux in another folder (step 1, TMUX_TMPDIR) or in
// another /tmp (step 2', review r1 finding 2: the live tmux server's own view) than the live server's.

const ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's8a4-runner-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The runner entry's environment: only what a unit gives it, never this test process's. */
const unitEnv = (extra: Record<string, string>): NodeJS.ProcessEnv =>
  ({ NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: scratch, PMUX_RUNNER_SOCKET: path.join(scratch, 'none.sock'), ...extra });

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
});

const SOCK = '/tmp/tmux-1000/purple';
const HEADER = 'Num       RefCount Protocol Flags    Type St Inode Path';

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

/** A fixture host: the /proc/net/unix texts in read order (the last one repeats), the runner's view of SOCK, the processes. */
interface IHost {
  tables: string[];
  own: string;
  procs: Record<string, IProc>;
}

const live = (over: Partial<IHost> = {}): IHost => ({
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

const fdLists = (calls: string[]): string[] => calls.filter((call) => /^list \/proc\/\d+\/fd$/.test(call));

describe('the runner start guard, step 2\': the live tmux server\'s own view (S8a-4 review r1 finding 2)', () => {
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
      const reads = hostReads(live({ tables: [table(...lines)] }));
      expect(runnerTmuxServerProblem(1000, reads), lines.join(' | ')).toBeNull();
      expect(reads.calls.filter((call) => call.startsWith('lstat'))).toEqual([]);
    }
  });

  it('the same file in both views passes; the tmux processes are read first, and the scan ends at the holder', () => {
    const reads = hostReads(live());
    expect(runnerTmuxServerProblem(1000, reads)).toBeNull();
    expect(fdLists(reads.calls)).toEqual(['list /proc/3505/fd']);
    expect(reads.calls.filter((call) => call.startsWith('lstat'))).toEqual([`lstat ${SOCK}`, `lstat /proc/3505/root${SOCK}`]);
    const other = live().procs;
    other['3505'] = { comm: 'node', fds: { '9': 'socket:[4242]' }, view: '47:345' };
    expect(runnerTmuxServerProblem(1000, hostReads(live({ procs: other })))).toBeNull();
  });

  it('another file in the server\'s view refuses: the runner has another /tmp', () => {
    const procs = live().procs;
    procs['3505'] = { ...procs['3505'], view: '47:999' };
    expect(runnerTmuxServerProblem(1000, hostReads(live({ procs })))).toEqual({
      reason: `the tmux server (pid 3505) sees another file at ${SOCK} than this runner: the runner has another /tmp`,
      measured: 'this runner: 47:345; pid 3505: 47:999 (device:inode)',
      expected: 'the same device and inode',
    });
  });

  it('no file at the socket in the runner\'s view refuses', () => {
    expect(runnerTmuxServerProblem(1000, hostReads(live({ own: 'ENOENT' })))).toEqual({
      reason: `a tmux server listens at ${SOCK}, but this runner finds no file there: it has another /tmp than the server, or the server's socket file is gone`,
      measured: `lstat ${SOCK}: ENOENT`,
      expected: `the live server's socket file at ${SOCK}`,
    });
  });

  it('no file in the server\'s own view refuses; a server view closed to the runner refuses with its own cause', () => {
    const view = (code: string) => {
      const procs = live().procs;
      procs['3505'] = { ...procs['3505'], view: code };
      return runnerTmuxServerProblem(1000, hostReads(live({ procs })));
    };
    expect(view('ENOENT')).toEqual({
      reason: `the tmux server (pid 3505) has no file at ${SOCK} in its own view`,
      measured: `lstat /proc/3505/root${SOCK}: ENOENT`,
      expected: `the file this runner sees at ${SOCK} (47:345)`,
    });
    expect(view('EACCES')).toEqual({
      reason: 'the tmux server\'s view (pid 3505) is closed to this runner',
      measured: `lstat /proc/3505/root${SOCK}: EACCES`,
      expected: `the file this runner sees at ${SOCK} (47:345)`,
    });
  });

  it('no readable holder refuses (unknown is not a pass); a process that exits during the scan is not counted', () => {
    const procs = live().procs;
    procs['3505'] = { comm: 'tmux: server', fds: 'EACCES' };
    procs['3600'] = { comm: 'tmux: client', fds: 'ENOENT' };
    expect(runnerTmuxServerProblem(1000, hostReads(live({ procs })))).toEqual({
      reason: `no process that this runner can read holds the tmux socket at ${SOCK}, so the server's view cannot be compared`,
      measured: 'socket inode 4242: no readable holder (3 processes closed to this runner)',
      expected: 'a holder of the same uid with no capability: the tmux server',
    });
  });

  it('a refusal is read twice: a server that exits between the reads passes, and one that stays refuses', () => {
    const gone = hostReads(live({ own: 'ENOENT', tables: [table(unixLine(4242, SOCK)), table()] }));
    expect(runnerTmuxServerProblem(1000, gone)).toBeNull();
    const stays = hostReads(live({ own: 'ENOENT' }));
    expect(runnerTmuxServerProblem(1000, stays)).not.toBeNull();
    expect(stays.calls.filter((call) => call === 'read /proc/net/unix')).toHaveLength(2);
    const once = hostReads(live());
    runnerTmuxServerProblem(1000, once);
    expect(once.calls.filter((call) => call === 'read /proc/net/unix')).toHaveLength(1);
  });

  it('a /proc/net/unix that cannot be read refuses', () => {
    expect(runnerTmuxServerProblem(1000, hostReads(live({ tables: ['EACCES'] })))).toEqual({
      reason: 'the runner cannot read /proc/net/unix, so it cannot find the live tmux server',
      measured: 'read /proc/net/unix: EACCES',
      expected: 'a readable /proc/net/unix',
    });
  });

  it('two live servers at the socket: each must be the runner\'s file', () => {
    const two = (view: string) => {
      const procs = live().procs;
      procs['7000'] = { comm: 'tmux: server', fds: { '3': 'socket:[4343]' }, view };
      return runnerTmuxServerProblem(1000, hostReads(live({ procs, tables: [table(unixLine(4242, SOCK), unixLine(4343, SOCK))] })));
    };
    expect(two('47:345')).toBeNull();
    expect(two('48:12')?.measured).toBe('this runner: 47:345; pid 7000: 48:12 (device:inode)');
  });

  it.skipIf(process.platform !== 'linux')('on this host\'s /proc: a socket that this process listens on passes; with its file removed, it refuses', async () => {
    const file = path.join(scratch, 'purple');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(file, resolve));
    try {
      const uid = process.getuid?.() ?? -1;
      expect(runnerTmuxServerProblem(uid, HOST_READS, file)).toBeNull();
      fs.unlinkSync(file);
      expect(runnerTmuxServerProblem(uid, HOST_READS, file)?.measured).toBe(`lstat ${file}: ENOENT`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('the entry check: step 1 refuses first and reads nothing; with step 1 passed, step 2\' decides', () => {
    const reads = hostReads(live({ own: 'ENOENT' }));
    expect(runnerStartProblem({ TMUX_TMPDIR: '/var/tmp' }, 1000, reads)?.measured).toBe('TMUX_TMPDIR=/var/tmp');
    expect(reads.calls).toEqual([]);
    expect(runnerStartProblem({ TMUX_TMPDIR: '' }, 1000, reads)?.measured).toBe(`lstat ${SOCK}: ENOENT`);
    expect(runnerStartProblem({}, 1000, hostReads(live()))).toBeNull();
  });

  it('the guard checks the socket that the tmux commands use, and the entry runs both steps before its first dial', () => {
    expect(tmuxSocketFile(1000)).toBe(SOCK);
    for (const file of ['src/lib/tmux.ts', 'src/lib/terminal-server.ts']) {
      const text = fs.readFileSync(path.join(ROOT, file), 'utf-8');
      expect(text, file).toContain("import { TMUX_SOCKET } from '@/lib/tmux-socket';");
      expect(text, file).not.toMatch(/const TMUX_SOCKET\s*=/);
    }
    const entry = fs.readFileSync(path.join(ROOT, 'runner.ts'), 'utf-8');
    const check = entry.indexOf('const view = runnerStartProblem(process.env, process.getuid?.() ?? -1);');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(entry.indexOf('startRunner({'));
  });
});
