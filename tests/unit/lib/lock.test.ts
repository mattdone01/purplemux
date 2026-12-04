import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs/promises';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTempHome } from './temp-home';

// later_lock_takeover (from the #154 review): a second start took over the lock of a live server that did not answer
// its health check, which a server in the S5f boot wait (up to 30 s for the runner) does not. Only a dead pid, or a
// pid another process now holds, makes a lock stale; a live holder keeps it, answering or not.

const home = vi.hoisted(() => ({ value: '' }));
vi.mock('@/lib/homes', () => ({ serverHome: () => home.value }));
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const linux = process.platform === 'linux';
const children: ChildProcess[] = [];
const servers: http.Server[] = [];

/** A live process that is not this one: the lock's holder in a test. */
const liveHolder = async (): Promise<number> => {
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  children.push(child);
  await vi.waitFor(() => expect(child.pid).toBeGreaterThan(0));
  return child.pid!;
};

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
const writeLock = async (data: Record<string, unknown>) => {
  await fs.mkdir(path.dirname(lockFile()), { recursive: true });
  await fs.writeFile(lockFile(), JSON.stringify(data));
};
const readLock = async () => JSON.parse(await fs.readFile(lockFile(), 'utf-8')) as Record<string, unknown>;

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

describe.skipIf(!linux)('acquireLock and a lock another process holds (later_lock_takeover)', () => {
  it('no lock: this process takes it, with its own kernel start', async () => {
    const { acquireLock, processStartOf } = await import('@/lib/lock');
    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022, procStart: processStartOf(process.pid)!.token });
  });

  it('a live holder silent far past the old threshold keeps its lock: the start exits, the file is unchanged', async () => {
    const { acquireLock, processStartOf } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await silentPort(), startedAt: Date.now() - 5 * 60_000, procStart: processStartOf(pid)!.token };
    await writeLock(held);

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toContain('already starting or not answering yet');
  });

  it('a live holder that answers keeps its lock, as before', async () => {
    const { acquireLock, processStartOf } = await import('@/lib/lock');
    const pid = await liveHolder();
    const held = { pid, port: await healthyPort(), startedAt: Date.now(), procStart: processStartOf(pid)!.token };
    await writeLock(held);

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
    expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toContain('already running');
  });

  it('a dead pid is stale: the lock is taken', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const child = spawn('true', { stdio: 'ignore' });
    await new Promise<void>((resolve) => { child.on('exit', () => resolve()); });
    await writeLock({ pid: child.pid, port: await silentPort(), startedAt: Date.now() - 60_000, procStart: 'linux:1' });

    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022 });
  });

  it('a pid another process now holds (another start) is stale: the lock is taken', async () => {
    const { acquireLock } = await import('@/lib/lock');
    const pid = await liveHolder();
    await writeLock({ pid, port: await silentPort(), startedAt: Date.now() - 60_000, procStart: 'linux:1' });

    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022 });
  });

  it('a lock from an older release (no start): a pid started after the lock was written is reused; one before it holds', async () => {
    const { acquireLock, processStartOf } = await import('@/lib/lock');
    const pid = await liveHolder();
    const startedAtMs = processStartOf(pid)!.atMs!;

    await writeLock({ pid, port: await silentPort(), startedAt: startedAtMs - 60_000 });
    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid });

    await fs.unlink(lockFile());
    const held = { pid, port: await silentPort(), startedAt: startedAtMs + 1_000 };
    await writeLock(held);
    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
  });

  it('a live holder whose lock predates this boot (a pid reused after a restart) is stale: the lock is taken', async () => {
    const { acquireLock, hostBootMs } = await import('@/lib/lock');
    const pid = await liveHolder();
    await writeLock({ pid, port: await silentPort(), startedAt: hostBootMs() - 3_600_000 });

    await acquireLock(8022);
    expect(await readLock()).toMatchObject({ pid: process.pid, port: 8022 });
  });

  it('a live pid another user owns (EPERM) is alive, never dead: its lock stays', async () => {
    const { acquireLock, processStartOf } = await import('@/lib/lock');
    const start = processStartOf(1);
    expect(start).not.toBeNull();
    const held = { pid: 1, port: await silentPort(), startedAt: Date.now() - 60_000, procStart: start!.token };
    await writeLock(held);

    await expect(acquireLock(8022)).rejects.toEqual(new Exited(1));
    expect(await readLock()).toEqual(held);
  });
});

describe('lockHolder', () => {
  it('the start token decides; no start read is live; a lock with no token is judged by its time', async () => {
    const { lockHolder } = await import('@/lib/lock');
    const lock = { pid: 4242, startedAt: 1_000_000 };
    const boot = 500_000;
    expect(lockHolder({ ...lock, procStart: 'linux:7' }, { token: 'linux:7', atMs: 0 }, boot)).toBe('live');
    expect(lockHolder({ ...lock, procStart: 'linux:7' }, { token: 'linux:8', atMs: 0 }, boot)).toBe('reused');
    expect(lockHolder({ ...lock, procStart: 'linux:7' }, null, boot)).toBe('live');
    expect(lockHolder(lock, null, boot)).toBe('live');
    expect(lockHolder(lock, { token: 'linux:9', atMs: 1_000_000 + 1_000 }, boot)).toBe('live');
    expect(lockHolder(lock, { token: 'linux:9', atMs: 1_000_000 + 60_000 }, boot)).toBe('reused');
    expect(lockHolder(lock, { token: 'linux:9', atMs: null }, boot)).toBe('live');
  });

  it('a lock written before this host booted is reused on every OS, even with no start read or a matching token', async () => {
    const { lockHolder } = await import('@/lib/lock');
    const boot = 5_000_000;
    expect(lockHolder({ pid: 4242, startedAt: boot - 60_000 }, null, boot)).toBe('reused');
    expect(lockHolder({ pid: 4242, startedAt: boot - 60_000, procStart: 'linux:7' }, { token: 'linux:7', atMs: null }, boot)).toBe('reused');
    expect(lockHolder({ pid: 4242, startedAt: boot - 1_000 }, null, boot)).toBe('live');
    expect(lockHolder({ pid: 4242, startedAt: boot + 1_000 }, null, boot)).toBe('live');
  });

  it('hostBootMs is now less the uptime', async () => {
    const { hostBootMs } = await import('@/lib/lock');
    const expected = Date.now() - os.uptime() * 1000;
    expect(Math.abs(hostBootMs() - expected)).toBeLessThan(1_000);
    expect(hostBootMs()).toBeLessThan(Date.now());
  });
});
