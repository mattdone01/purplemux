import { readFileSync } from 'fs';
import path from 'path';

// Which mount a path is on: the one owner of that answer (later_runner_hung_fs, lead ruling 3). The pulse's breaker
// (pulse-fs.ts, #204) asks it for the sshfs mount of a path; the runner's lanes (runner-fs-lanes.ts) ask it for any
// mount. The answer comes from the kernel's mount table, `/proc/self/mounts`, never from the mount itself: reading it
// never waits on a mount that hangs. The path is taken as named (path.resolve, no realpath): a realpath would ask the
// mount, and a link from one mount into another is named by the mount it is named under.

/**
 * The file system types whose listing names the type of every entry and that cannot hang: local disks and memory. A
 * listing elsewhere may name none (sshfs, from its cache: measured), and Node's readdir with types then starts one lstat
 * per entry at once (later_list_dirent_fanout). On these, an entry with no type (xfs made without ftype) costs a local
 * lstat that ends.
 */
export const LISTS_ENTRY_TYPES: ReadonlySet<string> = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'tmpfs', 'zfs', 'f2fs', 'overlay']);

/** The shared table's TTL: as the lanes' and the pulse's. */
export const SHARED_MOUNTS_TTL_MS = 60_000;

/** One line of the mount table: where it is mounted, and its type (`ext4`, `fuse.sshfs`, ...). */
export interface IMount {
  point: string;
  type: string;
}

/**
 * The kernel escapes a space, a tab, a newline and a backslash in a mount table field as three octal digits (`\040`,
 * `\011`, `\012`, `\134`): decoded here, so a mount point with any of them is matched as it is named.
 */
export const decodeMountField = (field: string): string =>
  field.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));

/** The mounts of a `/proc/mounts` text: the second field is the mount point, the third the type. */
export const parseMounts = (text: string): IMount[] =>
  text.split('\n').flatMap((line) => {
    const [, point, type] = line.split(' ');
    return point && type ? [{ point: decodeMountField(point), type }] : [];
  });

/** The mount point among `points` that holds `target` (the longest match), or null when none does. */
export const longestMount = (points: readonly string[], target: string): string | null => {
  const resolved = path.resolve(target);
  let best: string | null = null;
  for (const point of points) {
    const holds = resolved === point || point === '/' || resolved.startsWith(`${point}/`);
    if (holds && (best === null || point.length > best.length)) best = point;
  }
  return best;
};

export interface IMountTableOptions {
  /** The table's text; default `/proc/self/mounts`. */
  read?: () => string;
  now?: () => number;
  /** The table is read again when older than this: a mount can come up or go after the process starts. */
  ttlMs: number;
  /** Called once when the table first cannot be read, with the failure's code, and not again until a read works. */
  onError?: (code: string) => void;
}

const readProcMounts = (): string => readFileSync('/proc/self/mounts', 'utf8');

const codeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unreadable';
};

/**
 * The mount table, read again when older than its TTL. A table that cannot be read keeps the last list it had (none
 * before the first read) and names the failure's code in `error` until a read works.
 */
export class MountTable {
  private mounts: IMount[] | null = null;
  private readAt = 0;
  private failure: string | null = null;
  private read: () => string;
  private now: () => number;

  constructor(private readonly options: IMountTableOptions) {
    this.read = options.read ?? readProcMounts;
    this.now = options.now ?? Date.now;
  }

  /** The mounts now: the table, read again past its TTL. */
  list(): readonly IMount[] {
    const now = this.now();
    if (this.mounts === null || now - this.readAt >= this.options.ttlMs) {
      try {
        this.mounts = parseMounts(this.read());
        this.failure = null;
      } catch (error) {
        const code = codeOf(error);
        if (this.failure === null) this.options.onError?.(code);
        this.failure = code;
        this.mounts ??= [];
      }
      this.readAt = now;
    }
    return this.mounts;
  }

  /** The mount that holds `target` (the longest match), among the mounts `accept` takes; null when none does. */
  mountOf(target: string, accept: (mount: IMount) => boolean = () => true): string | null {
    return this.mountAt(target, accept)?.point ?? null;
  }

  /** The mount line that holds `target` (the longest match), among the mounts `accept` takes; null when none does. */
  mountAt(target: string, accept: (mount: IMount) => boolean = () => true): IMount | null {
    const mounts = this.list().filter(accept);
    const point = longestMount(mounts.map((mount) => mount.point), target);
    return point === null ? null : (mounts.findLast((mount) => mount.point === point) ?? null);
  }

  /**
   * The type of the mount that holds `target`, or null when the table cannot be read now (the last list it had may be
   * old) or no mount holds it.
   */
  typeOf(target: string): string | null {
    const mount = this.mountAt(target);
    return this.failure === null ? (mount?.type ?? null) : null;
  }

  /**
   * The next list() reads the table again, whatever its age (a fixed list stays). Calls in a row cost one read: the
   * read that follows sets the age again. The lanes call it once per trip (runner-fs-lanes.ts markStuck).
   */
  invalidate(): void {
    if (this.readAt !== Number.POSITIVE_INFINITY) this.readAt = Number.NEGATIVE_INFINITY;
  }

  /** The code of the last failed read, or null when the last read worked. */
  get error(): string | null {
    return this.failure;
  }

  /** Tests: a fixed list (never read while it is set), or a reader and a clock, and no failure. */
  configure(options: { mounts?: readonly string[]; type?: string; read?: () => string; now?: () => number }): void {
    this.read = options.read ?? readProcMounts;
    this.now = options.now ?? Date.now;
    this.mounts = options.mounts ? options.mounts.map((point) => ({ point: path.resolve(point), type: options.type ?? 'fuse.sshfs' })) : null;
    this.readAt = options.mounts ? Number.POSITIVE_INFINITY : 0;
    this.failure = null;
  }
}

let shared: MountTable | null = null;

/** The process's own table, for a caller with no table of its own: the local side's list when no lane names the mount. */
export const sharedMountTable = (): MountTable => (shared ??= new MountTable({ ttlMs: SHARED_MOUNTS_TTL_MS }));
