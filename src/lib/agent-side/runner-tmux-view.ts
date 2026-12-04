import fs from 'fs';
import { TMUX_SOCKET } from '@/lib/tmux-socket';

// The runner's start guard (S8a-4 ruling; review r1 finding 2): the runner runs every tmux command with its own
// environment and its own /tmp, and tmux finds its server at `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/purple`. A runner that
// looked in another folder, or in another /tmp, would find no server: each session would read as gone, its tab would
// close with 1000, and the boot sweep would reap it. The runner refuses to start instead, with exit 3, which the unit
// does not restart; the web side then retries its terminals (4001).
//
// Step 1: a set TMUX_TMPDIR refuses (the unit unsets it).
// Step 2': the live tmux server's own view. A stream socket that listens at /tmp/tmux-<uid>/purple in /proc/net/unix is
// a live server. Its holder comes from /proc/<pid>/fd, and the socket file as the holder sees it from /proc/<pid>/root.
// The runner's own file at that path must be the same file (device and inode). No live server passes: the runner then
// starts the only one. A drop-in that gives the unit a private /tmp after the install (PF13 runs only at the install)
// thus refuses here.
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

interface IHolders {
  /** inode -> the first pid found whose descriptors hold it. */
  holders: Map<string, string>;
  /** The pids whose descriptors this runner cannot read. */
  closed: string[];
}

/** The holders of [inodes], from /proc/<pid>/fd. tmux processes are read first; the scan ends when each has a holder. */
const findHolders = (reads: IRunnerHostReads, inodes: string[]): IHolders => {
  const wanted = new Map(inodes.map((inode) => [`socket:[${inode}]`, inode]));
  const holders = new Map<string, string>();
  const closed: string[] = [];
  const pids = reads.list('/proc').filter((name) => /^\d+$/.test(name)).map((pid) => {
    let comm = '';
    try {
      comm = reads.read(`/proc/${pid}/comm`);
    } catch {
      // A process that exited, or a closed one: read after the tmux processes.
    }
    return { pid, tmux: comm.startsWith('tmux') };
  });
  const ordered = [...pids.filter((p) => p.tmux), ...pids.filter((p) => !p.tmux)];
  for (const { pid } of ordered) {
    if (holders.size === wanted.size) break;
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

const checkOnce = (reads: IRunnerHostReads, file: string): IRunnerTmuxViewProblem | null => {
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
  let own: string;
  try {
    own = reads.fileKey(file);
  } catch (error) {
    return {
      reason: `a tmux server listens at ${file}, but this runner finds no file there: it has another /tmp than the server, or the server's socket file is gone`,
      measured: `lstat ${file}: ${errorCode(error)}`,
      expected: `the live server's socket file at ${file}`,
    };
  }
  const { holders, closed } = findHolders(reads, inodes);
  for (const inode of inodes) {
    const pid = holders.get(inode);
    if (pid === undefined) {
      return {
        reason: `no process that this runner can read holds the tmux socket at ${file}, so the server's view cannot be compared`,
        measured: `socket inode ${inode}: no readable holder (${closed.length} processes closed to this runner)`,
        expected: 'a holder of the same uid with no capability: the tmux server',
      };
    }
    let theirs: string;
    try {
      theirs = reads.fileKey(`/proc/${pid}/root${file}`);
    } catch (error) {
      const code = errorCode(error);
      return {
        reason: code === 'ENOENT'
          ? `the tmux server (pid ${pid}) has no file at ${file} in its own view`
          : `the tmux server's view (pid ${pid}) is closed to this runner`,
        measured: `lstat /proc/${pid}/root${file}: ${code}`,
        expected: `the file this runner sees at ${file} (${own})`,
      };
    }
    if (theirs !== own) {
      return {
        reason: `the tmux server (pid ${pid}) sees another file at ${file} than this runner: the runner has another /tmp`,
        measured: `this runner: ${own}; pid ${pid}: ${theirs} (device:inode)`,
        expected: 'the same device and inode',
      };
    }
  }
  return null;
};

/**
 * Step 2': why the runner must not start, or null. A refusal is read twice: a tmux server that exits between the reads
 * is no live server, and the unit never restarts a refusal.
 */
export const runnerTmuxServerProblem = (uid: number, reads: IRunnerHostReads = HOST_READS, file: string = tmuxSocketFile(uid)): IRunnerTmuxViewProblem | null => {
  if (checkOnce(reads, file) === null) return null;
  return checkOnce(reads, file);
};

/** Both steps, in order: the entry's one check before its first dial. */
export const runnerStartProblem = (
  env: Readonly<Record<string, string | undefined>>,
  uid: number,
  reads: IRunnerHostReads = HOST_READS,
): IRunnerTmuxViewProblem | null => runnerTmuxViewProblem(env) ?? runnerTmuxServerProblem(uid, reads);
