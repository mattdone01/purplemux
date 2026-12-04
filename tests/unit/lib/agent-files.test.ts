import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side';

// S5b1: the agent side's file calls (design §2.3: read, write (atomic, with mode), stat, list, rm, mkdir, symlink;
// plus rename and chmod, which the agent-home writers use). The local side is fs; a runner answers the same calls.

const files = LOCAL_AGENT_SIDE.files;
let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-files-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const modeOf = async (file: string) => (await fs.stat(file)).mode & 0o777;

describe('LocalAgentSide.files: paths', () => {
  it.each([
    ['a relative path', 'relative/file'],
    ['a NUL byte', '/tmp/a\0b'],
    ['an empty path', ''],
  ])('refuses %s before any fs call', async (_why, bad) => {
    await expect(files.read(bad)).rejects.toThrow(/agent-side path/);
    await expect(files.write(bad, 'x')).rejects.toThrow(/agent-side path/);
    await expect(files.stat(bad)).rejects.toThrow(/agent-side path/);
    await expect(files.list(bad)).rejects.toThrow(/agent-side path/);
    await expect(files.rm(bad)).rejects.toThrow(/agent-side path/);
    await expect(files.mkdir(bad)).rejects.toThrow(/agent-side path/);
    await expect(files.symlink('/target', bad)).rejects.toThrow(/agent-side path/);
    await expect(files.rename(bad, path.join(dir, 'x'))).rejects.toThrow(/agent-side path/);
    await expect(files.rename(path.join(dir, 'x'), bad)).rejects.toThrow(/agent-side path/);
    await expect(files.chmod(bad, 0o600)).rejects.toThrow(/agent-side path/);
  });

  it('keeps a symlink target as given (a link may point anywhere; only the link path is checked)', async () => {
    await files.symlink('relative-target', path.join(dir, 'link'));
    expect(await fs.readlink(path.join(dir, 'link'))).toBe('relative-target');
  });
});

describe('LocalAgentSide.files: read and write', () => {
  it('writes and reads text', async () => {
    const file = path.join(dir, 'a.txt');
    await files.write(file, 'hello');
    expect(await files.read(file)).toBe('hello');
  });

  it('rejects a missing file with ENOENT, as fs does', async () => {
    await expect(files.read(path.join(dir, 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a plain write creates a new file with the mode and leaves an existing file\'s mode', async () => {
    const file = path.join(dir, 'plain');
    await files.write(file, 'one', { mode: 0o600 });
    expect(await modeOf(file)).toBe(0o600);
    await fs.chmod(file, 0o644);
    await files.write(file, 'two', { mode: 0o600 });
    expect([await fs.readFile(file, 'utf-8'), await modeOf(file)]).toEqual(['two', 0o644]);
  });

  it('an exclusive write refuses a file that exists', async () => {
    const file = path.join(dir, 'once');
    await files.write(file, 'first', { mode: 0o600, exclusive: true });
    await expect(files.write(file, 'second', { exclusive: true })).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(file, 'utf-8')).toBe('first');
  });

  it('an atomic write replaces the file whole, sets the mode on the new file and leaves no temporary', async () => {
    const file = path.join(dir, 'script.sh');
    await fs.writeFile(file, 'old', { mode: 0o644 });
    // 0o777: any umask but 000 strips a bit from a mode given only at create, so the chmod is what sets it.
    await files.write(file, '#!/bin/sh\n', { mode: 0o777, atomic: true });
    expect([await fs.readFile(file, 'utf-8'), await modeOf(file)]).toEqual(['#!/bin/sh\n', 0o777]);
    expect(await fs.readdir(dir)).toEqual(['script.sh']);
  });

  it('an atomic write that fails keeps the old file and removes its temporary', async () => {
    const file = path.join(dir, 'kept');
    await fs.writeFile(file, 'old');
    await fs.mkdir(path.join(dir, 'sub'));
    // A rename onto a non-empty directory fails after the temporary exists.
    const target = path.join(dir, 'sub');
    await fs.writeFile(path.join(target, 'inside'), 'x');
    await expect(files.write(target, 'new', { atomic: true })).rejects.toBeTruthy();
    expect((await fs.readdir(dir)).sort()).toEqual(['kept', 'sub']);
    expect(await fs.readFile(file, 'utf-8')).toBe('old');
  });

  it("an atomic write's temporary is a dot file of its own beside the target", async () => {
    const { atomicTemporaryOf } = await import('@/lib/agent-side/local-files');
    const a = atomicTemporaryOf(path.join(dir, 'event.json'));
    expect(path.dirname(a)).toBe(dir);
    expect(path.basename(a)).toMatch(new RegExp(`^\\.event\\.json\\.${process.pid}\\.[0-9a-f]{12}\\.tmp$`));
    expect(atomicTemporaryOf(path.join(dir, 'event.json'))).not.toBe(a);
  });

  it('refuses an exclusive atomic write (the two do not combine)', async () => {
    await expect(files.write(path.join(dir, 'x'), 'y', { atomic: true, exclusive: true })).rejects.toThrow(/exclusive/);
  });

  it('writes bytes', async () => {
    const file = path.join(dir, 'bytes');
    await files.write(file, Buffer.from([0xc3, 0xa9]));
    expect(await fs.readFile(file, 'utf-8')).toBe('é');
  });
});

describe('LocalAgentSide.files: stat and list', () => {
  it('states the kind, size, mode and mtime; a link is followed unless follow is false', async () => {
    const file = path.join(dir, 'f');
    await fs.writeFile(file, 'four', { mode: 0o640 });
    await fs.symlink(file, path.join(dir, 'l'));
    const st = await files.stat(file);
    expect(st).toMatchObject({ kind: 'file', size: 4, mode: 0o640 });
    expect(st.mtimeMs).toBeGreaterThan(0);
    expect((await files.stat(path.join(dir, 'l'))).kind).toBe('file');
    expect((await files.stat(path.join(dir, 'l'), { follow: false })).kind).toBe('symlink');
    expect((await files.stat(dir)).kind).toBe('dir');
    await expect(files.stat(path.join(dir, 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('lists names with their kinds, without following links', async () => {
    await fs.writeFile(path.join(dir, 'f'), '');
    await fs.mkdir(path.join(dir, 'd'));
    await fs.symlink(path.join(dir, 'd'), path.join(dir, 'l'));
    const entries = (await files.list(dir)).sort((a, b) => a.name.localeCompare(b.name));
    expect(entries).toEqual([{ name: 'd', kind: 'dir' }, { name: 'f', kind: 'file' }, { name: 'l', kind: 'symlink' }]);
    await expect(files.list(path.join(dir, 'none'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('LocalAgentSide.files: rm, mkdir, symlink, rename, chmod', () => {
  it('rm removes a file, refuses a missing one unless force, and removes a tree only when recursive', async () => {
    const file = path.join(dir, 'f');
    await fs.writeFile(file, '');
    await files.rm(file);
    await expect(files.rm(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await files.rm(file, { force: true });
    await fs.mkdir(path.join(dir, 't', 'u'), { recursive: true });
    await expect(files.rm(path.join(dir, 't'))).rejects.toBeTruthy();
    await files.rm(path.join(dir, 't'), { recursive: true });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('rm with dir removes only an empty directory (rmdir)', async () => {
    await fs.mkdir(path.join(dir, 'full'));
    await fs.writeFile(path.join(dir, 'full', 'x'), '');
    await fs.mkdir(path.join(dir, 'empty'));
    await expect(files.rm(path.join(dir, 'full'), { dir: true })).rejects.toMatchObject({ code: 'ENOTEMPTY' });
    await files.rm(path.join(dir, 'empty'), { dir: true });
    expect(await fs.readdir(dir)).toEqual(['full']);
  });

  it('mkdir makes parents when recursive, with the mode on a new directory', async () => {
    const deep = path.join(dir, 'a', 'b');
    await expect(files.mkdir(deep)).rejects.toMatchObject({ code: 'ENOENT' });
    await files.mkdir(deep, { recursive: true, mode: 0o700 });
    expect(await modeOf(deep)).toBe(0o700);
    await files.mkdir(deep, { recursive: true });
  });

  it('symlink makes a link, rename moves, chmod sets the mode', async () => {
    const file = path.join(dir, 'f');
    await fs.writeFile(file, 'x', { mode: 0o644 });
    await files.symlink(file, path.join(dir, 'l'));
    expect(await fs.readlink(path.join(dir, 'l'))).toBe(file);
    await files.rename(file, path.join(dir, 'g'));
    await files.chmod(path.join(dir, 'g'), 0o600);
    expect(await modeOf(path.join(dir, 'g'))).toBe(0o600);
    expect((await fs.readdir(dir)).sort()).toEqual(['g', 'l']);
  });
});
