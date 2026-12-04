import { spawn, type ChildProcess } from 'child_process';
import { readFileSync } from 'fs';
import fs from 'fs/promises';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseProcStat } from '@/lib/agent-side/local-proc';
import type { IHolderProbe } from '@/lib/lock';
import { removeTempHome } from './temp-home';

// later_lock_takeover (from the #154 review): a second start took over the lock of a live server that did not answer
// its health check, which a server in the S5f boot wait (up to 30 s for the runner) does not. Only a dead pid, or a
// pid another process now holds, makes a lock stale; a live holder keeps it, answering or not. #168 r1: the start
// token decides alone where it can be read (a clock step changes nothing), a reboot is the boot id, and a takeover
// runs under a guard file, so two starters never both own the lock.

const home = vi.hoisted(() => ({ value: '' }));
vi.mock('@/lib/homes', () => ({ serverHome: () => home.value }));
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const linux = process.platform === 'linux';
const children: ChildProcess[] = [];
const servers: http.Server[] = [];
/** A pid no process holds here: the tests make process.kill answer for it. */
const NO_SUCH_PID = 4_194_000;

/** A live process that is not this one: the lock's holder in a test. */
const liveHolder = async (): Promise<number> => {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  children.push(child);
  await vi.waitFor(() => expect(child.pid).toBeGreaterThan(0));
  return child.pid!;
};

/** The start time the kernel shows for `pid`, read here with the local side's own parser. */
const kernelStart = (pid: number): string => parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf-8'))!.startTime;

/** A port where nothing listens: a holder that does not answer its health check. */
const silentPort = async (): Promise<number> => {
  const server = http.createServer();
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => { server.close(() => resolve()); });
  return port;
};

/** A port that answers as purplemux does. */
const healthyPort = async (): Promise<number> => {
  const server = http.createServer((_req, res) => { res.end(JSON.stringify({ app: 'purplemux', version: 'test' })); });
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return (server.address() as AddressInfo).port;
};

const lockFile = () => path.join(home.value, '.purplemux', 'pmux.lock');
const guardFile = () => `${lockFile()}.takeover`;
const writeLock = async (data: Record<string, unknown>) => {
  await fs.mkdir(path.dirname(lockFile()), { recursive: true });
  await fs.writeFile(lockFile(), JSON.stringify(data));
};
const readLock = async () => JSON.parse(await fs.readFile(lockFile(), 'utf-8')) as Record<string, unknown>;
const errors = () => vi.mocked(console.error).mock.calls.flat().join(' ');

/** process.kill answers `code` for `pid`, and the real call for any other pid. */
const killAnswers = (pid: number, code: 'EPERM' | 'ESRCH') => {
  const real = process.kill.bind(process);
  return vi.spyOn(process, 'kill').mockImplementation(((target: number, signal?: string | number) => {
    if (target === pid) throw Object.assign(new Error(code), { code });
    return real(target, signal);
  }) as typeof process.kill);
};

class Exited extends Error {
  constructor(readonly code: number | undefined) { super(`exit ${code}`); }
}

beforeEach(async () => {
  vi.resetModules();
  home.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-lock-'));
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exited(code); }) as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const server of servers.splice(0)) server.close();
  await removeTempHome(home.value);
});

describe.skipIf(!linux)('processStartOf reads the kernel start through the local side', () => {
  it('a spawned child: the token is the start time parseProcStat reads, and its time is within 2 s of the spawn', async () => {
    const { processStartOf } = await import('@/lib/lock');
    const spawnedAt = Date.now();
    const pid = await liveHolder();
    const start = await processStartOf(pid);
    expect(start!.token).toBe(`linux:${kernelStart(pid)}`);
    expect(Math.abs(start!.atMs - spawnedAt)).toBeLessThan(2_000);
    expect(start!.state).toMatch(/^[RS]$/);
  });

  it('a pid no process holds reads as no start', async () => {
    const { processStartOf } = await import('@/lib/lock');
    expect(await processStartOf(NO_SUCH_PID)).toBeNull();
  });

  it('the boot id is this host\'s', async () => {
    const { hostBootId } = await import('@/lib/lock');
    expect(hostBootId()).toBe(readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim());
  });
});

describe.skipIf(!linux)('acquireLock and a lock another process holds (later_lock_takeover)', () => {
  it('no lock: this process takes it, with its own kernel start and the boot id', async () => {
    const { acquireLock, hostBootId } = await import('@/lib/lock');
    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022, procStart: `linux:${kernelStart(process.pid)}`, bootId: hostBootId() });
  });

  it('a live holder silent far past the old threshold keeps its lock; the refusal names the lock and the way out', async () => {
    const { acquireLock, hostBootId } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await silentPort(), startedAt: Date.now() - 5 * 60_000, procStart: `linux:${kernelStart(pid)}`, bootId: hostBootId() };
    await writeLock(held);

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
    expect(errors()).toContain('already starting or not answering yet');
    expect(errors()).toContain(`If no purplemux runs as pid ${pid}, stop that process, or remove ${lockFile()}`);
  });

  it('a live holder that answers keeps its lock, as before', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await healthyPort(), startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}` };
    await writeLock(held);

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
    expect(errors()).toContain('already running');
  });

  it('a clock step forward changes nothing: the same start keeps its lock, though the lock now reads older than the boot', async () => {
    const { acquireLock, hostBootId, hostBootMs } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await silentPort(), startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, bootId: hostBootId() };
    await writeLock(held);
    // A step past the uptime: the clock now says the host booted after the lock was written.
    vi.spyOn(Date, 'now').mockReturnValue(held.startedAt + os.uptime() * 1000 + 3_600_000);
    expect(held.startedAt).toBeLessThan(hostBootMs());

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
  });

  it('the same start keeps a lock whose time predates this boot by an hour (the boot test never overrides the token)', async () => {
    const { acquireLock, hostBootMs } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await silentPort(), startedAt: hostBootMs() - 3_600_000, procStart: `linux:${kernelStart(pid)}` };
    await writeLock(held);

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
  });

  it('a dead pid is stale: the lock is taken', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const child = spawn('true', { stdio: 'ignore' });
    await new Promise<void>((resolve) => { child.on('exit', () => resolve()); });
    await writeLock({ pid: child.pid, port: await silentPort(), startedAt: Date.now() - 60_000, procStart: 'linux:1' });

    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022 });
  });

  it('process.kill answering ESRCH is a dead pid; EPERM is a live one (spied, so the test holds as root too)', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const esrch = killAnswers(NO_SUCH_PID, 'ESRCH');
    await writeLock({ pid: NO_SUCH_PID, port: await silentPort(), startedAt: Date.now() });
    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid });

    esrch.mockRestore();
    await fs.unlink(lockFile());
    killAnswers(NO_SUCH_PID, 'EPERM');
    const held = { pid: NO_SUCH_PID, port: await silentPort(), startedAt: Date.now() };
    await writeLock(held);
    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
  });

  it('a pid another process now holds (another start) is stale: the lock is taken', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const pid = await liveHolder();
    await writeLock({ pid, port: await silentPort(), startedAt: Date.now() - 60_000, procStart: 'linux:1' });

    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022 });
  });

  it('a lock from another boot is stale, even where its pid now shows the same start', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const pid = await liveHolder();
    await writeLock({ pid, port: await silentPort(), startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, bootId: 'an-earlier-boot' });

    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid });
  });

  it('no readable start (a hidden /proc): kept while young, then the health check decides', async () => {
    const { acquireLock, HEALTH_FALLBACK_AFTER_MS } = await import('@/lib/lock');
    killAnswers(NO_SUCH_PID, 'EPERM');
    vi.spyOn(os, 'uptime').mockReturnValue(30 * 86_400);

    const young = { pid: NO_SUCH_PID, port: await silentPort(), startedAt: Date.now() - 60_000 };
    await writeLock(young);
    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(young);

    const answering = { pid: NO_SUCH_PID, port: await healthyPort(), startedAt: Date.now() - HEALTH_FALLBACK_AFTER_MS - 1_000 };
    await writeLock(answering);
    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(answering);

    await writeLock({ pid: NO_SUCH_PID, port: await silentPort(), startedAt: Date.now() - HEALTH_FALLBACK_AFTER_MS - 1_000 });
    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid });
  });

  it('a lock from an older release (no start token) with a live silent pid is kept while young', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await silentPort(), startedAt: Date.now() - 10_000 };
    await writeLock(held);
    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
  });
});

describe.skipIf(!linux)('takeOverLock: one starter at a time, under a guard file (#168 r1, r2)', () => {
  const record = (pid: number) => ({ pid, port: 8022, startedAt: Date.now() });
  const staleLock = async () => {
    await writeLock({ pid: NO_SUCH_PID, port: 1, startedAt: 1 });
    return fs.readFile(lockFile(), 'utf-8');
  };
  const writeGuard = async (data: Record<string, unknown> | string, ageMs = 0) => {
    await fs.writeFile(guardFile(), typeof data === 'string' ? data : JSON.stringify(data));
    if (ageMs) {
      const at = new Date(Date.now() - ageMs);
      await fs.utimes(guardFile(), at, at);
    }
  };

  it('two starters that judged the same record stale: exactly one owns the lock', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();

    const won = await Promise.all([takeOverLock(stale, record(4101)), takeOverLock(stale, record(4102))]);

    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await readLock()).pid).toBe(won[0] ? 4101 : 4102);
    await expect(fs.access(guardFile())).rejects.toThrow();
  });

  it('a record that changed since it was judged is left alone', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    await writeLock(record(4103));

    expect(await takeOverLock(stale, record(4104))).toBe(false);
    expect((await readLock()).pid).toBe(4103);
  });

  it('the guard names its writer: this process, its start and the boot', async () => {
    const { takeOverLock, hostBootId } = await import('@/lib/lock');
    const stale = await staleLock();
    const seen: string[] = [];
    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (to === lockFile()) seen.push(await fs.readFile(guardFile(), 'utf-8'));
      return realLink(from, to);
    });

    expect(await takeOverLock(stale, record(4109))).toBe(true);
    expect(seen.map((raw) => JSON.parse(raw) as unknown)).toEqual([
      expect.objectContaining({ pid: process.pid, procStart: `linux:${kernelStart(process.pid)}`, bootId: hostBootId(), guard: expect.stringMatching(/^[0-9a-f-]{36}$/) }),
    ]);
  });

  it('a starter that finds the guard held by a live writer refuses as "already starting", never a crash', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const pid = await liveHolder();
    const dead = { pid: NO_SUCH_PID, port: await silentPort(), startedAt: Date.now() - 60_000 };
    await writeLock(dead);
    await writeGuard({ pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}` });

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(dead);
    expect(errors()).toContain('already starting or not answering yet');
    expect(errors()).toContain(`If ${guardFile()} is there and no purplemux is starting, remove it too.`);
  });

  it('a live writer keeps its guard however old the file is: a stalled starter never loses it', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    const pid = await liveHolder();
    const guard = { pid, startedAt: Date.now() - 600_000, procStart: `linux:${kernelStart(pid)}` };
    await writeGuard(guard, 600_000);

    expect(await takeOverLock(stale, record(4105))).toBe(false);
    expect(JSON.parse(await fs.readFile(guardFile(), 'utf-8'))).toEqual(guard);
  });

  it('a guard whose writer is dead, reused or from another boot is cleared at once, whatever its age', async () => {
    const { takeOverLock, hostBootId } = await import('@/lib/lock');
    const pid = await liveHolder();
    for (const writer of [
      { pid: NO_SUCH_PID, startedAt: Date.now(), procStart: 'linux:1' },
      { pid, startedAt: Date.now(), procStart: 'linux:1' },
      { pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, bootId: `not-${hostBootId()}` },
    ]) {
      await fs.rm(lockFile(), { force: true });
      const stale = await staleLock();
      await writeGuard(writer);
      expect(await takeOverLock(stale, record(4106)), JSON.stringify(writer)).toBe(true);
      expect((await readLock()).pid).toBe(4106);
      await expect(fs.access(guardFile())).rejects.toThrow();
    }
  });

  it('a live writer with no readable start keeps its guard, whatever its age (never ask-health, never age)', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    killAnswers(NO_SUCH_PID, 'EPERM');
    // A host up 30 days: the writer's start is after the boot on any CI VM (#173 r1, item 2).
    vi.spyOn(os, 'uptime').mockReturnValue(30 * 86_400);
    await writeGuard({ pid: NO_SUCH_PID, startedAt: Date.now() - 600_000 }, 600_000);
    expect(await takeOverLock(stale, record(4110))).toBe(false);
  });

  it('a guard replaced while it was judged is not removed: only the file judged gone is', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    await writeGuard({ pid: NO_SUCH_PID, startedAt: Date.now(), procStart: 'linux:1' });
    const pid = await liveHolder();
    const fresh = JSON.stringify({ pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}` });
    const realReadFile = fs.readFile.bind(fs) as (file: string, encoding: BufferEncoding) => Promise<string>;
    let swapped = false;
    vi.spyOn(fs, 'readFile').mockImplementation((async (file: string, encoding: BufferEncoding) => {
      const raw = await realReadFile(file, encoding);
      if (file === guardFile() && !swapped) {
        swapped = true;
        await fs.unlink(guardFile());
        await fs.writeFile(guardFile(), fresh);
      }
      return raw;
    }) as typeof fs.readFile);

    expect(await takeOverLock(stale, record(4111))).toBe(false);
    expect(swapped).toBe(true);
    expect(await realReadFile(guardFile(), 'utf-8')).toBe(fresh);
  });

  /** A dead writer's guard that turns into `fresh` (a live start's) after the clear read it: the check then mismatches. */
  const guardSwappedWhileJudged = async (fresh: string) => {
    await writeGuard({ pid: NO_SUCH_PID, startedAt: Date.now(), procStart: 'linux:1' });
    const realReadFile = fs.readFile.bind(fs) as (file: string, encoding: BufferEncoding) => Promise<string>;
    let swapped = false;
    vi.spyOn(fs, 'readFile').mockImplementation((async (file: string, encoding: BufferEncoding) => {
      const raw = await realReadFile(file, encoding);
      if (file === guardFile() && !swapped) {
        swapped = true;
        await fs.unlink(guardFile());
        await fs.writeFile(guardFile(), fresh);
      }
      return raw;
    }) as typeof fs.readFile);
    return realReadFile;
  };
  const checkFiles = async () => (await fs.readdir(path.dirname(lockFile()))).filter((name) => name.endsWith('.check') || name.endsWith('.tmp'));

  it('a link-back that meets EEXIST keeps the guard made meanwhile and drops the checked one: no throw, no takeover (#173 r2)', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    const pid = await liveHolder();
    const realReadFile = await guardSwappedWhileJudged(JSON.stringify({ pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, guard: 'b' }));
    const newest = JSON.stringify({ pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, guard: 'c' });
    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(from).endsWith('.check')) await fs.writeFile(guardFile(), newest);
      return realLink(from, to);
    });

    expect(await takeOverLock(stale, record(4113))).toBe(false);
    expect(await realReadFile(guardFile(), 'utf-8')).toBe(newest);
    expect(await realReadFile(lockFile(), 'utf-8')).toBe(stale);
    expect(await checkFiles()).toEqual([]);
  });

  it('a link-back that fails otherwise (EIO) never deletes the checked guard: it is renamed back (#173 r2)', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    const pid = await liveHolder();
    const fresh = JSON.stringify({ pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, guard: 'b' });
    const realReadFile = await guardSwappedWhileJudged(fresh);
    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(from).endsWith('.check')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return realLink(from, to);
    });

    expect(await takeOverLock(stale, record(4114))).toBe(false);
    expect(await realReadFile(guardFile(), 'utf-8')).toBe(fresh);
    expect(await checkFiles()).toEqual([]);
  });

  it('a link-back that fails otherwise while the name is taken keeps the checked guard beside it, never over it (#173 r2)', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    const pid = await liveHolder();
    const fresh = JSON.stringify({ pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, guard: 'b' });
    const realReadFile = await guardSwappedWhileJudged(fresh);
    const newest = JSON.stringify({ pid, startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}`, guard: 'c' });
    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (String(from).endsWith('.check')) {
        await fs.writeFile(guardFile(), newest);
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }
      return realLink(from, to);
    });

    expect(await takeOverLock(stale, record(4117))).toBe(false);
    expect(await realReadFile(guardFile(), 'utf-8')).toBe(newest);
    const kept = await checkFiles();
    expect(kept).toHaveLength(1);
    expect(await realReadFile(path.join(path.dirname(lockFile()), kept[0]), 'utf-8')).toBe(fresh);
  });

  it('the stale lock is removed by content: a lock another start made since the re-read is put back, and this takeover yields (#173 r2)', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    const winner = JSON.stringify(record(4115));
    const realRename = fs.rename.bind(fs);
    let swapped = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from === lockFile() && !swapped) {
        swapped = true;
        await fs.unlink(lockFile());
        await fs.writeFile(lockFile(), winner);
      }
      return realRename(from, to);
    });

    expect(await takeOverLock(stale, record(4116))).toBe(false);
    expect(swapped).toBe(true);
    expect(await fs.readFile(lockFile(), 'utf-8')).toBe(winner);
    expect(await checkFiles()).toEqual([]);
  });

  it('a guard with no writer record (an older release) is cleared only once it is old', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    await writeGuard('', 5_000);
    expect(await takeOverLock(stale, record(4107))).toBe(false);

    await writeGuard('', 60_000);
    expect(await takeOverLock(stale, record(4107))).toBe(true);
    expect((await readLock()).pid).toBe(4107);
  });

  it('where the filesystem offers no link(), an empty guard can be a live create: it waits the health bound, not 10 s', async () => {
    const { takeOverLock, HEALTH_FALLBACK_AFTER_MS } = await import('@/lib/lock');
    vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    const stale = await staleLock();
    await writeGuard('', 60_000);
    expect(await takeOverLock(stale, record(4112))).toBe(false);

    await writeGuard('', HEALTH_FALLBACK_AFTER_MS + 10_000);
    expect(await takeOverLock(stale, record(4112))).toBe(true);
    expect((await readLock()).pid).toBe(4112);
  });

  it('the takeover removes only its own guard: a guard another start made since is left', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    const stale = await staleLock();
    const other = JSON.stringify({ pid: 4242, startedAt: Date.now() });
    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (to === lockFile()) {
        await fs.unlink(guardFile());
        await fs.writeFile(guardFile(), other);
      }
      return realLink(from, to);
    });

    expect(await takeOverLock(stale, record(4108))).toBe(true);
    expect(await fs.readFile(guardFile(), 'utf-8')).toBe(other);
  });
});

describe.skipIf(!linux)('a new lock is created whole (#168 r2)', () => {
  it('the lock appears by link() from a temp file that holds the whole record; no temp file is left', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const atLink: Array<{ lockThere: boolean; temp: string }> = [];
    const realLink = fs.link.bind(fs);
    vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      if (to === lockFile()) {
        atLink.push({ lockThere: await fs.access(lockFile()).then(() => true, () => false), temp: await fs.readFile(String(from), 'utf-8') });
      }
      return realLink(from, to);
    });

    await acquireLock(8022);

    expect(atLink).toHaveLength(1);
    expect(atLink[0].lockThere).toBe(false);
    expect(JSON.parse(atLink[0].temp)).toMatchObject({ pid: process.pid, port: 8022 });
    expect(await fs.readdir(path.dirname(lockFile()))).toEqual(['pmux.lock']);
  });

  it('a lock that exists is EEXIST: the start judges its holder, as before', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await silentPort(), startedAt: Date.now(), procStart: `linux:${kernelStart(pid)}` };
    await writeLock(held);
    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
    expect((await fs.readdir(path.dirname(lockFile()))).sort()).toEqual(['pmux.lock']);
  });

  it('where the filesystem offers no link(), the lock is still made, by an exclusive open', async () => {
    const { acquireLock } = await import('@/lib/lock');
    vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022 });
    expect(await fs.readdir(path.dirname(lockFile()))).toEqual(['pmux.lock']);
  });

  it('a temp write that fails (ENOSPC) is thrown, and leaves no temp file (#173 r1, item 3)', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const realWriteFile = fs.writeFile.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation((async (file: string) => {
      await realWriteFile(file, '{"pid":', { flag: 'wx' });
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }) as typeof fs.writeFile);
    await fs.mkdir(path.dirname(lockFile()), { recursive: true });
    await expect(acquireLock(8022)).rejects.toThrow('ENOSPC');
    expect(await fs.readdir(path.dirname(lockFile()))).toEqual([]);
  });

  it('a link() failure of another kind is thrown, and leaves no temp file', async () => {
    const { acquireLock } = await import('@/lib/lock');
    vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('EIO'), { code: 'EIO' }));
    await expect(acquireLock(8022)).rejects.toThrow('EIO');
    expect(await fs.readdir(path.dirname(lockFile()))).toEqual([]);
  });
});

describe('judgeHolder', () => {
  const BOOT_MS = 5_000_000;
  const NOW = 9_000_000;
  const start = (token: string, state: string | null = 'S') => ({ token, state, atMs: 0 });
  const probe = (over: Partial<IHolderProbe> = {}): IHolderProbe => ({ alive: true, start: null, bootId: 'boot-a', bootMs: BOOT_MS, now: NOW, ...over });

  it('dead, zombie and dead-state pids are stale; another boot is stale', async () => {
    const { judgeHolder } = await import('@/lib/lock');
    const lock = { startedAt: NOW, procStart: 'linux:7', bootId: 'boot-a' };
    expect(judgeHolder(lock, probe({ alive: false })).verdict).toBe('stale');
    expect(judgeHolder(lock, probe({ start: start('linux:7', 'Z') })).verdict).toBe('stale');
    expect(judgeHolder(lock, probe({ start: start('linux:7', 'X') })).verdict).toBe('stale');
    expect(judgeHolder(lock, probe({ start: start('linux:7', 'S') })).verdict).toBe('live');
    expect(judgeHolder(lock, probe({ start: start('linux:7'), bootId: 'boot-b' })).verdict).toBe('stale');
    expect(judgeHolder({ ...lock, bootId: undefined }, probe({ start: start('linux:7'), bootId: 'boot-b' })).verdict).toBe('live');
    expect(judgeHolder(lock, probe({ start: start('linux:7'), bootId: null })).verdict).toBe('live');
  });

  it('where both starts are read the token decides alone: a lock older than the boot by the clock stays live', async () => {
    const { judgeHolder } = await import('@/lib/lock');
    const lock = { startedAt: BOOT_MS - 3_600_000, procStart: 'linux:7' };
    expect(judgeHolder(lock, probe({ start: start('linux:7') })).verdict).toBe('live');
    expect(judgeHolder(lock, probe({ start: start('linux:8') })).verdict).toBe('stale');
  });

  it('with no start to compare: older than the boot is stale; young is live; past the bound the health check decides', async () => {
    const { judgeHolder, HEALTH_FALLBACK_AFTER_MS } = await import('@/lib/lock');
    expect(judgeHolder({ startedAt: BOOT_MS - 60_000 }, probe()).verdict).toBe('stale');
    expect(judgeHolder({ startedAt: BOOT_MS - 1_000, procStart: 'linux:7' }, probe({ now: BOOT_MS })).verdict).toBe('live');
    expect(judgeHolder({ startedAt: NOW - HEALTH_FALLBACK_AFTER_MS + 1_000 }, probe()).verdict).toBe('live');
    expect(judgeHolder({ startedAt: NOW - HEALTH_FALLBACK_AFTER_MS - 1_000 }, probe()).verdict).toBe('ask-health');
    // A lock from an older release has no token: a readable start has nothing to compare, so the fallback holds.
    expect(judgeHolder({ startedAt: NOW - HEALTH_FALLBACK_AFTER_MS - 1_000 }, probe({ start: start('linux:7') })).verdict).toBe('ask-health');
  });

  it('a readable holder start skips the uptime rule (it moves with the clock): an old-format lock gets the fallback (#168 r2)', async () => {
    const { judgeHolder, HEALTH_FALLBACK_AFTER_MS } = await import('@/lib/lock');
    const beforeBoot = { startedAt: BOOT_MS - 3_600_000 };
    expect(judgeHolder(beforeBoot, probe({ start: start('linux:7') })).verdict).toBe('ask-health');
    expect(judgeHolder(beforeBoot, probe({ start: start('linux:7'), now: BOOT_MS - 3_600_000 + HEALTH_FALLBACK_AFTER_MS - 1_000 })).verdict).toBe('live');
    expect(judgeHolder(beforeBoot, probe()).verdict).toBe('stale');
  });

  it('the fallback bound sits above the S5f boot wait (30 s)', async () => {
    const { HEALTH_FALLBACK_AFTER_MS } = await import('@/lib/lock');
    expect(HEALTH_FALLBACK_AFTER_MS).toBeGreaterThan(30_000);
  });
});
