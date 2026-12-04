import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import http from 'http';
import { createLogger } from '@/lib/logger';
import { serverHome } from '@/lib/homes';

const log = createLogger('lock');

const BASE_DIR = path.join(serverHome(), '.purplemux');
const LOCK_FILE = path.join(BASE_DIR, 'pmux.lock');

interface ILockData {
  pid: number;
  port: number;
  startedAt: number;
  /** The holder's start, as the kernel records it (`processStartOf`): a live pid with another start is a reused pid. */
  procStart?: string;
}

/** A process's start: a token that is the same for the life of the process, and its wall-clock time when known. */
export interface IProcessStart {
  token: string;
  atMs: number | null;
}

/** The kernel's clock ticks per second on Linux (`getconf CLK_TCK`); every mainstream kernel uses 100. */
const CLOCK_TICKS = 100;
/** A lock written this long before its pid started cannot be that process's: the clock reads differ by at most this. */
const START_SLACK_MS = 2_000;

const linuxBootSeconds = (): number | null => {
  const match = /^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf-8'));
  return match ? Number(match[1]) : null;
};

/**
 * When `pid` started, from `/proc/<pid>/stat` field 22 (clock ticks since boot). null when it cannot be read: the
 * process is gone, or the host has no /proc (macOS). The server build may load no child_process (the spawn-site
 * gate), so there is no `ps` fallback; a host with no /proc runs single-user only, with no runner boot wait.
 */
export const processStartOf = (pid: number): IProcessStart | null => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
    if (!Number.isFinite(ticks)) return null;
    const boot = linuxBootSeconds();
    return { token: `linux:${ticks}`, atMs: boot === null ? null : (boot + ticks / CLOCK_TICKS) * 1000 };
  } catch {
    return null;
  }
};

const readLockData = async (): Promise<ILockData | null> => {
  try {
    const raw = await fsp.readFile(LOCK_FILE, 'utf-8');
    return JSON.parse(raw) as ILockData;
  } catch {
    return null;
  }
};

const writeLockData = async (data: ILockData): Promise<void> => {
  const content = JSON.stringify(data, null, 2) + '\n';
  const fd = await fsp.open(LOCK_FILE, 'wx', 0o600);
  try {
    await fd.writeFile(content);
  } finally {
    await fd.close();
  }
};

/** EPERM is a live process another user owns, never a dead one. */
const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** When this host booted, in ms since the epoch: no process alive now started before it. */
export const hostBootMs = (): number => Date.now() - os.uptime() * 1000;

/**
 * Who holds a lock whose pid is alive: the same process (`live`), or a later process that reused the pid (`reused`).
 * A lock written before this host booted is `reused` on every OS. Then the start token decides; a lock with no token
 * (an older release) is judged by its time: a process that started after the lock was written cannot have written it.
 * What cannot be told (no start read: a host with no /proc) is `live`: a live holder's lock is never taken.
 */
export const lockHolder = (
  lock: Pick<ILockData, 'pid' | 'startedAt' | 'procStart'>,
  start: IProcessStart | null,
  bootMs: number,
): 'live' | 'reused' => {
  if (Number.isFinite(lock.startedAt) && lock.startedAt < bootMs - START_SLACK_MS) return 'reused';
  if (!start) return 'live';
  if (lock.procStart) return start.token === lock.procStart ? 'live' : 'reused';
  if (start.atMs !== null && Number.isFinite(lock.startedAt) && start.atMs > lock.startedAt + START_SLACK_MS) return 'reused';
  return 'live';
};

/** Whether a purplemux answers on `port`: only the body's `app` counts, so a 503 of a server with no runner counts too. */
export const checkHealth = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk;
      });
      res.on('end', () => {
        try {
          const data = JSON.parse(body);
          resolve(data.app === 'purplemux');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });

const removeStaleLock = async (): Promise<void> => {
  try {
    await fsp.unlink(LOCK_FILE);
  } catch {
    // already removed
  }
};

export const acquireLock = async (port: number): Promise<void> => {
  await fsp.mkdir(BASE_DIR, { recursive: true });

  const ownStart = processStartOf(process.pid);
  const data: ILockData = { pid: process.pid, port, startedAt: Date.now(), ...(ownStart ? { procStart: ownStart.token } : {}) };

  try {
    await writeLockData(data);
    log.debug(`Lock acquired (pid=${process.pid})`);
    return;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;

    if (code === 'EACCES') {
      console.error(`\x1b[31mCannot acquire lock: ${LOCK_FILE} has wrong permissions.\x1b[0m`);
      console.error('If you previously ran purplemux with sudo, remove the lock file manually:');
      console.error(`  sudo rm ${LOCK_FILE}`);
      process.exit(1);
    }

    if (code !== 'EEXIST') throw err;
  }

  const existing = await readLockData();

  if (!existing) {
    await removeStaleLock();
    await writeLockData(data);
    log.debug(`Lock acquired after removing empty lock (pid=${process.pid})`);
    return;
  }

  if (existing.pid === process.pid) {
    log.debug('Lock already held by this process');
    return;
  }

  if (!isPidAlive(existing.pid)) {
    log.warn(`Stale lock found (pid=${existing.pid} is dead), reclaiming`);
    await removeStaleLock();
    await writeLockData(data);
    log.debug(`Lock acquired (pid=${process.pid})`);
    return;
  }

  // A live holder keeps its lock whether or not it answers: a server in its boot wait for the runner (up to 30 s) does
  // not answer yet, and taking its lock would start a second server beside it (later_lock_takeover).
  if (lockHolder(existing, processStartOf(existing.pid), hostBootMs()) === 'reused') {
    log.warn(`Stale lock found (pid=${existing.pid} is now another process), reclaiming`);
    await removeStaleLock();
    await writeLockData(data);
    log.debug(`Lock acquired (pid=${process.pid})`);
    return;
  }

  const healthy = await checkHealth(existing.port);
  if (healthy) {
    console.error(`\x1b[31mpurplemux is already running (pid=${existing.pid}, port=${existing.port})\x1b[0m`);
  } else {
    console.error(`\x1b[31mpurplemux is already starting or not answering yet (pid=${existing.pid}, port=${existing.port}); the lock stays with it\x1b[0m`);
  }
  process.exit(1);
};

export const releaseLock = (): void => {
  try {
    const raw = fs.readFileSync(LOCK_FILE, 'utf-8');
    const data = JSON.parse(raw) as ILockData;
    if (data.pid === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {
    // already removed or unreadable
  }
};

export const registerLockCleanup = (): void => {
  process.on('exit', releaseLock);
};
