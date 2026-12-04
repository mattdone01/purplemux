import fs from 'fs';
import { TMUX_SOCKET } from '@/lib/tmux-socket';

// The runner's start guard (S8a-4 ruling; review r1 finding 2, r2 findings 1 and 3): the runner runs every tmux command
// with its own environment and its own /tmp, and tmux finds its server at `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/purple`. A
// runner that looked in another folder, or in another /tmp, would find no server: each session would read as gone, its
// tab would close with 1000, and the boot sweep would reap it. The runner refuses to start instead, with exit 3, which
// the unit does not restart; the web side then retries its terminals (4001).
//
// Step 1: a set TMUX_TMPDIR refuses (the unit unsets it).
// Step 2': the runner must run in the host's user namespace (/proc/self/uid_map is the identity map). A user unit gets a
// mount or network namespace (PrivateTmp, PrivateNetwork and the rest) only through a user namespace, so this refuses
// every sandbox of the unit, a drop-in added after the install included (PF13 runs only at the install).
// Then the live tmux server's own view: a stream socket that listens at /tmp/tmux-<uid>/purple in /proc/net/unix, held
// by a tmux process of the runner's uid (read through /proc/<pid>/fd), must see the same file there as the runner (device
// and inode, through /proc/<pid>/root). No file in both views refuses too (r3): tmux then answers 'no server running'
// while the server lives, and each tab would close; `kill -USR1 <pid>` makes the tmux server create its socket again.
// A /proc/net/unix line can be false: a socket path with a newline writes a line of its own, and another uid's listener
// in its own mount namespace has a line too. Any uid can make such a line, so a line never refuses alone: a listener
// with no tmux holder that the runner can read is not the agents' server, and gives a note. Only a tmux server of the
// runner's uid whose view is closed or differs refuses. No live server passes: the runner then starts the only one.
//
// The user manager's view (/proc/<manager>/root) is not used: the manager holds CAP_WAKE_ALARM, which the runner does
// not hold, so the kernel refuses the runner that read (EACCES; measured on mdserver1, CapPrm 0x800000000). The tmux
// server holds no capability, and its view reads (measured: the same device and inode as the host's /tmp).

/** The exit code of a runner that refuses to start: the unit's RestartPreventExitStatus. */
export const RUNNER_REFUSED_EXIT = 3;

export interface IRunnerTmuxViewProblem {
  reason: string;
  measured: string;
  expected: string;
}

/** Step 1: why the runner must not start, or null. tmux reads an empty TMUX_TMPDIR as unset, so an empty value passes. */
export const runnerTmuxViewProblem = (env: Readonly<Record<string, string | undefined>>): IRunnerTmuxViewProblem | null => {
  const value = env.TMUX_TMPDIR;
  if (value === undefined || value === '') return null;
  return {
    reason: 'TMUX_TMPDIR is set, so tmux would look for its server outside /tmp, where the live one listens',
    measured: `TMUX_TMPDIR=${value}`,
    expected: 'TMUX_TMPDIR unset (the unit has UnsetEnvironment=TMUX_TMPDIR)',
  };
};

/** The host reads of step 2'. Each throws the fs error; a test gives a fixture. */
export interface IRunnerHostReads {
  read: (file: string) => string;
  list: (folder: string) => string[];
  readlink: (link: string) => string;
  /** The device and inode of [file], with no link followed, as `dev:ino`. */
  fileKey: (file: string) => string;
}

export const HOST_READS: IRunnerHostReads = {
  read: (file) => fs.readFileSync(file, 'utf-8'),
  list: (folder) => fs.readdirSync(folder),
  readlink: (link) => fs.readlinkSync(link),
  fileKey: (file) => {
    const st = fs.lstatSync(file, { bigint: true });
    return `${st.dev}:${st.ino}`;
  },
};

/** The socket file of `tmux -L purple` for [uid] with TMUX_TMPDIR unset (step 1 makes sure of that): tmux's own rule. */
export const tmuxSocketFile = (uid: number): string => `/tmp/tmux-${uid}/${TMUX_SOCKET}`;

/** The uid_map of the host's user namespace: every uid maps to itself. */
const HOST_UID_MAP = '0 0 4294967295';

const ACCEPTCON = 0x10000;
const STREAM = 1;
/** A /proc/net/unix line: Num: RefCount Protocol Flags Type St Inode [Path]. The path is the rest of the line. */
const UNIX_LINE = /^\s*[0-9A-Fa-f]+:\s+[0-9A-Fa-f]+\s+[0-9A-Fa-f]+\s+([0-9A-Fa-f]+)\s+([0-9A-Fa-f]+)\s+([0-9A-Fa-f]+)\s+(\d+)(?: (.*))?$/;

/** The inodes of the stream sockets that listen at [file] in a /proc/net/unix text. A line that does not parse is none. */
export const listenersAt = (text: string, file: string): string[] =>
  text.split('\n').slice(1).flatMap((line) => {
    const match = UNIX_LINE.exec(line);
    if (!match) return [];
    const [, flags, type, state, inode, path] = match;
    const listens = parseInt(type, 16) === STREAM && (parseInt(flags, 16) & ACCEPTCON) !== 0 && state === '01';
    return listens && path === file ? [inode] : [];
  });

const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? String(error);

/** Refuses a runner outside the host's user namespace: a sandbox of its unit (r2, lead ruling (i)). */
const userNamespaceProblem = (reads: IRunnerHostReads): IRunnerTmuxViewProblem | null => {
  const expected = `${HOST_UID_MAP} (the host's user namespace)`;
  let text: string;
  try {
    text = reads.read('/proc/self/uid_map');
  } catch (error) {
    return {
      reason: 'the runner cannot read /proc/self/uid_map, so it cannot tell whether it runs in a sandbox',
      measured: `read /proc/self/uid_map: ${errorCode(error)}`,
      expected,
    };
  }
  const lines = text.split('\n').map((line) => line.trim().split(/\s+/).join(' ')).filter((line) => line !== '');
  if (lines.length === 1 && lines[0] === HOST_UID_MAP) return null;
  return {
    reason: 'the runner runs in a user namespace, a sandbox of its unit: its /tmp and its network may not be the host\'s',
    measured: `/proc/self/uid_map: ${lines.join('; ') || 'empty'}`,
    expected,
  };
};

interface IHolders {
  /** inode -> the first tmux process found whose descriptors hold it. */
  holders: Map<string, string>;
  /** The tmux processes whose descriptors this runner cannot read. */
  closed: string[];
}

/** The tmux holders of [inodes], from /proc/<pid>/fd. Only a tmux process counts; the scan ends when each has one. */
const findTmuxHolders = (reads: IRunnerHostReads, inodes: string[]): IHolders => {
  const wanted = new Map(inodes.map((inode) => [`socket:[${inode}]`, inode]));
  const holders = new Map<string, string>();
  const closed: string[] = [];
  for (const pid of reads.list('/proc').filter((name) => /^\d+$/.test(name))) {
    if (holders.size === wanted.size) break;
    let comm: string;
    try {
      comm = reads.read(`/proc/${pid}/comm`);
    } catch {
      continue;
    }
    if (!comm.startsWith('tmux')) continue;
    let fds: string[];
    try {
      fds = reads.list(`/proc/${pid}/fd`);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') closed.push(pid);
      continue;
    }
    for (const fd of fds) {
      let target: string;
      try {
        target = reads.readlink(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const inode = wanted.get(target);
      if (inode !== undefined && !holders.has(inode)) holders.set(inode, pid);
    }
  }
  return { holders, closed };
};

const NO_FILE = 'no file';

/** The file at [file] as `dev:ino`, NO_FILE, or the code of a read that failed otherwise. */
const viewOf = (reads: IRunnerHostReads, file: string): { key: string } | { closed: string } => {
  try {
    return { key: reads.fileKey(file) };
  } catch (error) {
    const code = errorCode(error);
    return code === 'ENOENT' ? { key: NO_FILE } : { closed: code };
  }
};

const checkOnce = (reads: IRunnerHostReads, file: string, notes: string[]): IRunnerTmuxViewProblem | null => {
  let table: string;
  try {
    table = reads.read('/proc/net/unix');
  } catch (error) {
    return {
      reason: 'the runner cannot read /proc/net/unix, so it cannot find the live tmux server',
      measured: `read /proc/net/unix: ${errorCode(error)}`,
      expected: 'a readable /proc/net/unix',
    };
  }
  const inodes = listenersAt(table, file);
  if (inodes.length === 0) return null;
  const { holders, closed } = findTmuxHolders(reads, inodes);
  for (const inode of inodes.filter((each) => !holders.has(each))) {
    const shut = closed.length > 0 ? `; tmux processes closed to this runner: ${closed.length}` : '';
    notes.push(`a listener at ${file} (socket inode ${inode}) has no tmux holder that this runner can read: not the agents' server${shut}`);
  }
  if (holders.size === 0) return null;
  const own = viewOf(reads, file);
  if ('closed' in own) {
    return {
      reason: `this runner cannot read ${file}`,
      measured: `lstat ${file}: ${own.closed}`,
      expected: 'the socket file, or no file',
    };
  }
  for (const [inode, pid] of holders) {
    const theirs = viewOf(reads, `/proc/${pid}/root${file}`);
    if ('closed' in theirs) {
      return {
        reason: `the tmux server's view (pid ${pid}) is closed to this runner`,
        measured: `lstat /proc/${pid}/root${file}: ${theirs.closed}`,
        expected: `what this runner sees at ${file} (${own.key})`,
      };
    }
    if (theirs.key !== own.key) {
      return {
        reason: `the tmux server (pid ${pid}) sees another file at ${file} than this runner`,
        measured: `this runner: ${own.key}; pid ${pid}: ${theirs.key} (device:inode)`,
        expected: 'the same file in both views',
      };
    }
    if (own.key === NO_FILE) {
      return {
        reason: `the tmux server (pid ${pid}) listens, but its socket file is gone, so tmux finds no server: \`kill -USR1 ${pid}\` makes it create ${file} again (its folder must exist)`,
        measured: `socket inode ${inode} listens; no file at ${file} in either view`,
        expected: `the live tmux server's socket file at ${file}`,
      };
    }
  }
  return null;
};

/** Options of step 2'. [note] gets each note of the read that decides (a listener that is not the agents' server). */
export interface IRunnerTmuxServerCheck {
  reads?: IRunnerHostReads;
  file?: string;
  note?: (text: string) => void;
}

/**
 * Step 2': why the runner must not start, or null. A refusal is read twice: a tmux server that exits between the reads
 * is no live server, and the unit never restarts a refusal.
 */
export const runnerTmuxServerProblem = (uid: number, options: IRunnerTmuxServerCheck = {}): IRunnerTmuxViewProblem | null => {
  const { reads = HOST_READS, file = tmuxSocketFile(uid), note = () => {} } = options;
  const sandbox = userNamespaceProblem(reads);
  if (sandbox) return sandbox;
  const first: string[] = [];
  if (checkOnce(reads, file, first) === null) {
    first.forEach((text) => note(text));
    return null;
  }
  const second: string[] = [];
  const problem = checkOnce(reads, file, second);
  second.forEach((text) => note(text));
  return problem;
};

/** Both steps, in order: the entry's one check before its first dial. */
export const runnerStartProblem = (
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
  options: IRunnerTmuxServerCheck = {},
): IRunnerTmuxViewProblem | null => runnerTmuxViewProblem(env) ?? runnerTmuxServerProblem(uid, options);
