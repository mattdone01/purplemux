import { spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import { ancestorProblem, folderProblem, probeVerdict, socketVerdict } from '@/lib/agent-side/runner-socket';

// S8a-4: the runner socket's place (design S1 §R2-D1, §2.1). Before the listen: the folder is a 0755 folder of the
// server, every folder above it is closed to other uids, a stale socket that a dead server left is removed, and a
// live socket or any other file refuses and stays. Real files in a scratch folder; the cases that need another uid
// (a socket of another uid, a root-owned folder above) are judged by the pure functions at the end.

const UID = process.getuid?.() ?? 0;
// A real path (no link above it) that is short: a socket path is at most 107 bytes.
const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 's8a4-'));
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
/** A path in scratch that does not exist yet. */
const fresh = (): string => {
  n += 1;
  return path.join(scratch, `p${n}`);
};
const modeOf = (file: string): number => fs.statSync(file).mode & 0o7777;
/** A server whose gate refuses everyone (the uid is not this process's): these tests never accept a runner. */
const serve = (file: string): IRunnerServer => {
  const server = startRunnerServer({ path: file, allowedUid: UID + 1, peercred: () => ({ uid: UID, gid: 0, pid: 1 }), log });
  cleanups.push(() => server.close());
  return server;
};
const connects = (file: string): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.createConnection(file);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
const refusedLine = () => logs.find(([event]) => event === 'runner-socket-refused');

describe('the runner socket folder (S8a-4)', () => {
  it('an absent folder is made 0755 and owned by the server; the socket listens in it at 0666', async () => {
    const folder = fresh();
    const file = path.join(folder, 'agent.sock');
    await serve(file).listening;
    expect(modeOf(folder)).toBe(0o755);
    expect(fs.statSync(folder).uid).toBe(UID);
    expect(fs.statSync(file).mode & 0o777).toBe(0o666);
    expect(logs).toContainEqual(['runner-socket-folder-made', { folder }]);
    expect(refusedLine()).toBeUndefined();
  });

  it.each([0o700, 0o750, 0o777, 0o2755])('a folder of the server that was there at mode %s refuses, and its mode stays', async (mode) => {
    const folder = fresh();
    fs.mkdirSync(folder);
    fs.chmodSync(folder, mode);
    const octal = mode.toString(8).padStart(4, '0');
    await expect(serve(path.join(folder, 'agent.sock')).listening).rejects.toMatchObject({
      code: 'EPERM',
      message: `${folder} has mode ${octal}, not 0755`,
    });
    expect(modeOf(folder)).toBe(mode);
  });

  it('a folder that another uid can write refuses before the socket path is read: the file in it stays', async () => {
    const folder = fresh();
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o777);
    const file = path.join(folder, 'agent.sock');
    // A file that is not a socket would refuse EEXIST: the folder's refusal comes first.
    fs.writeFileSync(file, 'keep');
    await expect(serve(file).listening).rejects.toMatchObject({ code: 'EPERM', message: `${folder} has mode 0777, not 0755` });
    expect(fs.readFileSync(file, 'utf-8')).toBe('keep');
  });

  it('a folder that this start makes gets 0755 whatever the umask', async () => {
    const folder = fresh();
    const before = process.umask(0o077);
    try {
      await serve(path.join(folder, 'agent.sock')).listening;
    } finally {
      process.umask(before);
    }
    expect(modeOf(folder)).toBe(0o755);
  });

  it('a folder already at 0755 is left as it is, with no log line', async () => {
    const folder = fresh();
    fs.mkdirSync(folder);
    fs.chmodSync(folder, 0o755);
    await serve(path.join(folder, 'agent.sock')).listening;
    expect(logs.map(([event]) => event).filter((event) => event.startsWith('runner-socket'))).toEqual([]);
  });

  it('a link in place of the folder refuses; nothing is made or changed at its target', async () => {
    const target = fresh();
    fs.mkdirSync(target);
    fs.chmodSync(target, 0o700);
    const link = fresh();
    fs.symlinkSync(target, link);
    const file = path.join(link, 'agent.sock');
    await expect(serve(file).listening).rejects.toMatchObject({ code: 'ENOTDIR', message: `${link} is a link or not a folder` });
    expect(fs.readdirSync(target)).toEqual([]);
    expect(modeOf(target)).toBe(0o700);
    expect(refusedLine()).toEqual(['runner-socket-refused', { path: file, code: 'ENOTDIR', reason: `${link} is a link or not a folder` }]);
  });

  it('a file in place of the folder refuses', async () => {
    const folder = fresh();
    fs.writeFileSync(folder, 'x');
    await expect(serve(path.join(folder, 'agent.sock')).listening).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(fs.readFileSync(folder, 'utf-8')).toBe('x');
  });

  it.skipIf(UID === 0)('a folder of another uid (root\'s /usr) refuses, and nothing is written there', async () => {
    const file = '/usr/pmux-s8a4-never.sock';
    await expect(serve(file).listening).rejects.toMatchObject({ code: 'EPERM', message: `/usr is owned by uid 0, not the server's uid ${UID}` });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a folder above that gives write to other refuses before the folder is made; a sticky one passes', async () => {
    const open = fresh();
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    const folder = path.join(open, 'run');
    await expect(serve(path.join(folder, 'agent.sock')).listening).rejects.toMatchObject({
      code: 'EPERM',
      message: `${open} gives write to group or other (mode 0777) and is not sticky`,
    });
    expect(fs.existsSync(folder)).toBe(false);
    fs.chmodSync(open, 0o1777);
    await serve(path.join(folder, 'agent.sock')).listening;
    expect(modeOf(folder)).toBe(0o755);

    // Every folder above counts, not only the parent.
    const high = fresh();
    fs.mkdirSync(path.join(high, 'mid'), { recursive: true });
    fs.chmodSync(high, 0o777);
    fs.chmodSync(path.join(high, 'mid'), 0o755);
    await expect(serve(path.join(high, 'mid', 'run', 'agent.sock')).listening).rejects.toMatchObject({
      code: 'EPERM',
      message: `${high} gives write to group or other (mode 0777) and is not sticky`,
    });
  });
});

describe('a file at the runner socket path (S8a-4)', () => {
  const folderWith = (): string => {
    const folder = fresh();
    fs.mkdirSync(folder, { mode: 0o755 });
    return path.join(folder, 'agent.sock');
  };

  it('a stale socket that a killed server left is removed, and the server listens', async () => {
    const file = folderWith();
    // A server killed with SIGKILL leaves its socket file: no process listens on it (measured: connect ECONNREFUSED).
    const killed = spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(file)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(killed.signal).toBe('SIGKILL');
    expect(fs.lstatSync(file).isSocket()).toBe(true);
    expect(await connects(file)).toBe(false);

    await serve(file).listening;
    expect(logs).toContainEqual(['runner-socket-stale-removed', { path: file }]);
    expect(await connects(file)).toBe(true);
  });

  it('a live socket refuses with EADDRINUSE; the live server keeps its file and its service', async () => {
    const file = folderWith();
    const live = serve(file);
    await live.listening;
    const inode = fs.lstatSync(file).ino;
    logs = [];
    await expect(serve(file).listening).rejects.toMatchObject({ code: 'EADDRINUSE', message: `${file}: a live server listens on it` });
    expect(refusedLine()).toEqual(['runner-socket-refused', { path: file, code: 'EADDRINUSE', reason: `${file}: a live server listens on it` }]);
    expect(fs.lstatSync(file).ino).toBe(inode);
    expect(await connects(file)).toBe(true);
  });

  it('a file that is not a socket refuses with EEXIST and is not removed', async () => {
    const file = folderWith();
    fs.writeFileSync(file, 'keep');
    await expect(serve(file).listening).rejects.toMatchObject({ code: 'EEXIST', message: `${file} is not a socket; it is not removed` });
    expect(fs.readFileSync(file, 'utf-8')).toBe('keep');
  });

  it('a link at the socket path is not a socket: it refuses, and the link and its target stay', async () => {
    const file = folderWith();
    const target = path.join(scratch, `target-${n}`);
    fs.writeFileSync(target, 'keep');
    fs.symlinkSync(target, file);
    await expect(serve(file).listening).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf-8')).toBe('keep');
  });

  it('a close before the listen starts nothing; a close after it removes the socket file', async () => {
    const early = folderWith();
    const server = serve(early);
    await server.close();
    await expect(server.listening).rejects.toMatchObject({ code: 'ECANCELED' });
    expect(fs.existsSync(early)).toBe(false);

    const late = folderWith();
    const listening = serve(late);
    await listening.listening;
    await listening.close();
    expect(fs.existsSync(late)).toBe(false);
  });
});

describe('the place decisions, for the cases a test user cannot make (S8a-4)', () => {
  const st = (kind: 'dir' | 'link' | 'file' | 'socket', uid: number, mode: number) => ({
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'link',
    isSocket: () => kind === 'socket',
    uid,
    mode,
  });
  const ME = 1234;

  it('a folder above passes only as a real folder of root or the server, closed to other uids or sticky', () => {
    expect(ancestorProblem(st('dir', 0, 0o755), ME)).toBeNull();
    expect(ancestorProblem(st('dir', ME, 0o700), ME)).toBeNull();
    expect(ancestorProblem(st('dir', 0, 0o1777), ME)).toBeNull();
    expect(ancestorProblem(st('link', 0, 0o777), ME)).toBe('is a link');
    expect(ancestorProblem(st('file', 0, 0o644), ME)).toBe('is not a folder');
    expect(ancestorProblem(st('dir', 1000, 0o755), ME)).toBe(`is owned by uid 1000, not root or the server's uid ${ME}`);
    expect(ancestorProblem(st('dir', 0, 0o775), ME)).toBe('gives write to group or other (mode 0775) and is not sticky');
    expect(ancestorProblem(st('dir', 0, 0o757), ME)).toBe('gives write to group or other (mode 0757) and is not sticky');
  });

  it('the socket folder passes only as a folder of the server', () => {
    expect(folderProblem(st('dir', ME, 0o755), ME)).toBeNull();
    expect(folderProblem(st('dir', 0, 0o755), ME)).toBe(`is owned by uid 0, not the server's uid ${ME}`);
    expect(folderProblem(st('file', ME, 0o644), ME)).toBe('is not a folder');
  });

  it('only the server\'s own socket is probed; any other file at the path refuses and stays', () => {
    expect(socketVerdict(null, ME)).toEqual({ kind: 'free' });
    expect(socketVerdict(st('socket', ME, 0o666), ME)).toEqual({ kind: 'probe' });
    expect(socketVerdict(st('socket', 1000, 0o666), ME)).toEqual({ kind: 'refuse', code: 'EPERM', reason: 'is a socket of uid 1000; it is not removed' });
    expect(socketVerdict(st('file', ME, 0o644), ME)).toEqual({ kind: 'refuse', code: 'EEXIST', reason: 'is not a socket; it is not removed' });
    expect(socketVerdict(st('link', ME, 0o777), ME)).toMatchObject({ kind: 'refuse', code: 'EEXIST' });
  });

  it('only a refused connect makes a socket stale; a full queue is a live server; anything else refuses', () => {
    expect(probeVerdict('ECONNREFUSED')).toEqual({ kind: 'stale' });
    expect(probeVerdict('ENOENT')).toEqual({ kind: 'free' });
    expect(probeVerdict('connected')).toEqual({ kind: 'refuse', code: 'EADDRINUSE', reason: 'a live server listens on it' });
    expect(probeVerdict('EAGAIN')).toEqual({ kind: 'refuse', code: 'EADDRINUSE', reason: 'a live server listens on it (its queue is full)' });
    expect(probeVerdict('timeout', 1000)).toEqual({ kind: 'refuse', code: 'ETIMEDOUT', reason: 'a connect to it did not end within 1000 ms' });
    expect(probeVerdict('EACCES')).toEqual({ kind: 'refuse', code: 'EACCES', reason: 'a connect to it gave EACCES' });
  });
});
