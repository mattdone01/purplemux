import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import { AGENT_LIST_MAX_ENTRIES, AGENT_LIST_TOO_LARGE } from '@/lib/agent-side/types';
import { sharedMountTable } from '@/lib/mount-table';

// A folder's list where the listing names no entry type (later_list_dirent_fanout). Node's readdir with types then starts
// one lstat per entry at once, in one call; on a mount that hangs, one lane slot would hold many pool threads. The list
// takes the listing's types only on a file system the mount table names as local; elsewhere it reads the names, then one
// lstat at a time.

let scratch = '';
let dir = '';

beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-list-types-')));
  dir = path.join(scratch, 'd');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(dir, name), name);
  fs.symlinkSync(path.join(dir, 'a.txt'), path.join(dir, 'link'));
});

afterAll(() => {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  sharedMountTable().configure({});
});

const KINDS = [
  { name: 'a.txt', kind: 'file' },
  { name: 'b.txt', kind: 'file' },
  { name: 'link', kind: 'symlink' },
  { name: 'sub', kind: 'dir' },
];

const byName = <T extends { name: string }>(entries: T[]): T[] => [...entries].sort((a, b) => a.name.localeCompare(b.name));

/**
 * A listing that names no entry type, as sshfs's cached listing does (measured): readdir with types answers as Node does
 * then, with one lstat per entry, all at once. Every lstat waits a tick and counts what is in flight; `fail` can fail one.
 */
const unknownTypes = (fail?: (name: string) => string | null) => {
  const seen = { inFlight: 0, max: 0, names: [] as string[], lstats: [] as string[], typedReads: 0, atSettle: -1 };
  const realLstat = fsp.lstat.bind(fsp);
  const realReaddir = fsp.readdir.bind(fsp) as (target: fs.PathLike) => Promise<string[]>;
  vi.spyOn(fsp, 'lstat').mockImplementation((async (target: fs.PathLike) => {
    seen.inFlight += 1;
    seen.max = Math.max(seen.max, seen.inFlight);
    seen.lstats.push(path.basename(String(target)));
    try {
      await new Promise((resolve) => setTimeout(resolve, 2));
      const code = fail?.(path.basename(String(target)));
      if (code) throw Object.assign(new Error(`${code}: ${String(target)}`), { code });
      return await realLstat(target);
    } finally {
      seen.inFlight -= 1;
    }
  }) as never);
  vi.spyOn(fsp, 'readdir').mockImplementation((async (target: fs.PathLike, options?: { withFileTypes?: boolean }) => {
    const names = await realReaddir(target);
    seen.names = names;
    if (!options?.withFileTypes) return names;
    seen.typedReads += 1;
    // Node's getDirents for an entry of unknown type: an lstat for each, all started at once.
    const stats = await Promise.all(names.map((name) => fsp.lstat(path.join(String(target), name))));
    return names.map((name, i) => Object.assign(stats[i], { name }));
  }) as never);
  return seen;
};

describe('a list where the listing names no entry type', () => {
  it.each([['fuse.sshfs'], ['nfs4'], ['cifs'], [null]])('a mount of type %s: the names, then one lstat at a time, and each kind', async (fsType) => {
    const seen = unknownTypes();
    const entries = await LOCAL_AGENT_FILES.list(dir, { fsType });
    expect(byName(entries)).toEqual(KINDS);
    expect(seen.typedReads).toBe(0);
    expect(seen.max).toBe(1);
    expect(seen.lstats).toHaveLength(4);
  });

  it.each([['ext4'], ['tmpfs'], ['xfs']])('a local mount (%s): the listing\'s own types, with no lstat of its own', async (fsType) => {
    const lstat = vi.spyOn(fsp, 'lstat');
    expect(byName(await LOCAL_AGENT_FILES.list(dir, { fsType }))).toEqual(KINDS);
    expect(lstat).not.toHaveBeenCalled();
  });

  it('an entry gone between the names and its lstat is not listed', async () => {
    unknownTypes((name) => (name === 'b.txt' ? 'ENOENT' : null));
    expect(byName(await LOCAL_AGENT_FILES.list(dir, { fsType: 'fuse.sshfs' }))).toEqual(KINDS.filter((entry) => entry.name !== 'b.txt'));
  });

  it('an lstat that fails otherwise ends the list with nothing of it in flight, and no later entry is read', async () => {
    const seen = unknownTypes((name) => (name === 'b.txt' ? 'EACCES' : null));
    const list = LOCAL_AGENT_FILES.list(dir, { fsType: 'fuse.sshfs' });
    await expect(list.finally(() => (seen.atSettle = seen.inFlight))).rejects.toMatchObject({ code: 'EACCES' });
    expect(seen.atSettle).toBe(0);
    expect(seen.lstats).toEqual(seen.names.slice(0, seen.names.indexOf('b.txt') + 1));
  });

  it('a folder past the cap is refused from its names, before any lstat', async () => {
    const lstat = vi.spyOn(fsp, 'lstat');
    vi.spyOn(fsp, 'readdir').mockResolvedValueOnce(Array.from({ length: AGENT_LIST_MAX_ENTRIES + 1 }, (_, i) => `f${i}`) as never);
    await expect(LOCAL_AGENT_FILES.list(dir, { fsType: 'fuse.sshfs' })).rejects.toMatchObject({ code: AGENT_LIST_TOO_LARGE });
    expect(lstat).not.toHaveBeenCalled();
  });
});

describe('a list with no type given asks the process\'s mount table', () => {
  it('a table that cannot be read: the names, then one lstat at a time', async () => {
    sharedMountTable().configure({ read: () => { throw Object.assign(new Error('no table'), { code: 'EACCES' }); } });
    const seen = unknownTypes();
    expect(byName(await LOCAL_AGENT_FILES.list(dir))).toEqual(KINDS);
    expect(seen.typedReads).toBe(0);
    expect(seen.max).toBe(1);
  });

  it('a table that names the folder\'s mount fuse.sshfs: the names, then one lstat at a time', async () => {
    sharedMountTable().configure({ mounts: ['/', scratch], type: 'fuse.sshfs' });
    const seen = unknownTypes();
    expect(byName(await LOCAL_AGENT_FILES.list(dir))).toEqual(KINDS);
    expect(seen.typedReads).toBe(0);
    expect(seen.max).toBe(1);
  });

  it('a table that names it ext4: the listing\'s types (here the fake fans out, as Node does for a type it is not told)', async () => {
    sharedMountTable().configure({ mounts: ['/', scratch], type: 'ext4' });
    const seen = unknownTypes();
    expect(byName(await LOCAL_AGENT_FILES.list(dir))).toEqual(KINDS);
    expect(seen.typedReads).toBe(1);
    expect(seen.max).toBe(4);
  });
});

const SFTP_SERVER = '/usr/lib/openssh/sftp-server';
const onPath = (name: string): boolean => spawnSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' }).status === 0;

/** Why this host cannot mount the sshfs stand-in, or null. */
const noFuse = ((): string | null => {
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

describe.skipIf(noFuse !== null)(`a list on sshfs, whose cached listing names no type (real kernel)${noFuse ? `: skipped, ${noFuse}` : ''}`, () => {
  let mnt = '';
  let sftp: ChildProcess | null = null;
  let sshfs: ChildProcess | null = null;

  beforeAll(async () => {
    const src = path.join(scratch, 'sshfs-src');
    mnt = path.join(scratch, 'sshfs-mnt');
    fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
    fs.mkdirSync(mnt);
    for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(src, name), name);
    fs.symlinkSync('a.txt', path.join(src, 'link'));
    sftp = spawn(SFTP_SERVER, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    sshfs = spawn('sshfs', ['-f', '-o', 'passive', `:${src}`, mnt], { stdio: [sftp.stdout!, sftp.stdin!, 'ignore'] });
    for (let i = 0; i < 100 && spawnSync('mountpoint', ['-q', mnt]).status !== 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(spawnSync('mountpoint', ['-q', mnt]).status).toBe(0);
  });

  afterAll(() => {
    try { sshfs?.kill('SIGKILL'); } catch { /* gone */ }
    try { sftp?.kill('SIGKILL'); } catch { /* gone */ }
    if (mnt) spawnSync('fusermount3', ['-uz', mnt]);
  });

  it('the kernel\'s table names the mount, and each listing, the cached one too, is names, then one lstat at a time', async () => {
    expect(sharedMountTable().typeOf(mnt)).toBe('fuse.sshfs');
    for (let round = 0; round < 2; round += 1) {
      const seen = unknownTypes();
      expect(byName(await LOCAL_AGENT_FILES.list(mnt))).toEqual(KINDS);
      expect(seen.typedReads).toBe(0);
      expect(seen.max).toBe(1);
      vi.restoreAllMocks();
    }
  }, 20_000);
});
