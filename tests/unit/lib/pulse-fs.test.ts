import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentFiles } from '@/lib/agent-side/types';
import { serverStateDir } from '@/lib/homes';
import {
  LocalBusyError, LocalNotAnsweringError, MountBusyError, MountNotAnsweringError, PULSE_FS_LOCAL, PULSE_FS_LOCAL_MAX_IN_FLIGHT, PULSE_FS_MAX_IN_FLIGHT,
  PULSE_FS_MOUNTS_TTL_MS, PULSE_TEXT_MAX_BYTES, PulseReadError, configurePulseFsForTests, mountOf, orAbsent, parseSshfsMounts,
  pulseFs, pulseFsInFlight, pulseFsIssued, pulseFsLocalInFlight, resetPulseFsForTests,
} from '@/lib/pulse-fs';
import { clearVerdictCacheForTests, readGates } from '@/lib/pulse-sources';

const warnings = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/logger', () => {
  const logger = {
    trace: () => {}, debug: () => {}, info: () => {}, error: () => {}, fatal: () => {},
    warn: (message: string) => { warnings.push(message); },
    child: () => logger,
  };
  return { createLogger: () => logger };
});

// Architect CONCERN C1 and S5b2-2d part 7c-1. The pulse reads the agents' project folders through the agent side. A read
// that never returns must not take every slot with it: on the sshfs mount at most 2 are in flight, behind a breaker;
// anywhere else at most 4. A call held here is one the side has not answered: `hold` names the paths it holds.

const CALL_TIMEOUT_MS = 300;
let root: string;
let mount: string;
let local: string;
let held: Array<() => void>;

/** The local side, except that each call on a path `hold` accepts waits until `releaseAll`. */
const holdingSide = (hold: (file: string) => boolean): void => {
  const files = LOCAL_AGENT_SIDE.files;
  const wrap = <K extends 'stat' | 'list' | 'tail' | 'realpath'>(name: K): IAgentFiles[K] => (((file: string, ...rest: unknown[]) => {
    const call = () => (files[name] as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    if (!hold(file)) return call();
    return new Promise((resolve, reject) => held.push(() => call().then(resolve, reject)));
  }) as IAgentFiles[K]);
  setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...files, stat: wrap('stat'), list: wrap('list'), tail: wrap('tail'), realpath: wrap('realpath') } });
};

const releaseAll = (): void => {
  for (const release of held.splice(0)) release();
};

const settlesWithin = async (ms: number, work: () => Promise<unknown>): Promise<number> => {
  const started = performance.now();
  await Promise.race([work(), new Promise((_, reject) => setTimeout(() => reject(new Error(`not settled in ${ms} ms`)), ms))]);
  return performance.now() - started;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const asRoot = process.getuid?.() === 0;

beforeEach(() => {
  held = [];
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-fs-'));
  mount = path.join(root, 'mount');
  local = path.join(root, 'local.txt');
  fs.mkdirSync(path.join(mount, '_output', 'epic', 'evidence', 'gates'), { recursive: true });
  fs.writeFileSync(local, 'local');
  configurePulseFsForTests({ mounts: [mount], callTimeoutMs: CALL_TIMEOUT_MS });
  clearVerdictCacheForTests();
});

afterEach(() => {
  releaseAll();
  resetPulseFsForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('mounts', () => {
  it('reads fuse.sshfs mount points from /proc/mounts, octal escapes decoded; a local path has no mount', () => {
    expect(parseSshfsMounts([
      '/dev/mapper/vg-root / ext4 rw 0 0',
      'user@host-b:/srv/out /home/user/code/acme/_output fuse.sshfs rw,nosuid 0 0',
      'host:/x /mnt/with\\040space fuse.sshfs rw 0 0',
    ].join('\n'))).toEqual(['/home/user/code/acme/_output', '/mnt/with space']);
    expect(mountOf(path.join(mount, '_output', 'x'))).toBe(path.resolve(mount));
    expect(mountOf(local)).toBeNull();
  });
});

describe('the sshfs limiter and breaker (C1)', () => {
  it('a read that never returns on the mount holds at most 2 slots; a call off the mount settles at once', async () => {
    const gates = path.join(mount, '_output', 'epic', 'evidence', 'gates');
    const log = path.join(gates, '01-r1.log');
    fs.writeFileSync(log, 'EXIT=0\nVERDICT=VALID\n');
    holdingSide((file) => file === log);
    const targets = { repos: [], libraryGateDirs: [gates], libraryReviewDirs: [], v2Dirs: [] };
    // Three pulses back to back, as three minutes of a board left open would issue them.
    for (let pulse = 0; pulse < 3; pulse++) {
      await readGates(targets, Date.now() - 7 * 86_400_000).catch(() => undefined);
      expect(pulseFsInFlight()).toBeLessThanOrEqual(PULSE_FS_MAX_IN_FLIGHT);
    }
    // The held read still waits, yet a read off the mount is not queued behind it.
    expect(await settlesWithin(100, () => pulseFs.stat(local))).toBeLessThan(100);
    // A dead mount: both slots held by reads that never return. The breaker opens, its probe cannot get a slot,
    // and every later read is refused at once, naming the mount, and never issued.
    await Promise.all([pulseFs.stat(log).catch(() => undefined), pulseFs.stat(log).catch(() => undefined)]);
    expect(pulseFsInFlight()).toBe(PULSE_FS_MAX_IN_FLIGHT);
    const issued = pulseFsIssued().get(path.resolve(mount)) ?? 0;
    const refused = await pulseFs.stat(gates).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(MountNotAnsweringError);
    expect((refused as Error).message).toMatch(new RegExp(`^${path.resolve(mount)} not answering since \\d{4}-\\d{2}-\\d{2}T`));
    expect(await readGates(targets, Date.now() - 7 * 86_400_000).catch((err: unknown) => err)).toBeInstanceOf(MountNotAnsweringError);
    expect(pulseFsIssued().get(path.resolve(mount)) ?? 0).toBe(issued);
    expect(await settlesWithin(100, () => pulseFs.stat(local))).toBeLessThan(100);
    // Once the held reads return, a probe stat closes the breaker and reads are issued again.
    releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await pulseFs.stat(path.join(mount, '_output')).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pulseFsInFlight()).toBe(0);
    await expect(pulseFs.stat(path.join(mount, '_output'))).resolves.toMatchObject({ kind: 'dir' });
  });

  it('a queued call that waits past the timeout is never issued', async () => {
    const hang = path.join(mount, 'hang');
    holdingSide((file) => file === hang);
    const hung = [pulseFs.stat(hang).catch(() => 'timed out'), pulseFs.stat(hang).catch(() => 'timed out')];
    await tick();
    const before = pulseFsIssued().get(path.resolve(mount)) ?? 0;
    expect(before).toBe(PULSE_FS_MAX_IN_FLIGHT);
    // Waiting in the queue alone is "busy" (confirm r2, F2); the held reads themselves open the breaker.
    expect(await pulseFs.stat(path.join(mount, '_output')).catch((err: unknown) => err)).toBeInstanceOf(MountBusyError);
    expect(pulseFsIssued().get(path.resolve(mount)) ?? 0).toBe(before);
    expect(await Promise.all(hung)).toEqual(['timed out', 'timed out']);
  });

  it('F1: a mount absent at the first read and present later is guarded once the 60 s list expires', async () => {
    let clock = 1_000_000;
    let mountsText = '/dev/mapper/vg-root / ext4 rw 0 0\n';
    configurePulseFsForTests({ readMounts: () => mountsText, now: () => clock, callTimeoutMs: CALL_TIMEOUT_MS });
    const target = path.join(mount, '_output');
    expect(mountOf(target)).toBeNull();
    mountsText += `host-b:/srv/out ${path.resolve(mount)} fuse.sshfs rw,nosuid 0 0\n`;
    clock += PULSE_FS_MOUNTS_TTL_MS - 1;
    expect(mountOf(target)).toBeNull();
    clock += 1;
    expect(mountOf(target)).toBe(path.resolve(mount));
    const hang = path.join(mount, 'hang');
    holdingSide((file) => file === hang);
    await Promise.all([1, 2, 3].map(() => pulseFs.stat(hang).catch(() => undefined)));
    expect(pulseFsInFlight()).toBe(PULSE_FS_MAX_IN_FLIGHT);
    expect(await pulseFs.stat(target).catch((err: unknown) => err)).toBeInstanceOf(MountNotAnsweringError);
    expect(await settlesWithin(100, () => pulseFs.stat(local))).toBeLessThan(100);
  });

  it('F2: a call that only waited in the queue is "busy", and never opens the breaker', async () => {
    configurePulseFsForTests({ mounts: [mount], callTimeoutMs: 1_000, queueTimeoutMs: 150 });
    const slow = path.join(mount, '_output', 'epic');
    holdingSide((file) => file === slow);
    // Two healthy but slow calls hold both slots for 400 ms: well inside the 1 s call timeout.
    const calls = [pulseFs.stat(slow), pulseFs.stat(slow)];
    const releaser = setTimeout(releaseAll, 400);
    try {
      const queued = await pulseFs.stat(path.join(mount, '_output')).catch((err: unknown) => err);
      expect(queued).toBeInstanceOf(MountBusyError);
      expect(queued).not.toBeInstanceOf(MountNotAnsweringError);
      expect((queued as Error).message).toBe(`${path.resolve(mount)} busy: no read slot free in 0.2 s`);
      expect(await Promise.all(calls)).toEqual([expect.objectContaining({ kind: 'dir' }), expect.objectContaining({ kind: 'dir' })]);
      expect(await settlesWithin(100, () => pulseFs.stat(path.join(mount, '_output')))).toBeLessThan(100);
    } finally {
      clearTimeout(releaser);
    }
  });
});

describe('the limit off the mounts (S5b2-2d part 7c-1)', () => {
  it('at most 4 calls are in flight; one more waits, and one that waits past the deadline is never issued', async () => {
    configurePulseFsForTests({ mounts: [mount], callTimeoutMs: CALL_TIMEOUT_MS, localQueueTimeoutMs: 150 });
    const hang = path.join(root, 'hang');
    holdingSide((file) => file === hang);
    const hung = Array.from({ length: PULSE_FS_LOCAL_MAX_IN_FLIGHT }, () => pulseFs.stat(hang).catch((err: unknown) => err));
    await tick();
    expect(pulseFsLocalInFlight()).toBe(PULSE_FS_LOCAL_MAX_IN_FLIGHT);
    expect(pulseFsIssued().get(PULSE_FS_LOCAL)).toBe(PULSE_FS_LOCAL_MAX_IN_FLIGHT);
    const queued = await pulseFs.stat(local).catch((err: unknown) => err);
    expect(queued).toBeInstanceOf(LocalBusyError);
    expect((queued as Error).message).toBe('project files busy: no read slot free in 0.2 s');
    expect(pulseFsIssued().get(PULSE_FS_LOCAL)).toBe(PULSE_FS_LOCAL_MAX_IN_FLIGHT);
    // The mount's own slots are not taken by the local ones.
    await expect(pulseFs.stat(path.join(mount, '_output'))).resolves.toMatchObject({ kind: 'dir' });
    // A waiting call gets the first slot that frees, and a slot frees only when its call settles.
    const waiting = pulseFs.stat(local);
    await tick();
    expect(pulseFsLocalInFlight()).toBe(PULSE_FS_LOCAL_MAX_IN_FLIGHT);
    releaseAll();
    await expect(waiting).resolves.toMatchObject({ kind: 'file' });
    // The held calls were of a path that is not there: each settles as absent once released.
    expect(await Promise.all(hung)).toEqual(hung.map(() => expect.objectContaining({ code: 'ENOENT' })));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pulseFsLocalInFlight()).toBe(0);
  });
});

describe('a call the agent side still holds (#204 r1 (1), (5), (6))', () => {
  it('past the call timeout a local call fails "not answering"; its slot stays held until the call settles', async () => {
    configurePulseFsForTests({ mounts: [mount], callTimeoutMs: 50 });
    const hang = path.join(root, 'hang');
    holdingSide((file) => file === hang);
    const err = await pulseFs.stat(hang).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LocalNotAnsweringError);
    expect((err as Error).message).toBe('project files not answering in 0.1 s');
    expect(pulseFsLocalInFlight()).toBe(1);
    releaseAll();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pulseFsLocalInFlight()).toBe(0);
  });

  it('a call that failed with `held` (a runner call given up on) keeps its slot until `held` settles', async () => {
    configurePulseFsForTests({ mounts: [mount], callTimeoutMs: CALL_TIMEOUT_MS });
    let end!: () => void;
    const held = new Promise<void>((resolve) => { end = resolve; });
    const before = agentSide();
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, stat: async () => { throw Object.assign(new Error('no answer from the runner'), { code: 'ETIMEDOUT', held }); } } });
    try {
      for (const target of [local, path.join(mount, 'x')]) {
        expect(await pulseFs.stat(target).catch((e: unknown) => e)).toMatchObject({ name: 'PulseReadError', code: 'ETIMEDOUT' });
      }
      await tick();
      expect([pulseFsLocalInFlight(), pulseFsInFlight()]).toEqual([1, 1]);
      end();
      await tick();
      expect([pulseFsLocalInFlight(), pulseFsInFlight()]).toEqual([0, 0]);
    } finally {
      setAgentSide(before);
    }
  });

  it('a mount table that cannot be read is logged once and named in a local lane failure', async () => {
    warnings.length = 0;
    configurePulseFsForTests({ readMounts: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }, callTimeoutMs: 50 });
    const hang = path.join(mount, 'hang');
    holdingSide((file) => file === hang);
    expect(mountOf(hang)).toBeNull();
    expect(mountOf(hang)).toBeNull();
    const err = await pulseFs.stat(hang).catch((e: unknown) => e);
    expect((err as Error).message).toBe('project files not answering in 0.1 s; no mount breaker: the mount table could not be read (EACCES)');
    expect(warnings).toEqual(['the mount table could not be read (EACCES): no sshfs mount breaker until it is']);
  });

  it('the mount table failure is logged once per run of failures: again only after a read that worked', () => {
    warnings.length = 0;
    let now = 0;
    let text: string | null = null;
    configurePulseFsForTests({ now: () => now, readMounts: () => { if (text === null) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return text; } });
    const step = () => { mountOf(local); now += PULSE_FS_MOUNTS_TTL_MS; };
    step();
    step();
    expect(warnings).toHaveLength(1);
    text = '';
    step();
    text = null;
    step();
    expect(warnings).toHaveLength(2);
  });

  it('a read after a link runs in the lane of the real file: a local link into the mount uses the mount\'s slots', async () => {
    configurePulseFsForTests({ mounts: [mount], callTimeoutMs: CALL_TIMEOUT_MS });
    const real = path.join(mount, 'real.log');
    fs.writeFileSync(real, 'one\ntwo\n');
    fs.symlinkSync(real, path.join(root, 'link.log'));
    expect(await pulseFs.tail(path.join(root, 'link.log'), 4)).toBe('two\n');
    expect(pulseFsIssued().get(path.resolve(mount))).toBe(1);
  });
});

describe('absent, unreadable, refused (S5d: unreadable is never absent)', () => {
  it('an absent path is absence, and only it gives the fallback', async () => {
    // The side's own error, never "cannot be read": an absent path is not a failed read.
    for (const [read, code] of [[() => pulseFs.stat(path.join(root, 'missing')), 'ENOENT'], [() => pulseFs.list(path.join(local, 'x')), 'ENOTDIR']] as const) {
      const err = await read().catch((e: unknown) => e);
      expect(err).toMatchObject({ code });
      expect(err).not.toBeInstanceOf(PulseReadError);
    }
    expect(orAbsent(false)(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))).toBe(false);
    expect(orAbsent(false)(Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }))).toBe(false);
    for (const err of [new MountBusyError(mount), new LocalBusyError(), new PulseReadError(local, Object.assign(new Error('x'), { code: 'EACCES' }))]) {
      expect(() => orAbsent(false)(err)).toThrow(err);
    }
  });

  it.skipIf(asRoot)('a folder or a file with no read permission cannot be read, with its code', async () => {
    const closed = path.join(root, 'closed');
    fs.mkdirSync(path.join(closed, 'in'), { recursive: true });
    fs.writeFileSync(path.join(root, 'secret.log'), 'x');
    fs.chmodSync(path.join(root, 'secret.log'), 0o000);
    fs.chmodSync(closed, 0o000);
    try {
      for (const read of [() => pulseFs.list(closed), () => pulseFs.stat(path.join(closed, 'in')), () => pulseFs.tail(path.join(root, 'secret.log'), 10),
        () => pulseFs.readFile(path.join(root, 'secret.log'))]) {
        const err = await read().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(PulseReadError);
        expect(err).toMatchObject({ code: 'EACCES', message: expect.stringMatching(/ cannot be read \(EACCES\)$/) });
      }
    } finally {
      fs.chmodSync(closed, 0o755);
    }
  });

  it('a FIFO in place of a log is refused at once, never a read that hangs', async () => {
    const fifo = path.join(root, 'gate.log');
    execFileSync('mkfifo', [fifo]);
    const err = await pulseFs.tail(fifo, 10).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'PulseReadError', code: 'refused: not-a-file', message: `${fifo} cannot be read (refused: not-a-file)` });
  });

  it('a refusal that a runner sent names its reason too (it carries only its code and message)', async () => {
    const file = path.join(root, 'gate.log');
    fs.writeFileSync(file, 'x');
    const sent = Object.assign(new Error('path refused: not-a-file'), { code: 'path-outside-root' });
    const before = agentSide();
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, tail: async () => { throw sent; } } });
    const err = await pulseFs.tail(file, 10).catch((e: unknown) => e).finally(() => setAgentSide(before));
    expect(err).toMatchObject({ name: 'PulseReadError', code: 'refused: not-a-file', message: `${file} cannot be read (refused: not-a-file)` });
  });

  it('a link in the last part is followed, as before; a link into the server\'s state is refused', async () => {
    fs.writeFileSync(path.join(root, 'real.log'), 'one\ntwo\n');
    fs.symlinkSync(path.join(root, 'real.log'), path.join(root, 'link.log'));
    expect(await pulseFs.tail(path.join(root, 'link.log'), 4)).toBe('two\n');
    expect(await pulseFs.readFile(path.join(root, 'link.log'))).toBe('one\ntwo\n');
    expect(await pulseFs.stat(path.join(root, 'link.log'))).toMatchObject({ kind: 'file', size: 8 });
    fs.mkdirSync(serverStateDir(), { recursive: true });
    const state = path.join(serverStateDir(), 'pulse-test-secret');
    fs.writeFileSync(state, 'token');
    try {
      fs.symlinkSync(state, path.join(root, 'state.log'));
      for (const read of [() => pulseFs.tail(path.join(root, 'state.log'), 10), () => pulseFs.readFile(path.join(root, 'state.log'))]) {
        expect(await read().catch((e: unknown) => e)).toMatchObject({ name: 'PulseReadError', code: expect.stringMatching(/^refused: /) });
      }
    } finally {
      fs.rmSync(state);
    }
  });

  it('a whole read is bounded; past the bound it fails, never a cut text', async () => {
    const big = path.join(root, 'landings.log');
    fs.writeFileSync(big, Buffer.alloc(PULSE_TEXT_MAX_BYTES + 1, 'a'));
    expect(await pulseFs.readFile(big).catch((e: unknown) => e)).toMatchObject({ name: 'PulseReadError', code: 'agent-file-too-large' });
    fs.truncateSync(big, 3 * 512 * 1024 + 7);
    expect((await pulseFs.readFile(big)).length).toBe(3 * 512 * 1024 + 7);
  });
});
