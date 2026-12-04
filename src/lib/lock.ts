import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import http from 'http';
import { randomUUID } from 'crypto';
import { createLogger } from '@/lib/logger';
import { serverHome } from '@/lib/homes';
import { LOCAL_PROC } from '@/lib/agent-side/local-proc';

const log = createLogger('lock');

const BASE_DIR = path.join(serverHome(), '.purplemux');
const LOCK_FILE = path.join(BASE_DIR, 'pmux.lock');

interface ILockData {
  pid: number;
  port: number;
  startedAt: number;
  /** The holder's start, as the kernel records it (`processStartOf`): a live pid with another start is a reused pid. */
  procStart?: string;
  /** The host's boot (`hostBootId`): a lock written in another boot is stale, whatever its pid holds now. */
  bootId?: string;
}

/** A process's start: a token that is the same for the life of the process, its state, and its wall-clock time. */
export interface IProcessStart {
  token: string;
  /** The kernel's state letter: Z (zombie) and X (dead) are a process that has ended. */
  state: string | null;
  /** When it started, from the uptime. Nothing judges it (it moves with the clock): it is for a reader, as in the tests. */
  atMs: number;
}

/** The kernel's clock ticks per second on Linux (`getconf CLK_TCK`); every mainstream kernel uses 100. */
export const CLOCK_TICKS = 100;
/** A lock written this long before the host booted is from an earlier boot: the clock reads differ by at most this. */
const START_SLACK_MS = 2_000;
/**
 * Where no start can be read, a silent live holder keeps its lock this long: well past the S5f boot wait (30 s for the
 * runner). Then the health check decides, as before this change.
 */
export const HEALTH_FALLBACK_AFTER_MS = 120_000;
/** A guard with no writer record (an older release made it empty) is cleared once it is this old. */
const LEGACY_GUARD_STALE_MS = 10_000;

const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';

/** This boot's id (Linux), or null where there is none. A reboot changes it; a clock step does not. */
export const hostBootId = (): string | null => {
  try {
    return fs.readFileSync(BOOT_ID_FILE, 'utf-8').trim() || null;
  } catch {
    return null;
  }
};

/** When this host booted, in ms since the epoch, from the uptime: it moves when the wall clock steps. */
export const hostBootMs = (): number => Date.now() - os.uptime() * 1000;

/**
 * When `pid` started, through the local side's process reader (`LOCAL_PROC`, `parseProcStat`): the start time in clock
 * ticks since boot is the token. null when it cannot be read: the process is gone, its /proc is hidden (hidepid), or
 * the host has no /proc (macOS, ENOSYS). The server build loads no child_process (the spawn-site gate).
 */
export const processStartOf = async (pid: number): Promise<IProcessStart | null> => {
  try {
    const read = await LOCAL_PROC.proc({ pid, fields: ['state', 'startTime'] });
    if (read.gone || !read.startTime) return null;
    return {
      token: `linux:${read.startTime}`,
      state: read.state ?? null,
      atMs: hostBootMs() + (Number(read.startTime) / CLOCK_TICKS) * 1000,
    };
  } catch {
    return null;
  }
};

/** What a starter reads about the lock's holder. */
export interface IHolderProbe {
  alive: boolean;
  start: IProcessStart | null;
  bootId: string | null;
  bootMs: number;
  now: number;
}

export type THolderVerdict =
  | { verdict: 'stale'; reason: string }
  | { verdict: 'live' }
  | { verdict: 'ask-health' };

/**
 * Whether a lock's holder still holds it (#168 r1):
 * 1. A dead pid, or a zombie (Z) or dead (X) one, is stale.
 * 2. A lock written in another boot (its `bootId` differs from this one) is stale.
 * 3. Where both starts can be read, the start token decides alone: the same start is the holder, answering or not
 *    (a server in the S5f boot wait does not answer yet); another start is a reused pid.
 * 4. Where no start can be read (no /proc, a hidden /proc): a lock older than this boot by the uptime is stale. This
 *    rule moves with the wall clock, so it runs only here, never where the holder's start is readable (#168 r2).
 * 5. Where no start can be compared (no start read, or a lock from an older release with no token): a lock younger
 *    than HEALTH_FALLBACK_AFTER_MS is kept; an older one is the health check's to judge.
 */
export const judgeHolder = (lock: Pick<ILockData, 'startedAt' | 'procStart' | 'bootId'>, probe: IHolderProbe): THolderVerdict => {
  if (!probe.alive) return { verdict: 'stale', reason: 'is dead' };
  if (probe.start && (probe.start.state === 'Z' || probe.start.state === 'X')) return { verdict: 'stale', reason: 'has ended' };
  if (lock.bootId && probe.bootId && lock.bootId !== probe.bootId) return { verdict: 'stale', reason: 'is from an earlier boot' };
  if (probe.start && lock.procStart) {
    return probe.start.token === lock.procStart ? { verdict: 'live' } : { verdict: 'stale', reason: 'is now another process' };
  }
  if (!probe.start && Number.isFinite(lock.startedAt) && lock.startedAt < probe.bootMs - START_SLACK_MS) {
    return { verdict: 'stale', reason: 'is older than this boot' };
  }
  if (!Number.isFinite(lock.startedAt) || probe.now - lock.startedAt < HEALTH_FALLBACK_AFTER_MS) return { verdict: 'live' };
  return { verdict: 'ask-health' };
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

const readLockRaw = async (): Promise<string | null> => {
  try {
    return await fsp.readFile(LOCK_FILE, 'utf-8');
  } catch {
    return null;
  }
};

const parseLock = (raw: string): ILockData | null => {
  try {
    const data = JSON.parse(raw) as ILockData;
    return data && typeof data.pid === 'number' ? data : null;
  } catch {
    return null;
  }
};

/** link() is not offered by this filesystem: the create falls back to an exclusive open and a write. */
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

/** False once this process met a filesystem with no link(): its own creates, and another start's, can be seen empty. */
let linkOffered = true;

const isNoLink = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException).code;
  return code !== undefined && NO_LINK.has(code);
};

/**
 * Creates `file` whole (#168 r2): the content goes to a temp file beside it, which is then link()ed to `file`, so no
 * reader sees it empty. false when the file exists (EEXIST), whoever made it. The temp file never stays, even when its
 * own write fails (ENOSPC).
 */
const createWhole = async (file: string, content: string): Promise<boolean> => {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    await fsp.link(temp, file);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    if (isNoLink(err)) {
      linkOffered = false;
      return createByOpen(file, content);
    }
    throw err;
  } finally {
    await fsp.unlink(temp).catch(() => {});
  }
};

/** The create where link() is not offered: an exclusive open, then the write (a reader can see it empty meanwhile). */
const createByOpen = async (file: string, content: string): Promise<boolean> => {
  let fd: fsp.FileHandle;
  try {
    fd = await fsp.open(file, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    await fd.writeFile(content);
  } finally {
    await fd.close();
  }
  return true;
};

/**
 * Removes `file` only if its content is `expected` (#173 r1): an inode number is no identity (ext4 gives a removed
 * file's number to the next new one at once). The file is first renamed to a name of its own, so no other start can
 * change it between the check and the removal; a file that is not the one expected is put back with link(), which
 * never overwrites. 'removed'; 'gone' (no file); 'kept' (another content, put back where it can be).
 */
const removeIfContent = async (file: string, expected: string): Promise<'removed' | 'gone' | 'kept'> => {
  const moved = `${file}.${randomUUID()}.check`;
  try {
    await fsp.rename(file, moved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'gone';
    throw err;
  }
  let keepMoved = false;
  try {
    if ((await fsp.readFile(moved, 'utf-8').catch(() => null)) === expected) return 'removed';
    try {
      await fsp.link(moved, file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        // Another start made the file meanwhile: it stands, and the checked one is dropped. A lock is removed by content
        // too (takeOverLock), so a dropped guard costs contention, never two owners (#173 r2).
        log.warn(`${file} was made again while another one was checked; the checked one is dropped`);
      } else {
        // No link(), or it failed (EIO, EMLINK): the checked file is never deleted. It goes back by rename only while the
        // name is free. Node has no rename that refuses to overwrite, so a file made between the check and the rename is
        // replaced: a limit of filesystems with no link(), bounded as above. Where the name is taken, it stays at `moved`.
        keepMoved = true;
        if (!(await fsp.access(file).then(() => true, () => false))) await fsp.rename(moved, file).catch(() => {});
        if (!isNoLink(err)) log.warn(`${file} could not be put back with link() (${code}); it was renamed back, or stays at ${moved}`);
      }
    }
    return 'kept';
  } finally {
    if (!keepMoved) await fsp.unlink(moved).catch(() => {});
  }
};

/** Creates the lock; false when another start made it first (EEXIST). */
const writeLockData = async (data: ILockData): Promise<boolean> => createWhole(LOCK_FILE, JSON.stringify(data, null, 2) + '\n');

/** EPERM is a live process another user owns, never a dead one. */
const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const takeoverGuardFile = (): string => `${LOCK_FILE}.takeover`;

/** What a starter reads about the process `pid`, for the lock's holder or the guard's writer. */
const probeOf = async (pid: number): Promise<IHolderProbe> => ({
  alive: isPidAlive(pid),
  start: await processStartOf(pid),
  bootId: hostBootId(),
  bootMs: hostBootMs(),
  now: Date.now(),
});

/** The guard's writer: a starter in its takeover, judged as a lock's holder is; `guard` is its own random value. */
type TGuardWriter = Pick<ILockData, 'pid' | 'startedAt' | 'procStart' | 'bootId'> & { guard?: string };

const parseGuard = (raw: string): TGuardWriter | null => {
  try {
    const data = JSON.parse(raw) as TGuardWriter;
    return data && typeof data.pid === 'number' && typeof data.startedAt === 'number' ? data : null;
  } catch {
    return null;
  }
};

/**
 * Removes a guard whose writer is gone (#168 r2): dead, ended, from another boot, or its pid now another process. A
 * writer that is alive, or cannot be judged, keeps its guard, however old: a stalled starter never loses it. A guard
 * with no writer record (an older release made it empty) is cleared once it is LEGACY_GUARD_STALE_MS old; where this
 * filesystem offers no link(), an empty guard can be a live start's create in progress, so it waits
 * HEALTH_FALLBACK_AFTER_MS (#173 r1). The guard is removed only if it still holds the record judged (by content: #173 r1).
 * true: the guard is gone, so a new one can be made.
 */
const clearGoneGuard = async (): Promise<boolean> => {
  const raw = await fsp.readFile(takeoverGuardFile(), 'utf-8').catch(() => null);
  if (raw === null) return true;
  const writer = parseGuard(raw);
  if (writer) {
    const verdict = judgeHolder(writer, await probeOf(writer.pid));
    if (verdict.verdict !== 'stale') return false;
    log.warn(`Takeover guard of pid=${writer.pid} found (its writer ${verdict.reason}), clearing it`);
  } else {
    const bound = linkOffered ? LEGACY_GUARD_STALE_MS : HEALTH_FALLBACK_AFTER_MS;
    const age = await fsp.lstat(takeoverGuardFile()).then((st) => Date.now() - st.mtimeMs, () => null);
    if (age === null || age < bound) return false;
  }
  return (await removeIfContent(takeoverGuardFile(), raw)) !== 'kept';
};

/**
 * Replaces the lock record `staleRaw` with `data`, under a short-lived guard file (#168 r1, r2): one starter at a time
 * re-reads the lock, removes it only if it still holds the record judged stale, and creates its own. The guard names
 * its writer (this process) and carries a value of its own, so another start clears it only when this process is gone,
 * and this process removes only a guard that still carries its value. false: another start holds the guard, changed
 * the record, or created the lock first; that start owns it.
 */
export const takeOverLock = async (staleRaw: string | null, data: ILockData): Promise<boolean> => {
  const ownStart = await processStartOf(process.pid);
  const bootId = hostBootId();
  const writer: TGuardWriter = {
    pid: process.pid,
    startedAt: Date.now(),
    ...(ownStart ? { procStart: ownStart.token } : {}),
    ...(bootId ? { bootId } : {}),
    guard: randomUUID(),
  };
  const content = JSON.stringify(writer);
  if (!(await createWhole(takeoverGuardFile(), content))) {
    if (!(await clearGoneGuard())) return false;
    if (!(await createWhole(takeoverGuardFile(), content))) return false;
  }
  try {
    if ((await readLockRaw()) !== staleRaw) return false;
    // By content: only the record judged stale goes; a lock another start made meanwhile is put back (#173 r2).
    if (staleRaw !== null && (await removeIfContent(LOCK_FILE, staleRaw)) === 'kept') return false;
    return await writeLockData(data);
  } finally {
    if ((await fsp.readFile(takeoverGuardFile(), 'utf-8').catch(() => null)) === content) {
      await removeIfContent(takeoverGuardFile(), content).catch(() => {});
    }
  }
};

const refuse = (holder: ILockData | null, healthy: boolean): never => {
  const who = holder ? ` (pid=${holder.pid}, port=${holder.port})` : '';
  const what = healthy ? 'purplemux is already running' : 'purplemux is already starting or not answering yet';
  console.error(`\x1b[31m${what}${who}; the lock stays with it: ${LOCK_FILE}\x1b[0m`);
  console.error(holder
    ? `If no purplemux runs as pid ${holder.pid}, stop that process, or remove ${LOCK_FILE}, then start again.`
    : `If no purplemux runs, remove ${LOCK_FILE}, then start again.`);
  console.error(`If ${takeoverGuardFile()} is there and no purplemux is starting, remove it too.`);
  return process.exit(1);
};

export const acquireLock = async (port: number): Promise<void> => {
  await fsp.mkdir(BASE_DIR, { recursive: true });

  const ownStart = await processStartOf(process.pid);
  const bootId = hostBootId();
  const data: ILockData = {
    pid: process.pid,
    port,
    startedAt: Date.now(),
    ...(ownStart ? { procStart: ownStart.token } : {}),
    ...(bootId ? { bootId } : {}),
  };

  try {
    if (await writeLockData(data)) {
      log.debug(`Lock acquired (pid=${process.pid})`);
      return;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'EACCES') {
      console.error(`\x1b[31mCannot acquire lock: ${LOCK_FILE} has wrong permissions.\x1b[0m`);
      console.error('If you previously ran purplemux with sudo, remove the lock file manually:');
      console.error(`  sudo rm ${LOCK_FILE}`);
      process.exit(1);
    }
    throw err;
  }

  const raw = await readLockRaw();
  const existing = raw === null ? null : parseLock(raw);

  if (existing && existing.pid === process.pid) {
    log.debug('Lock already held by this process');
    return;
  }

  // A live holder keeps its lock whether or not it answers: a server in its boot wait for the runner (up to 30 s) does
  // not answer yet, and taking its lock would start a second server beside it (later_lock_takeover).
  let reason = raw === null ? 'is gone' : 'is unreadable';
  if (existing) {
    const judged = judgeHolder(existing, await probeOf(existing.pid));
    if (judged.verdict === 'live') return refuse(existing, await checkHealth(existing.port));
    if (judged.verdict === 'ask-health') {
      if (await checkHealth(existing.port)) return refuse(existing, true);
      reason = 'does not answer, and no start can be read';
    } else {
      reason = judged.reason;
    }
  }

  log.warn(`Stale lock found (pid=${existing?.pid ?? '?'} ${reason}), reclaiming`);
  if (!(await takeOverLock(raw, data))) return refuse(existing, false);
  log.debug(`Lock acquired (pid=${process.pid})`);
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
