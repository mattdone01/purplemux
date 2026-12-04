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

describe.skipIf(!linux)('takeOverLock: one starter at a time, under a guard file (#168 r1)', () => {
  const record = (pid: number) => ({ pid, port: 8022, startedAt: Date.now() });

  it('two starters that judged the same record stale: exactly one owns the lock', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    await writeLock({ pid: NO_SUCH_PID, port: 1, startedAt: 1 });
    const stale = await fs.readFile(lockFile(), 'utf-8');

    const won = await Promise.all([takeOverLock(stale, record(4101)), takeOverLock(stale, record(4102))]);

    expect(won.filter(Boolean)).toHaveLength(1);
    expect((await readLock()).pid).toBe(won[0] ? 4101 : 4102);
    await expect(fs.access(guardFile())).rejects.toThrow();
  });

  it('a record that changed since it was judged is left alone', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    await writeLock({ pid: NO_SUCH_PID, port: 1, startedAt: 1 });
    const stale = await fs.readFile(lockFile(), 'utf-8');
    await writeLock(record(4103));

    expect(await takeOverLock(stale, record(4104))).toBe(false);
    expect((await readLock()).pid).toBe(4103);
  });

  it('a starter that finds the guard held by another refuses as "already starting", never a crash', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const dead = { pid: NO_SUCH_PID, port: await silentPort(), startedAt: Date.now() - 60_000 };
    await writeLock(dead);
    await fs.writeFile(guardFile(), '');

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(dead);
    expect(errors()).toContain('already starting or not answering yet');
  });

  it('a guard left by a start that died mid-takeover is cleared once it is old', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    await writeLock({ pid: NO_SUCH_PID, port: 1, startedAt: 1 });
    const stale = await fs.readFile(lockFile(), 'utf-8');
    await fs.writeFile(guardFile(), '');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(guardFile(), old, old);

    expect(await takeOverLock(stale, record(4105))).toBe(true);
    expect((await readLock()).pid).toBe(4105);
  });

  it('a guard younger than its bound is not cleared', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    await writeLock({ pid: NO_SUCH_PID, port: 1, startedAt: 1 });
    const stale = await fs.readFile(lockFile(), 'utf-8');
    await fs.writeFile(guardFile(), '');
    const recent = new Date(Date.now() - 5_000);
    await fs.utimes(guardFile(), recent, recent);

    expect(await takeOverLock(stale, record(4106))).toBe(false);
  });

  it('a lock another start made first is theirs: EEXIST is false, never a throw', async () => {
    const { takeOverLock } = await import('@/lib/lock');
    await fs.mkdir(path.dirname(lockFile()), { recursive: true });
    expect(await takeOverLock(null, record(4107))).toBe(true);
    expect(await takeOverLock(null, record(4108))).toBe(false);
    expect((await readLock()).pid).toBe(4107);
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
    // A lock from an older release has no token: a readable start has nothing to compare, so the same rules hold.
    expect(judgeHolder({ startedAt: NOW - HEALTH_FALLBACK_AFTER_MS - 1_000 }, probe({ start: start('linux:7') })).verdict).toBe('ask-health');
  });

  it('the fallback bound sits above the S5f boot wait (30 s)', async () => {
    const { HEALTH_FALLBACK_AFTER_MS } = await import('@/lib/lock');
    expect(HEALTH_FALLBACK_AFTER_MS).toBeGreaterThan(30_000);
  });
});
