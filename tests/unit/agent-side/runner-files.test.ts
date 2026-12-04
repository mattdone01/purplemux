import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { MAX_CHUNK_BYTES } from '@/lib/agent-side/protocol';
import { startRunner } from '@/lib/agent-side/runner';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import { RUNNER_TIMINGS } from '@/lib/agent-side/runner-side';
import { AGENT_FILE_TOO_LARGE, AGENT_LIST_MAX_ENTRIES, AGENT_LIST_TOO_LARGE, type IAgentFiles, type IAgentSide } from '@/lib/agent-side/types';
import { MAX_FILE_BYTES } from '@/lib/agent-side/file-grammar';
import { PATH_CONFINEMENT_CODE } from '@/lib/confine';

// The agent file calls through a real runner (S5c-2; design §2.3, §R3-5): a server and a runner in this process, over
// an abstract unix socket, on the local side's files. Each call answers as the local side answers: the same value,
// or the same error code. The runner-side lies are in runner-fake.test.ts.

const UID = process.getuid?.() ?? 0;
const noLog = () => {};
let pidSeq = 60_000;
const stubCred = () => ({ pid: (pidSeq += 1), uid: UID, gid: 0 });

let n = 0;
const cleanups: Array<() => unknown> = [];
let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-s5c2-')));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const waitFor = async (check: () => boolean, ms = 5_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** The runner side's files, with a runner connected on the local side. */
const runnerFiles = async (side: IAgentSide = LOCAL_AGENT_SIDE): Promise<{ files: IAgentFiles; server: IRunnerServer }> => {
  n += 1;
  const socketPath = `\0pmux-s5c2-test-${process.pid}-${n}`;
  const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: stubCred, log: noLog, timings: RUNNER_TIMINGS });
  await server.listening;
  cleanups.push(() => server.close());
  const handle = startRunner({ socketPath, log: noLog, side, retryMs: 20 });
  cleanups.push(() => handle.stop());
  await waitFor(() => server.side.live !== null);
  return { files: server.side.files, server };
};

const LOCAL = LOCAL_AGENT_SIDE.files;
const codeOf = (call: Promise<unknown>): Promise<unknown> => call.then(() => 'ok', (error: NodeJS.ErrnoException) => error.code);

describe.skipIf(process.platform !== 'linux')('agent files through the runner', () => {
  it('write, read, stat and list answer as the local side does', async () => {
    const { files } = await runnerFiles();
    const file = path.join(dir, 'a.txt');
    await files.write(file, 'héllo', { mode: 0o640 });
    expect(await files.read(file)).toBe('héllo');
    expect(await files.read(file)).toBe(await LOCAL.read(file));
    expect(await files.stat(file)).toEqual(await LOCAL.stat(file));
    expect((await files.stat(file)).mode).toBe(0o640);
    await files.mkdir(path.join(dir, 'sub'));
    await files.symlink('a.txt', path.join(dir, 'link'));
    const sorted = (entries: Array<{ name: string }>) => [...entries].sort((x, y) => x.name.localeCompare(y.name));
    expect(sorted(await files.list(dir))).toEqual([
      { name: 'a.txt', kind: 'file' }, { name: 'link', kind: 'symlink' }, { name: 'sub', kind: 'dir' },
    ]);
    expect(sorted(await files.list(dir))).toEqual(sorted(await LOCAL.list(dir)));
  });

  it('a stat follows a link unless told not to', async () => {
    const { files } = await runnerFiles();
    fs.writeFileSync(path.join(dir, 'target'), 'x');
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'));
    expect((await files.stat(path.join(dir, 'link'))).kind).toBe('file');
    expect((await files.stat(path.join(dir, 'link'), { follow: false })).kind).toBe('symlink');
    expect(await files.stat(path.join(dir, 'link'), { follow: false })).toEqual(await LOCAL.stat(path.join(dir, 'link'), { follow: false }));
  });

  it('realpath answers as the local side does: links followed, and the errno of a path it cannot resolve (S5b2-2d part 5)', async () => {
    const { files, server } = await runnerFiles();
    fs.mkdirSync(path.join(dir, 'real', 'deep'), { recursive: true });
    fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'link'));
    fs.symlinkSync('loop', path.join(dir, 'loop'));
    fs.writeFileSync(path.join(dir, 'file'), 'x');
    expect(await files.realpath(path.join(dir, 'link', 'deep'))).toBe(path.join(dir, 'real', 'deep'));
    expect(await files.realpath(path.join(dir, 'link', 'deep'))).toBe(await LOCAL.realpath(path.join(dir, 'link', 'deep')));
    expect(await files.realpath(dir)).toBe(dir);
    for (const [name, target, code] of [
      ['absent', path.join(dir, 'gone'), 'ENOENT'],
      ['a loop', path.join(dir, 'loop'), 'ELOOP'],
      ['a file as a folder', path.join(dir, 'file', 'x'), 'ENOTDIR'],
    ] as const) {
      expect(await codeOf(files.realpath(target)), name).toBe(code);
      expect(await codeOf(LOCAL.realpath(target)), name).toBe(code);
    }
    expect(server.side.live).not.toBeNull();
  });

  it('a write of 3 MiB crosses the 1 MiB frame in chunks, to the byte; a Buffer stays bytes', async () => {
    const { files } = await runnerFiles();
    const data = Buffer.alloc(3 * 1024 * 1024 + 7);
    for (let i = 0; i < data.length; i += 1) data[i] = (i * 31) & 0xff;
    const file = path.join(dir, 'big.bin');
    await files.write(file, data);
    expect(fs.readFileSync(file).equals(data)).toBe(true);
    // An empty write sends no chunk and still runs.
    await files.write(path.join(dir, 'empty'), '');
    expect(fs.readFileSync(path.join(dir, 'empty'), 'utf-8')).toBe('');
    // A chunk boundary inside a character: the bytes join before the decode.
    const text = 'é'.repeat(MAX_CHUNK_BYTES);
    await files.write(path.join(dir, 'text'), text);
    expect(await files.read(path.join(dir, 'text'))).toBe(text);
  });

  it('atomic and exclusive writes keep their rules', async () => {
    const { files } = await runnerFiles();
    const file = path.join(dir, 'f');
    await files.write(file, 'one', { exclusive: true });
    expect(await codeOf(files.write(file, 'two', { exclusive: true }))).toBe('EEXIST');
    expect(await codeOf(files.write(file, 'two', { exclusive: true }))).toBe(await codeOf(LOCAL.write(file, 'two', { exclusive: true })));
    await files.write(file, 'three', { atomic: true, mode: 0o600 });
    expect(fs.readFileSync(file, 'utf-8')).toBe('three');
    expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
    // No temporary is left beside the target.
    expect(fs.readdirSync(dir)).toEqual(['f']);
  });

  it('a read past its bound refuses agent-file-too-large; a missing file is ENOENT, as on the local side', async () => {
    const { files } = await runnerFiles();
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, '12345');
    expect(await files.read(file, { maxBytes: 5 })).toBe('12345');
    expect(await codeOf(files.read(file, { maxBytes: 4 }))).toBe(AGENT_FILE_TOO_LARGE);
    for (const call of [
      (f: IAgentFiles) => f.read(path.join(dir, 'none')),
      (f: IAgentFiles) => f.stat(path.join(dir, 'none')),
      (f: IAgentFiles) => f.list(path.join(dir, 'none')),
      (f: IAgentFiles) => f.rm(path.join(dir, 'none')),
      (f: IAgentFiles) => f.rename(path.join(dir, 'none'), path.join(dir, 'b')),
      (f: IAgentFiles) => f.chmod(path.join(dir, 'none'), 0o600),
      (f: IAgentFiles) => f.mkdir(path.join(dir, 'none', 'deeper')),
    ]) {
      const [viaRunner, local] = [await codeOf(call(files)), await codeOf(call(LOCAL))];
      expect(viaRunner).toBe('ENOENT');
      expect(viaRunner).toBe(local);
    }
  });

  it('a bad byte in a read decodes as U+FFFD on both sides', async () => {
    const { files } = await runnerFiles();
    const file = path.join(dir, 'bad');
    fs.writeFileSync(file, Buffer.from([0x61, 0xff, 0xfe, 0x62]));
    expect(await files.read(file, { maxBytes: 4 })).toBe(await LOCAL.read(file, { maxBytes: 4 }));
  });

  it('rm: a file, a folder only with recursive, force on a missing path, dir for an empty folder', async () => {
    const { files } = await runnerFiles();
    fs.mkdirSync(path.join(dir, 'tree', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tree', 'deep', 'f'), 'x');
    fs.mkdirSync(path.join(dir, 'empty'));
    fs.writeFileSync(path.join(dir, 'file'), 'x');
    await files.rm(path.join(dir, 'file'));
    expect(fs.existsSync(path.join(dir, 'file'))).toBe(false);
    expect(await codeOf(files.rm(path.join(dir, 'tree')))).toBe(await codeOf(LOCAL.rm(path.join(dir, 'tree'))));
    await files.rm(path.join(dir, 'tree'), { recursive: true });
    expect(fs.existsSync(path.join(dir, 'tree'))).toBe(false);
    await files.rm(path.join(dir, 'gone'), { force: true });
    await files.rm(path.join(dir, 'gone'), { dir: true, force: true });
    await files.rm(path.join(dir, 'empty'), { dir: true });
    expect(fs.existsSync(path.join(dir, 'empty'))).toBe(false);
  });

  it('mkdir, rename and chmod reach the disk', async () => {
    const { files } = await runnerFiles();
    await files.mkdir(path.join(dir, 'a', 'b'), { recursive: true, mode: 0o700 });
    expect(fs.statSync(path.join(dir, 'a', 'b')).isDirectory()).toBe(true);
    fs.writeFileSync(path.join(dir, 'x'), 'x');
    await files.rename(path.join(dir, 'x'), path.join(dir, 'a', 'y'));
    expect(fs.readFileSync(path.join(dir, 'a', 'y'), 'utf-8')).toBe('x');
    await files.chmod(path.join(dir, 'a', 'y'), 0o604);
    expect(fs.statSync(path.join(dir, 'a', 'y')).mode & 0o7777).toBe(0o604);
  });

  it('createConfined writes inside a root, and refuses a path that a link leads out of the root (path-outside-root)', async () => {
    const { files } = await runnerFiles();
    const root = path.join(dir, 'root');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    await files.createConfined(path.join(root, 'ok'), 'yes', { roots: [root], mode: 0o600 });
    expect(fs.readFileSync(path.join(root, 'ok'), 'utf-8')).toBe('yes');
    expect(fs.statSync(path.join(root, 'ok')).mode & 0o7777).toBe(0o600);
    // A link inside the root that leads out: the real path decides.
    fs.symlinkSync(outside, path.join(root, 'out'));
    const escape = (f: IAgentFiles) => f.createConfined(path.join(root, 'out', 'f'), 'no', { roots: [root] });
    expect(await codeOf(escape(files))).toBe(PATH_CONFINEMENT_CODE);
    expect(await codeOf(escape(LOCAL))).toBe(PATH_CONFINEMENT_CODE);
    expect(fs.readdirSync(outside)).toEqual([]);
    // A file already there is never written through.
    expect(await codeOf(files.createConfined(path.join(root, 'ok'), 'again', { roots: [root] })))
      .toBe(await codeOf(LOCAL.createConfined(path.join(root, 'ok'), 'again', { roots: [root] })));
    expect(fs.readFileSync(path.join(root, 'ok'), 'utf-8')).toBe('yes');
  });

  /** The error a call ends with: its class, code and message. */
  const refusalOf = (call: Promise<unknown>): Promise<unknown> => call.then(
    () => 'ok',
    (error: NodeJS.ErrnoException) => ({ typeError: error instanceof TypeError, code: error.code, message: error.message }),
  );

  it('one grammar on both sides: each refusal is the same Error with code EINVAL, and none reaches the runner (r1 (3))', async () => {
    const { files, server } = await runnerFiles();
    const live = server.side.live;
    const big = Buffer.alloc(MAX_FILE_BYTES + 1);
    const refused: Array<[string, (f: IAgentFiles) => Promise<unknown>]> = [
      ['a relative path', (f) => f.read('relative/path')],
      ['a path with ..', (f) => f.write(`${dir}/../escape`, 'x')],
      ['a path that is not normal', (f) => f.list(`${dir}//double`)],
      ['a path with NUL', (f) => f.stat(`${dir}/nul\0`)],
      ['a rename target with ..', (f) => f.rename(path.join(dir, 'a'), `${dir}/../b`)],
      ['an empty link target', (f) => f.symlink('', path.join(dir, 'l'))],
      ['atomic and exclusive', (f) => f.write(path.join(dir, 'f'), 'x', { atomic: true, exclusive: true })],
      ['a write past 64 MiB', (f) => f.write(path.join(dir, 'f'), big)],
      ['a confined create past 64 MiB', (f) => f.createConfined(path.join(dir, 'f'), big, { roots: [dir] })],
      ['a read bound of 0', (f) => f.read(path.join(dir, 'f'), { maxBytes: 0 })],
      ['a read bound past 64 MiB', (f) => f.read(path.join(dir, 'f'), { maxBytes: MAX_FILE_BYTES + 1 })],
      ['a mode past 0o7777', (f) => f.chmod(path.join(dir, 'f'), 0o10000)],
      ['a mkdir mode past 0o7777', (f) => f.mkdir(path.join(dir, 'd'), { mode: 0o10000 })],
      ['a relative confinement root', (f) => f.createConfined(path.join(dir, 'f'), 'x', { roots: ['relative'] })],
      ['no confinement root', (f) => f.createConfined(path.join(dir, 'f'), 'x', { roots: [] })],
      ['a relative denied folder', (f) => f.createConfined(path.join(dir, 'f'), 'x', { roots: [dir], denied: ['x'] })],
      ['a realpath of a relative path', (f) => f.realpath('relative/path')],
      ['a realpath of a path with ..', (f) => f.realpath(`${dir}/../escape`)],
      ['a realpath of a path with NUL', (f) => f.realpath(`${dir}/nul\0`)],
    ];
    for (const [name, call] of refused) {
      const [viaRunner, local] = [await refusalOf(call(files)), await refusalOf(call(LOCAL))];
      expect(viaRunner, name).toMatchObject({ typeError: false, code: 'EINVAL' });
      expect(viaRunner, name).toEqual(local);
    }
    expect(server.side.live).toBe(live);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(fs.existsSync(path.join(path.dirname(dir), 'escape'))).toBe(false);
  });

  it('true answers keep the runner: a time before 1970, and two names that decode alike (r1 (1))', async () => {
    const { files, server } = await runnerFiles();
    const live = server.side.live;
    const old = path.join(dir, 'old');
    fs.writeFileSync(old, 'x');
    fs.utimesSync(old, new Date('1960-01-01T00:00:00Z'), new Date('1960-01-01T00:00:00Z'));
    expect((await files.stat(old)).mtimeMs).toBeLessThan(0);
    expect(await files.stat(old)).toEqual(await LOCAL.stat(old));
    // Two names that are not UTF-8: both decode to "a\uFFFD", on both sides.
    const bytesDir = Buffer.from(dir);
    for (const tail of [0xff, 0xfe]) fs.writeFileSync(Buffer.concat([bytesDir, Buffer.from([0x2f, 0x61, tail])]), 'x');
    const names = (entries: Array<{ name: string }>) => entries.map((entry) => entry.name).sort();
    expect(names(await files.list(dir))).toEqual(['a\uFFFD', 'a\uFFFD', 'old']);
    expect(names(await files.list(dir))).toEqual(names(await LOCAL.list(dir)));
    expect(server.side.live).toBe(live);
  });

  it('a list larger than one frame: 4,200 names of 246 characters, as on the local side (r1 (2))', async () => {
    const { files } = await runnerFiles();
    for (let i = 0; i < 4_200; i += 1) fs.writeFileSync(path.join(dir, `${String(i).padStart(4, '0')}${'n'.repeat(242)}`), '');
    const sorted = (entries: Array<{ name: string }>) => [...entries].sort((x, y) => x.name.localeCompare(y.name));
    const viaRunner = await files.list(dir);
    expect(viaRunner).toHaveLength(4_200);
    expect(JSON.stringify(viaRunner).length).toBeGreaterThan(1024 * 1024);
    expect(sorted(viaRunner)).toEqual(sorted(await LOCAL.list(dir)));
  }, 30_000);

  it('a folder past the list cap refuses agent-list-too-large through the runner, and the runner stays', async () => {
    const many = Array.from({ length: AGENT_LIST_MAX_ENTRIES + 1 }, (_, i) => ({ name: `f${i}`, kind: 'file' as const }));
    const side: IAgentSide = { ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, list: async () => many } };
    const { files, server } = await runnerFiles(side);
    const live = server.side.live;
    expect(await codeOf(files.list(dir))).toBe(AGENT_LIST_TOO_LARGE);
    expect(server.side.live).toBe(live);
    // The local side refuses the same folder with the same code.
    const readdir = vi.spyOn(fsp, 'readdir').mockResolvedValueOnce(many as never);
    try {
      expect(await codeOf(LOCAL.list(dir))).toBe(AGENT_LIST_TOO_LARGE);
    } finally {
      readdir.mockRestore();
    }
    // At the cap exactly, the list arrives whole.
    side.files.list = async () => many.slice(0, AGENT_LIST_MAX_ENTRIES);
    expect(await files.list(dir)).toHaveLength(AGENT_LIST_MAX_ENTRIES);
  }, 60_000);

  it('the local cap at its exact edge: AGENT_LIST_MAX_ENTRIES entries arrive whole, on the local side and through the runner (r2 (3))', async () => {
    const dirent = (i: number) => ({ name: `f${i}`, isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false });
    const atCap = Array.from({ length: AGENT_LIST_MAX_ENTRIES }, (_, i) => dirent(i));
    const { files } = await runnerFiles();
    const readdir = fsp.readdir.bind(fsp);
    vi.spyOn(fsp, 'readdir').mockImplementation((async (target: fs.PathLike, options?: unknown) =>
      (String(target) === dir ? atCap : readdir(target, options as never))) as never);
    try {
      const local = await LOCAL.list(dir);
      expect(local).toHaveLength(AGENT_LIST_MAX_ENTRIES);
      expect(local.at(-1)).toEqual({ name: `f${AGENT_LIST_MAX_ENTRIES - 1}`, kind: 'file' });
      expect(await files.list(dir)).toEqual(local);
    } finally {
      vi.restoreAllMocks();
    }
  }, 60_000);

  it('a read at its bound of bytes that are not UTF-8 arrives whole: the * 3 bound at its lower edge (r1 (4))', async () => {
    const { files } = await runnerFiles();
    const file = path.join(dir, 'ff');
    fs.writeFileSync(file, Buffer.alloc(1_000, 0xff));
    const text = await files.read(file, { maxBytes: 1_000 });
    expect(text).toBe('\uFFFD'.repeat(1_000));
    expect(text).toBe(await LOCAL.read(file, { maxBytes: 1_000 }));
  });

  it('many calls at once all finish, each with its own answer', async () => {
    const { files } = await runnerFiles();
    const names = Array.from({ length: 100 }, (_, i) => `f${i}`);
    await Promise.all(names.map((name) => files.write(path.join(dir, name), name.repeat(1000))));
    const texts = await Promise.all(names.map((name) => files.read(path.join(dir, name))));
    expect(texts).toEqual(names.map((name) => name.repeat(1000)));
  });
});
