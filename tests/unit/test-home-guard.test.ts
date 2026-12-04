import { spawnSync } from 'child_process';
import fs, { readFileSync as namedReadFileSync } from 'fs';
import { writeFile as namedWriteFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  argPath, executableRoots, globPaths, symlinkPaths, homeGuardFailure, homeGuardTest, installHomeGuard, openWrites, takeHomeGuardViolations, type IHomeGuardViolation,
} from '../setup/home-guard';
import { HOME_ROOT_ENV, REAL_HOME_ENV, REAL_HOMES_ENV, realHomesAt, SCRUBBED_ENV, scrubEnv } from '../setup/isolated-home';

// later_test_home_isolation: the guard that refuses, in every test worker, an fs call on a path under the real home.

const realHome = () => process.env[REAL_HOME_ENV]!;
/** An invented file under the real home's ~/.purplemux: the guard refuses it before fs sees it, so it is never made. */
const probe = (name: string) => path.join(realHome(), '.purplemux', `home-guard-probe-${process.pid}-${name}`);
/** Whether `p` exists, asked of a child process: the worker's own fs refuses to look. */
const existsOutside = (p: string) => spawnSync('test', ['-e', p]).status === 0;

describe('the real-home guard in this worker', () => {
  afterEach(() => {
    // A test here takes its own refusals; none may be left for the setup file's afterEach.
    expect(takeHomeGuardViolations()).toEqual([]);
  });

  it('refuses a write under the real home through fs, the ESM named imports and fs/promises, and records each', async () => {
    const target = probe('w');
    expect(() => fs.writeFileSync(target, 'x')).toThrow(expect.objectContaining({ code: 'EACCES', path: target }));
    expect(() => namedReadFileSync(target, 'utf-8')).toThrow(/under the real home/);
    await expect(namedWriteFile(target, 'x')).rejects.toMatchObject({ code: 'EACCES', syscall: 'promises.writeFile' });
    await expect(fs.promises.appendFile(target, 'x')).rejects.toMatchObject({ code: 'EACCES' });
    expect(takeHomeGuardViolations().map((v) => v.call)).toEqual(['writeFileSync', 'readFileSync', 'promises.writeFile', 'promises.appendFile']);
    expect(existsOutside(target)).toBe(false);
  });

  it('answers a callback call with the error, existsSync with false, and refuses a stream at once', async () => {
    const target = probe('cb');
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => { fs.readFile(target, (e) => resolve(e)); });
    expect(err).toMatchObject({ code: 'EACCES', syscall: 'readFile' });
    expect(fs.existsSync(target)).toBe(false);
    expect(() => fs.createWriteStream(target)).toThrow(/under the real home/);
    expect(takeHomeGuardViolations().map((v) => v.call)).toEqual(['readFile', 'existsSync', 'createWriteStream']);
  });

  it('refuses a rename into the real home by its second path', () => {
    const from = path.join(os.homedir(), 'staged.json');
    fs.writeFileSync(from, '{}');
    expect(() => fs.renameSync(from, probe('r'))).toThrow(/under the real home/);
    expect(fs.readFileSync(from, 'utf-8')).toBe('{}');
    expect(takeHomeGuardViolations()).toEqual([{ call: 'renameSync', path: probe('r') }]);
  });

  it('replays the 15:48Z incident: a store path built from the real home is refused, and the live store is untouched', async () => {
    // As on the 2d-2 work in progress: the test's mock of the path module no longer applies, and the writer joins its
    // path from the real home. Here the server home is an invented folder under the real home, never the home itself:
    // the guard stops the write, and a guard that failed would make the probe folder, not touch the live store.
    const home = probe('home');
    const live = path.join(home, '.purplemux', 'rate-limits.json');
    vi.resetModules();
    vi.doMock('@/lib/homes', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/homes')>()), serverHome: () => home }));
    try {
      const { RATE_LIMITS_FILE, writeProviderRateLimits } = await import('@/lib/rate-limits-cache');
      // a mock that no longer applies fails here, before any write
      expect(RATE_LIMITS_FILE).toBe(live);
      await expect(writeProviderRateLimits('claude', { ts: 1_700_000_000, five_hour: null, seven_day: null })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      vi.doUnmock('@/lib/homes');
      vi.resetModules();
    }
    expect(takeHomeGuardViolations().map((v) => v.call)).toEqual(['promises.readFile', 'promises.mkdir']);
    expect(existsOutside(live)).toBe(false);
    expect(existsOutside(home)).toBe(false);
  });

  it('refuses the glob, openAsBlob, mkdtempDisposable and realpath.native routes under the real home', async () => {
    const dir = probe('d');
    expect(() => fs.globSync(path.join(realHome(), '.purplemux', '*.json'))).toThrow(/under the real home/);
    expect(() => fs.globSync('*.json', { cwd: path.join(realHome(), '.purplemux') })).toThrow(/under the real home/);
    expect(() => fs.promises.glob('*.json', { cwd: realHome() })).toThrow(/under the real home/);
    await expect(fs.openAsBlob(dir)).rejects.toMatchObject({ code: 'EACCES' });
    expect(() => fs.mkdtempDisposableSync(dir)).toThrow(/under the real home/);
    await expect(fs.promises.mkdtempDisposable(dir)).rejects.toMatchObject({ code: 'EACCES' });
    expect(() => fs.realpathSync.native(dir)).toThrow(/under the real home/);
    expect(takeHomeGuardViolations().map((v) => v.call)).toEqual([
      'globSync', 'globSync', 'promises.glob', 'openAsBlob', 'mkdtempDisposableSync', 'promises.mkdtempDisposable', 'realpathSync.native',
    ]);
    expect(existsOutside(dir)).toBe(false);
  });

  it('guards every real home the run started with, the passwd home among them', () => {
    const homes = process.env[REAL_HOMES_ENV]!.split(path.delimiter);
    expect(homes).toContain(path.resolve(realHome()));
    expect(homes).toContain(path.resolve(os.userInfo().homedir));
    const target = path.join(os.userInfo().homedir, `.home-guard-probe-${process.pid}`);
    expect(() => fs.writeFileSync(target, 'x')).toThrow(/under the real home/);
    expect(takeHomeGuardViolations()).toEqual([{ call: 'writeFileSync', path: target }]);
    expect(existsOutside(target)).toBe(false);
  });

  it('lets a test read this repository, and refuses a write in it when it lies under a real home', () => {
    expect(fs.readFileSync(path.resolve('package.json'), 'utf-8')).toContain('"name"');
    const inRepo = path.resolve(`home-guard-probe-${process.pid}`);
    if (!process.env[REAL_HOMES_ENV]!.split(path.delimiter).some((home) => inRepo.startsWith(home + path.sep))) return;
    expect(() => fs.writeFileSync(inRepo, 'x')).toThrow(/under the real home/);
    expect(takeHomeGuardViolations()).toEqual([{ call: 'writeFileSync', path: inRepo }]);
    expect(existsOutside(inRepo)).toBe(false);
  });

  it('lets a test use the worker HOME and the temp directory', () => {
    const own = path.join(os.homedir(), '.purplemux', 'rate-limits.json');
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '{"claude":{}}');
    expect(fs.readFileSync(own, 'utf-8')).toBe('{"claude":{}}');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-'));
    fs.rmSync(scratch, { recursive: true });
  });

  it('lets a test read the node that runs it, and refuses a write beside it when it lies under the real home', () => {
    expect(fs.existsSync(process.execPath)).toBe(true);
    expect(takeHomeGuardViolations()).toEqual([]);
    const beside = path.join(path.dirname(fs.realpathSync(process.execPath)), `home-guard-probe-${process.pid}`);
    if (!beside.startsWith(realHome() + path.sep)) return;
    expect(() => fs.writeFileSync(beside, 'x')).toThrow(/under the real home/);
    expect(takeHomeGuardViolations()).toEqual([{ call: 'writeFileSync', path: beside }]);
  });

  it('runs this worker with no inherited home or live-identity variable', () => {
    expect(SCRUBBED_ENV.filter((name) => process.env[name] !== undefined)).toEqual([]);
    expect(os.homedir().startsWith(process.env[HOME_ROOT_ENV]! + path.sep)).toBe(true);
  });
});

describe('homeGuardTest', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
  const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'home-guard-unit-')); dirs.push(d); return d; };

  it('refuses the home and what lies below it, but not an allowed root inside it or a sibling with the same prefix', () => {
    const base = tmp();
    const home = path.join(base, 'ann');
    const refused = homeGuardTest([home], [path.join(home, 'code', 'repo')]);
    expect(refused(home, true)).toBe(true);
    expect(refused(path.join(home, '.purplemux', 'rate-limits.json'), true)).toBe(true);
    expect(refused(path.join(home, 'code', 'repo', 'src', 'a.ts'), true)).toBe(false);
    expect(refused(path.join(home, 'code', 'repo-other', 'a.ts'), true)).toBe(true);
    expect(refused(path.join(base, 'annex', 'a'), true)).toBe(false);
    expect(refused(path.join(home, 'code', 'repo', '..', '..', '.aws', 'config'), true)).toBe(true);
  });

  it('matches a home reached through a symlink in both spellings', () => {
    const base = tmp();
    fs.mkdirSync(path.join(base, 'real-home'));
    fs.symlinkSync(path.join(base, 'real-home'), path.join(base, 'home-link'));
    const refused = homeGuardTest([path.join(base, 'home-link')], []);
    expect(refused(path.join(base, 'home-link', 'x'), true)).toBe(true);
    expect(refused(path.join(base, 'real-home', 'x'), true)).toBe(true);
  });

  it('resolves a relative path against the working directory', () => {
    const refused = homeGuardTest([process.cwd()], []);
    expect(refused('package.json', true)).toBe(true);
  });

  it('lets a read root be read and its metadata read, but refuses a write there', () => {
    const home = path.join(tmp(), 'ann');
    const refused = homeGuardTest([home], [], [path.join(home, '.nvm', 'node')]);
    expect(refused(path.join(home, '.nvm', 'node', 'bin', 'npx'), false)).toBe(false);
    expect(refused(path.join(home, '.nvm', 'node', 'bin', 'npx'), true)).toBe(true);
    expect(refused(path.join(home, '.purplemux', 'port'), false)).toBe(true);
  });

  it('refuses under each real home it is given', () => {
    const base = tmp();
    const refused = homeGuardTest([path.join(base, 'ann'), path.join(base, 'agent')], []);
    expect(refused(path.join(base, 'ann', 'x'), false)).toBe(true);
    expect(refused(path.join(base, 'agent', '.claude', 'x'), false)).toBe(true);
    expect(refused(path.join(base, 'bob', 'x'), true)).toBe(false);
  });
});

describe('realHomesAt and scrubEnv', () => {
  const PASSWD = 'pmuxagent:x:4242:4242::/srv/pmuxagent:/bin/sh\n';

  it('names the start HOME, the passwd home and the agent user\'s home, each once', () => {
    expect(realHomesAt({}, '/home/ann', '/home/ann', () => PASSWD)).toEqual(['/home/ann']);
    expect(realHomesAt({}, '/tmp/other-home', '/home/ann', () => PASSWD)).toEqual(['/tmp/other-home', '/home/ann']);
    expect(realHomesAt({ PMUX_AGENT_USER: ' pmuxagent ' }, '/home/ann', '/home/ann', () => PASSWD)).toEqual(['/home/ann', '/srv/pmuxagent']);
  });

  it('adds no agent home when passwd names no such user or cannot be read', () => {
    expect(realHomesAt({ PMUX_AGENT_USER: 'nobody-s5e' }, '/home/ann', '/home/ann', () => PASSWD)).toEqual(['/home/ann']);
    expect(realHomesAt({ PMUX_AGENT_USER: 'pmuxagent' }, '/home/ann', '/home/ann', () => null)).toEqual(['/home/ann']);
  });

  it('removes each named variable, and puts back only those that were set', () => {
    const env: Record<string, string | undefined> = { PMUX_TOKEN: 'invented-token', TMUX: '/tmp/s,1,0', KEEP: 'x' };
    const restore = scrubEnv(env, ['PMUX_TOKEN', 'TMUX', 'PORT']);
    expect(env).toEqual({ KEEP: 'x' });
    restore();
    // Strict: a name that was not set must not come back as a key, even one whose value is undefined.
    expect(env).toStrictEqual({ PMUX_TOKEN: 'invented-token', TMUX: '/tmp/s,1,0', KEEP: 'x' });
  });
});

describe('homeGuardFailure', () => {
  it('passes no refusal, and names the count, the home and the first five distinct calls of any other', () => {
    expect(homeGuardFailure([], '/home/ann', 'this test')).toBeNull();
    const found = [1, 2, 3, 4, 5, 6, 6].map((n) => ({ call: 'readFileSync', path: `/home/ann/.purplemux/f${n}` }));
    const failure = homeGuardFailure(found, '/home/ann', 'this test');
    expect(failure).toMatch(/^this test called fs 7 time\(s\) on a path under the real home \/home\/ann\. The guard refused each call\./);
    expect(failure).toContain('First: fs.readFileSync /home/ann/.purplemux/f1; ');
    expect(failure).toContain('/f5');
    expect(failure).not.toContain('/f6');
  });
});

describe('executableRoots and openWrites', () => {
  it('reads each absolute PATH folder and the node install prefix; a relative or empty PATH part is dropped', () => {
    const roots = executableRoots(['/opt/ann/bin', '', 'node_modules/.bin', '/usr/bin', '/opt/ann/bin'].join(path.delimiter), '/no/such/prefix/bin/node');
    expect(roots).toEqual(['/opt/ann/bin', '/usr/bin', '/no/such/prefix']);
    expect(executableRoots(undefined, '/no/such/prefix/bin/node')).toEqual(['/no/such/prefix']);
  });

  it('counts an open as a write by its flags', () => {
    expect([undefined, 'r', 'rs', fs.constants.O_RDONLY].map(openWrites)).toEqual([false, false, false, false]);
    expect(['w', 'a', 'r+', 'wx', fs.constants.O_WRONLY, fs.constants.O_RDONLY | fs.constants.O_CREAT].map(openWrites)).toEqual([true, true, true, true, true, true]);
  });
});

describe('installHomeGuard', () => {
  const fakeFs = () => {
    const calls: string[] = [];
    const sync = (name: string) => (...args: unknown[]) => { calls.push(`${name} ${String(args[0])}`); return 'done'; };
    const target: Record<string, unknown> = {
      readFileSync: sync('readFileSync'), renameSync: sync('renameSync'), existsSync: sync('existsSync'),
      realpathSync: Object.assign(sync('realpathSync'), { native: sync('realpathSync.native') }),
      readFile: (...args: unknown[]) => { calls.push('readFile'); (args.at(-1) as (e: null, v: string) => void)(null, 'done'); },
    };
    const promises: Record<string, unknown> = { readFile: async (p: unknown) => { calls.push(`promises.readFile ${String(p)}`); return 'done'; } };
    return { target, promises, calls };
  };
  const refused = (p: string) => p.startsWith('/live/');

  it('passes an allowed path and a descriptor through, and refuses a Buffer or a file: URL under the home', async () => {
    const { target, promises, calls } = fakeFs();
    const seen: IHomeGuardViolation[] = [];
    installHomeGuard(target, promises, refused, (v) => seen.push(v));
    const readFileSync = target.readFileSync as (p: unknown) => string;
    expect(readFileSync('/scratch/a')).toBe('done');
    expect(readFileSync(7)).toBe('done');
    expect(() => readFileSync(Buffer.from('/live/a'))).toThrow(/EACCES/);
    expect(() => readFileSync(pathToFileURL('/live/b'))).toThrow(/EACCES/);
    await expect((promises.readFile as (p: string) => Promise<string>)('/live/c')).rejects.toMatchObject({ code: 'EACCES' });
    expect(calls).toEqual(['readFileSync /scratch/a', 'readFileSync 7']);
    expect(seen.map((v) => v.path)).toEqual(['/live/a', '/live/b', '/live/c']);
  });

  it('checks both paths of a two-path call, and counts a read-only open as a read', () => {
    const { target, calls } = fakeFs();
    target.openSync = (...args: unknown[]) => { calls.push(`openSync ${String(args[0])} ${String(args[1])}`); return 9; };
    const writes: boolean[] = [];
    installHomeGuard(target, {}, (p, write) => { writes.push(write); return p.startsWith('/live/') && (write || p.endsWith('.w')); }, () => {});
    expect(() => (target.renameSync as (a: string, b: string) => void)('/scratch/a', '/live/b')).toThrow(/EACCES/);
    expect(() => (target.renameSync as (a: string, b: string) => void)('/live/a.w', '/scratch/b')).toThrow(/EACCES/);
    expect((target.openSync as (p: string, f?: string) => number)('/live/r', 'r')).toBe(9);
    expect(() => (target.openSync as (p: string, f?: string) => number)('/live/r', 'w')).toThrow(/EACCES/);
    expect(calls).toEqual(['openSync /live/r r']);
    expect(writes).toEqual([true, true, true, false, true]);
  });

  it('reads the source of a copy and the target of a symlink, and writes their destination and the link', () => {
    const calls: string[] = [];
    const target: Record<string, unknown> = {
      copyFileSync: (a: string, b: string) => { calls.push(`copyFileSync ${a} ${b}`); },
      cpSync: (a: string, b: string) => { calls.push(`cpSync ${a} ${b}`); },
      symlinkSync: (a: string, b: string) => { calls.push(`symlinkSync ${a} ${b}`); },
      linkSync: (a: string, b: string) => { calls.push(`linkSync ${a} ${b}`); },
    };
    const asked: Array<[string, boolean]> = [];
    // `/ro/` is a read root: a read passes, a write is refused.
    installHomeGuard(target, {}, (p, write) => { asked.push([p, write]); return p.startsWith('/ro/') && write; }, () => {});
    const two = (name: string) => target[name] as (a: string, b: string) => void;
    two('copyFileSync')('/ro/fixture.jsonl', '/scratch/copy.jsonl');
    two('cpSync')('/ro/dir', '/scratch/dir');
    expect(() => two('copyFileSync')('/scratch/a', '/ro/a')).toThrow(/EACCES/);
    two('symlinkSync')('/ro/a.txt', '/scratch/link');
    two('symlinkSync')('a.txt', '/scratch/sub/link');
    expect(() => two('symlinkSync')('/scratch/a.txt', '/ro/link')).toThrow(/EACCES/);
    expect(() => two('linkSync')('/ro/a.txt', '/scratch/hard')).toThrow(/EACCES/);
    expect(calls).toEqual([
      'copyFileSync /ro/fixture.jsonl /scratch/copy.jsonl', 'cpSync /ro/dir /scratch/dir', 'symlinkSync /ro/a.txt /scratch/link',
      'symlinkSync a.txt /scratch/sub/link',
    ]);
    expect(asked).toContainEqual(['/scratch/sub/a.txt', false]);
    expect(asked).toContainEqual(['/ro/a', true]);
    expect(asked).toContainEqual(['/ro/link', true]);
  });

  it('reads a symlink target as the link resolves it: a relative one from the link\'s folder', () => {
    expect(symlinkPaths(['a.txt', '/scratch/sub/link'])).toEqual(['/scratch/sub/a.txt', '/scratch/sub/link']);
    expect(symlinkPaths(['../up/b', '/scratch/sub/link'])).toEqual(['/scratch/up/b', '/scratch/sub/link']);
    expect(symlinkPaths(['/abs/c', '/scratch/link'])).toEqual(['/abs/c', '/scratch/link']);
    expect(symlinkPaths(['d', 7])).toEqual(['d', null]);
  });

  it('guards realpathSync.native as its own call, and copies no other property of the original', () => {
    const { target, calls } = fakeFs();
    const original = target.realpathSync as { native: unknown; extra?: unknown };
    original.extra = 'unguarded';
    const seen: IHomeGuardViolation[] = [];
    installHomeGuard(target, {}, refused, (v) => seen.push(v));
    const wrapped = target.realpathSync as { native: (p: string) => string; extra?: unknown };
    expect(wrapped.native).not.toBe(original.native);
    expect(wrapped.extra).toBeUndefined();
    expect(wrapped.native('/scratch/x')).toBe('done');
    expect(() => wrapped.native('/live/x')).toThrow(/EACCES/);
    expect(calls).toEqual(['realpathSync.native /scratch/x']);
    expect(seen).toEqual([{ call: 'realpathSync.native', path: '/live/x' }]);
  });

  it('reads a glob\'s patterns against its cwd, and its cwd', () => {
    expect(globPaths(['/a/*.json'])).toEqual(['/a/*.json']);
    expect(globPaths([['x/*', '/b/*'], { cwd: '/c' }])).toEqual(['/c', '/c/x/*', '/b/*']);
    expect(globPaths(['*', { cwd: pathToFileURL('/d') }])).toEqual(['/d', '/d/*']);
    expect(globPaths(['*', () => {}])).toEqual(['*']);
  });

  it('answers a callback glob with the error, and lets glob, globSync and openAsBlob read a read root', async () => {
    const calls: string[] = [];
    const target: Record<string, unknown> = {
      globSync: (p: unknown) => { calls.push(`globSync ${String(p)}`); return []; },
      glob: (p: unknown, cb: (e: null, v: string[]) => void) => { calls.push(`glob ${String(p)}`); cb(null, []); },
      openAsBlob: async (p: unknown) => { calls.push(`openAsBlob ${String(p)}`); return 'blob'; },
    };
    // `/live/` is a real home; `/root-ro/` is a read root: a read passes there, a write is refused.
    installHomeGuard(target, {}, (p, write) => p.startsWith('/live/') || (p.startsWith('/root-ro/') && write), () => {});
    expect((target.globSync as (p: string) => string[])('/root-ro/*.json')).toEqual([]);
    await expect((target.openAsBlob as (p: string) => Promise<string>)('/root-ro/a')).resolves.toBe('blob');
    const answer = await new Promise<unknown>((resolve) => {
      (target.glob as (p: string, cb: (e: unknown) => void) => void)('/root-ro/*', () => resolve('read'));
    });
    expect(answer).toBe('read');
    const refusal = await new Promise<unknown>((resolve) => {
      (target.glob as (p: string, cb: (e: unknown) => void) => void)('/live/*', (e) => resolve(e));
    });
    expect(refusal).toMatchObject({ code: 'EACCES', syscall: 'glob', path: '/live/*' });
    expect(calls).toEqual(['globSync /root-ro/*.json', 'openAsBlob /root-ro/a', 'glob /root-ro/*']);
  });

  it('wraps once, and its undo puts every original back', () => {
    const { target, promises } = fakeFs();
    const original = target.readFileSync;
    const seen: IHomeGuardViolation[] = [];
    const undo = installHomeGuard(target, promises, refused, (v) => seen.push(v));
    const wrapped = target.readFileSync;
    installHomeGuard(target, promises, refused, (v) => seen.push(v));
    expect(target.readFileSync).toBe(wrapped);
    expect(() => (target.readFileSync as (p: string) => string)('/live/a')).toThrow();
    expect(seen).toHaveLength(1);
    undo();
    expect(target.readFileSync).toBe(original);
  });

  it('refuses a callback call with no callback by throwing', () => {
    const { target } = fakeFs();
    installHomeGuard(target, {}, refused, () => {});
    expect(() => (target.readFile as (p: string) => void)('/live/a')).toThrow(/EACCES/);
  });

  it('reads a string, a Buffer or another typed array, and a file: URL as paths, and nothing else', () => {
    expect(argPath('/a')).toBe('/a');
    expect(argPath(Buffer.from('/b'))).toBe('/b');
    expect(argPath(new TextEncoder().encode('/live/u8'))).toBe('/live/u8');
    const bytes = new TextEncoder().encode('xx/live/view');
    expect(argPath(new DataView(bytes.buffer, 2))).toBe('/live/view');
    expect(argPath(pathToFileURL('/c'))).toBe('/c');
    expect(argPath(new URL('https://example.invalid/d'))).toBeNull();
    expect(argPath(3)).toBeNull();
  });
});
