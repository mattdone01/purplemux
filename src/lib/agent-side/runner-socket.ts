import { constants as FS, type Stats } from 'fs';
import fs from 'fs/promises';
import net from 'net';
import path from 'path';
import type { TRunnerLog } from '@/lib/agent-side/runner-side';

// The runner socket's place on disk (S8a-4; design S1 §R2-D1: `purplemux:purplemux` 0666 in a 0755 folder, §2.1
// `RuntimeDirectory=purplemux`). Before the server listens:
//
// 1. Each folder above the socket's folder is a real folder of root or the server, with no group or other write
//    unless it is sticky: no other uid can move the socket's folder away or put its own in its place.
// 2. The socket's folder is made when absent. It is opened without following a link and must be a folder of the
//    server's uid at mode 0755 (the runner, another uid, must reach the socket). A folder that was there at another
//    mode refuses: a silent fix would hide a unit's or a hand's change. Only a folder this call made has its mode set,
//    through its descriptor, because the process umask can narrow a mkdir.
// 3. A file at the socket path that is not a socket, or a socket of another uid, refuses and stays. The server's own
//    socket is probed with a connect: refused means no process listens (a server that died left it), so it is
//    removed; a connect that succeeds, or a full queue, means a live server, which refuses this one.
//
// The folder is checked completely before the socket path is read: after steps 1 and 2, only root and the server's uid
// can change the folder's entries, so nothing can swap the file between the check and the removal. Every refusal rejects with a RunnerSocketRefused and logs one
// `runner-socket-refused` line. A server that closes removes its socket file (Node does, measured on Node 24).

export const RUNNER_SOCKET_FOLDER_MODE = 0o755;
/** The longest a connect to an old socket file may take before the place refuses. */
export const RUNNER_SOCKET_PROBE_MS = 1_000;

/** Why the server does not listen on the runner socket: `code` is an errno name that says the class. */
export class RunnerSocketRefused extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'RunnerSocketRefused';
    this.code = code;
  }
}

type TStat = Pick<Stats, 'isDirectory' | 'isSymbolicLink' | 'isSocket' | 'uid' | 'mode'>;

/** The sticky bit: in a sticky folder only an entry's owner may move or remove it. */
const STICKY = 0o1000;

const octal = (mode: number): string => (mode & 0o7777).toString(8).padStart(4, '0');

/** A folder above the socket's folder, judged; null when it passes. */
export const ancestorProblem = (st: TStat, uid: number): string | null => {
  if (st.isSymbolicLink()) return 'is a link';
  if (!st.isDirectory()) return 'is not a folder';
  if (st.uid !== 0 && st.uid !== uid) return `is owned by uid ${st.uid}, not root or the server's uid ${uid}`;
  if ((st.mode & 0o022) !== 0 && (st.mode & STICKY) === 0) {
    return `gives write to group or other (mode ${octal(st.mode)}) and is not sticky`;
  }
  return null;
};

/** The socket's folder, as its descriptor (opened with O_NOFOLLOW) shows it; null when it passes. */
export const folderProblem = (st: TStat, uid: number): string | null => {
  if (!st.isDirectory()) return 'is not a folder';
  if (st.uid !== uid) return `is owned by uid ${st.uid}, not the server's uid ${uid}`;
  return null;
};

type TRefuse = { kind: 'refuse'; code: string; reason: string };
export type TSocketVerdict = { kind: 'free' } | { kind: 'probe' } | TRefuse;
export type TProbeVerdict = { kind: 'free' } | { kind: 'stale' } | TRefuse;

/** The file at the socket path (lstat; null when there is none). */
export const socketVerdict = (st: TStat | null, uid: number): TSocketVerdict => {
  if (st === null) return { kind: 'free' };
  if (!st.isSocket()) return { kind: 'refuse', code: 'EEXIST', reason: 'is not a socket; it is not removed' };
  if (st.uid !== uid) return { kind: 'refuse', code: 'EPERM', reason: `is a socket of uid ${st.uid}; it is not removed` };
  return { kind: 'probe' };
};

/** What a connect to the server's own old socket says: 'connected', 'timeout', or the error code. */
export const probeVerdict = (outcome: string, probeMs: number = RUNNER_SOCKET_PROBE_MS): TProbeVerdict => {
  if (outcome === 'ECONNREFUSED') return { kind: 'stale' };
  // Removed between the lstat and the connect.
  if (outcome === 'ENOENT') return { kind: 'free' };
  if (outcome === 'connected') return { kind: 'refuse', code: 'EADDRINUSE', reason: 'a live server listens on it' };
  if (outcome === 'EAGAIN') return { kind: 'refuse', code: 'EADDRINUSE', reason: 'a live server listens on it (its queue is full)' };
  if (outcome === 'timeout') return { kind: 'refuse', code: 'ETIMEDOUT', reason: `a connect to it did not end within ${probeMs} ms` };
  return { kind: 'refuse', code: outcome, reason: `a connect to it gave ${outcome}` };
};

const connectProbe = (file: string, ms: number): Promise<string> =>
  new Promise((resolve) => {
    const socket = net.createConnection(file);
    const done = (outcome: string) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => done('timeout'), ms);
    socket.once('connect', () => done('connected'));
    socket.once('error', (error: NodeJS.ErrnoException) => done(error.code ?? 'error'));
  });

/** The folders from `/` down to the parent of [folder]. */
const ancestorsOf = (folder: string): string[] => {
  const out: string[] = [];
  for (let at = path.dirname(folder); ; at = path.dirname(at)) {
    out.unshift(at);
    if (at === path.dirname(at)) return out;
  }
};

const lstatOrNull = (file: string): Promise<Stats | null> =>
  fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

const checkFolder = async (folder: string, uid: number, log: TRunnerLog): Promise<void> => {
  for (const ancestor of ancestorsOf(folder)) {
    const problem = ancestorProblem(await fs.lstat(ancestor), uid);
    if (problem) throw new RunnerSocketRefused('EPERM', `${ancestor} ${problem}`);
  }
  const made = await fs.mkdir(folder, { mode: RUNNER_SOCKET_FOLDER_MODE }).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') return false;
    throw error;
  });
  if (made) log('runner-socket-folder-made', { folder });
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(folder, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR') throw new RunnerSocketRefused('ENOTDIR', `${folder} is a link or not a folder`);
    throw error;
  }
  try {
    const st = await handle.stat();
    const problem = folderProblem(st, uid);
    if (problem) throw new RunnerSocketRefused('EPERM', `${folder} ${problem}`);
    if ((st.mode & 0o7777) !== RUNNER_SOCKET_FOLDER_MODE) {
      if (!made) throw new RunnerSocketRefused('EPERM', `${folder} has mode ${octal(st.mode)}, not ${octal(RUNNER_SOCKET_FOLDER_MODE)}`);
      await handle.chmod(RUNNER_SOCKET_FOLDER_MODE);
    }
  } finally {
    await handle.close();
  }
};

const clearPath = async (file: string, uid: number, probeMs: number, log: TRunnerLog): Promise<void> => {
  const first = socketVerdict(await lstatOrNull(file), uid);
  if (first.kind === 'free') return;
  if (first.kind === 'refuse') throw new RunnerSocketRefused(first.code, `${file} ${first.reason}`);
  const verdict = probeVerdict(await connectProbe(file, probeMs), probeMs);
  if (verdict.kind === 'free') return;
  if (verdict.kind === 'refuse') throw new RunnerSocketRefused(verdict.code, `${file}: ${verdict.reason}`);
  await fs.unlink(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  log('runner-socket-stale-removed', { path: file });
};

export interface IRunnerSocketPlaceOptions {
  /** The server's own uid (tests). */
  uid?: number;
  probeMs?: number;
}

/**
 * Makes [file] ready for the server to listen on (the steps at the top of this file). Resolves when the folder is in
 * order and the path is free; rejects, with one `runner-socket-refused` log line, when it is not.
 */
export const placeRunnerSocket = async (file: string, log: TRunnerLog, options: IRunnerSocketPlaceOptions = {}): Promise<void> => {
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const probeMs = options.probeMs ?? RUNNER_SOCKET_PROBE_MS;
  try {
    await checkFolder(path.dirname(file), uid, log);
    await clearPath(file, uid, probeMs, log);
  } catch (error) {
    const failed = error as NodeJS.ErrnoException;
    const refusal = error instanceof RunnerSocketRefused
      ? error
      : new RunnerSocketRefused(failed?.code ?? 'EIO', `${file}: ${failed?.message ?? String(error)}`);
    log('runner-socket-refused', { path: file, code: refusal.code, reason: refusal.message });
    throw refusal;
  }
};
