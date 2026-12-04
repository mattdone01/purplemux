import { describe, expect, it } from 'vitest';
import { decodeMountField, LISTS_ENTRY_TYPES, longestMount, MountTable, parseMounts, sharedMountTable } from '@/lib/mount-table';

// Which mount a path is on (later_runner_hung_fs, lead rulings 3 and 4): one owner for the pulse's breaker and the
// runner's lanes. The table is the kernel's text; a field with a space, a tab, a newline or a backslash is escaped.

const TABLE = [
  'sysfs /sys sysfs rw,nosuid 0 0',
  '/dev/nvme0n1p2 / ext4 rw,relatime 0 0',
  'far:/data /mnt/far fuse.sshfs rw,nosuid 0 0',
  'far:/x /mnt/with\\040space fuse.sshfs rw 0 0',
  'far:/y /mnt/tab\\011and\\012line\\134slash fuse.sshfs rw 0 0',
  '',
].join('\n');

describe('the mount table text', () => {
  it('decodes the four escapes the kernel writes (\\040 space, \\011 tab, \\012 newline, \\134 backslash)', () => {
    expect(decodeMountField('/mnt/with\\040space')).toBe('/mnt/with space');
    expect(decodeMountField('/mnt/tab\\011and\\012line\\134slash')).toBe('/mnt/tab\tand\nline\\slash');
    // Not three octal digits: left as written.
    expect(decodeMountField('/mnt/a\\08b\\9')).toBe('/mnt/a\\08b\\9');
    expect(parseMounts(TABLE).map((mount) => mount.point)).toEqual(['/sys', '/', '/mnt/far', '/mnt/with space', '/mnt/tab\tand\nline\\slash']);
  });

  it('keeps each line\'s type, and skips a line with no point or no type', () => {
    expect(parseMounts('a /x ext4 rw 0 0\nonlyone\nb /y\n')).toEqual([{ point: '/x', type: 'ext4' }]);
  });

  it('a path is on the longest mount point that holds it; `/` holds every path; a sibling with the same prefix does not', () => {
    const points = ['/', '/mnt/far', '/mnt/far/deep', '/mnt/with space'];
    expect(longestMount(points, '/mnt/far/a/b')).toBe('/mnt/far');
    expect(longestMount(points, '/mnt/far')).toBe('/mnt/far');
    expect(longestMount(points, '/mnt/far/deep/x')).toBe('/mnt/far/deep');
    expect(longestMount(points, '/mnt/farther/x')).toBe('/');
    expect(longestMount(points, '/mnt/with space/f')).toBe('/mnt/with space');
    expect(longestMount(points, '/mnt/far/../other')).toBe('/');
    expect(longestMount(['/mnt/far'], '/home/x')).toBeNull();
  });
});

describe('the MountTable', () => {
  it('reads once per TTL, and again after it', () => {
    let reads = 0;
    let now = 1_000;
    let text = TABLE;
    const table = new MountTable({ ttlMs: 60_000, now: () => now, read: () => (reads += 1, text) });
    expect(table.mountOf('/mnt/far/a')).toBe('/mnt/far');
    expect(table.mountOf('/mnt/with space/b')).toBe('/mnt/with space');
    expect(reads).toBe(1);
    text = '/dev/x / ext4 rw 0 0\n';
    now += 59_999;
    expect(table.mountOf('/mnt/far/a')).toBe('/mnt/far');
    now += 1;
    expect(table.mountOf('/mnt/far/a')).toBe('/');
    expect(reads).toBe(2);
  });

  it('a table that cannot be read: the last list stays, the failure is named once, and a read that works clears it', () => {
    const errors: string[] = [];
    let now = 0;
    let fail: Error | null = null;
    const table = new MountTable({
      ttlMs: 10,
      now: () => now,
      read: () => {
        if (fail) throw fail;
        return TABLE;
      },
      onError: (code) => errors.push(code),
    });
    expect(table.mountOf('/mnt/far/a')).toBe('/mnt/far');
    expect(table.error).toBeNull();
    fail = Object.assign(new Error('gone'), { code: 'EACCES' });
    now += 10;
    expect(table.mountOf('/mnt/far/a')).toBe('/mnt/far');
    now += 10;
    table.list();
    expect(errors).toEqual(['EACCES']);
    expect(table.error).toBe('EACCES');
    fail = null;
    now += 10;
    table.list();
    expect(table.error).toBeNull();
    fail = new Error('no code');
    now += 10;
    table.list();
    expect(errors).toEqual(['EACCES', 'unreadable']);
  });

  it('a first read that fails gives no mount, so the caller\'s fallback lane', () => {
    const table = new MountTable({ ttlMs: 10, read: () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
    expect(table.mountOf('/mnt/far/a')).toBeNull();
    expect(table.error).toBe('ENOENT');
  });

  it('mountOf takes only the mounts `accept` takes', () => {
    const table = new MountTable({ ttlMs: 10, read: () => TABLE });
    expect(table.mountOf('/mnt/far/a', (mount) => mount.type === 'fuse.sshfs')).toBe('/mnt/far');
    expect(table.mountOf('/home/a', (mount) => mount.type === 'fuse.sshfs')).toBeNull();
  });

  it('invalidate: the next list reads again inside the TTL; a fixed list stays', () => {
    let reads = 0;
    const table = new MountTable({ ttlMs: 60_000, now: () => 0, read: () => (reads += 1, TABLE) });
    table.list();
    table.list();
    expect(reads).toBe(1);
    table.invalidate();
    table.list();
    expect(reads).toBe(2);
    table.configure({ mounts: ['/srv/a'], type: 'ext4' });
    table.invalidate();
    expect(table.list()).toEqual([{ point: '/srv/a', type: 'ext4' }]);
  });

  it('configure: a fixed list is never read again; a reader starts a fresh read', () => {
    let reads = 0;
    const table = new MountTable({ ttlMs: 1, read: () => (reads += 1, TABLE) });
    table.configure({ mounts: ['/srv/a'], type: 'ext4' });
    expect(table.list()).toEqual([{ point: '/srv/a', type: 'ext4' }]);
    expect(reads).toBe(0);
    table.configure({ read: () => (reads += 1, TABLE) });
    expect(table.mountOf('/mnt/far/z')).toBe('/mnt/far');
    expect(reads).toBe(1);
  });
});

describe('the type of the mount that holds a path (later_list_dirent_fanout)', () => {
  it('names the type of the longest mount that holds it, and its line', () => {
    const table = new MountTable({ ttlMs: 10, read: () => TABLE });
    expect(table.typeOf('/mnt/far/a/b')).toBe('fuse.sshfs');
    expect(table.typeOf('/home/x')).toBe('ext4');
    expect(table.mountAt('/mnt/far/a')).toEqual({ point: '/mnt/far', type: 'fuse.sshfs' });
  });

  it('a point mounted twice is the mount on top: the last line of the table', () => {
    const table = new MountTable({ ttlMs: 10, read: () => '/dev/a / ext4 rw 0 0\ntmpfs /mnt/x tmpfs rw 0 0\nfar:/d /mnt/x fuse.sshfs rw 0 0\n' });
    expect(table.typeOf('/mnt/x/y')).toBe('fuse.sshfs');
  });

  it('is null when no mount holds the path', () => {
    const table = new MountTable({ ttlMs: 10, read: () => 'far:/d /mnt/far fuse.sshfs rw 0 0\n' });
    expect(table.typeOf('/home/x')).toBeNull();
    expect(table.mountAt('/home/x')).toBeNull();
  });

  it('is null while the table cannot be read, though the last list stays; a read that works names it again', () => {
    let now = 0;
    let broken = false;
    const table = new MountTable({ ttlMs: 10, now: () => now, read: () => { if (broken) throw Object.assign(new Error('x'), { code: 'EACCES' }); return TABLE; } });
    expect(table.typeOf('/home/x')).toBe('ext4');
    broken = true;
    now = 20;
    expect(table.typeOf('/home/x')).toBeNull();
    expect(table.mountOf('/home/x')).toBe('/');
    broken = false;
    now = 40;
    expect(table.typeOf('/home/x')).toBe('ext4');
  });

  it('the types that name every entry in a listing are local file systems only', () => {
    for (const type of ['ext4', 'xfs', 'btrfs', 'tmpfs']) expect(LISTS_ENTRY_TYPES.has(type)).toBe(true);
    for (const type of ['fuse.sshfs', 'fuse', 'nfs', 'nfs4', 'cifs', 'smb3', '9p', 'sshfs']) expect(LISTS_ENTRY_TYPES.has(type)).toBe(false);
  });

  it('the shared table is one table for the process', () => {
    expect(sharedMountTable()).toBe(sharedMountTable());
  });
});
