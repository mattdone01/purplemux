import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import { RUNNER_MOUNT_LANE_MAX, RUNNER_THREAD_BUDGETS } from '@/lib/agent-side/runner-budgets';
import {
  FsLanes,
  isLaneRefusal,
  lanedFiles,
  lanedSide,
  lanedWatch,
  RUNNER_LANE_QUEUE_MS,
  RUNNER_LANE_STUCK_MS,
  type TLaneClass,
} from '@/lib/agent-side/runner-fs-lanes';
import { AGENT_FS_BUSY, AGENT_FS_NOT_ANSWERING, type IAgentFiles, type IAgentSide, type IAgentWatch } from '@/lib/agent-side/types';
import { MountTable } from '@/lib/mount-table';

// The runner's mount lanes (later_runner_hung_fs). Fake timers and calls that end when a test says: a call is "hung"
// until the test resolves it, as a call on a stopped sshfs mount waits in the kernel.

type TLog = [string, Record<string, unknown>];

interface IGate<T = string> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

const gate = <T = string>(): IGate<T> => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
};

/** The settled state of a promise now, after the microtasks run. */
const state = async <T>(promise: Promise<T>): Promise<{ ok: T } | { error: { code?: string; message: string } } | 'pending'> => {
  let out: { ok: T } | { error: { code?: string; message: string } } | 'pending' = 'pending';
  promise.then((ok) => (out = { ok }), (error: { code?: string; message: string }) => (out = { error }));
  await vi.advanceTimersByTimeAsync(0);
  return out;
};

const table = (...mounts: string[]): MountTable => {
  const fixed = new MountTable({ ttlMs: 60_000 });
  fixed.configure({ mounts: ['/', ...mounts], type: 'ext4' });
  return fixed;
};

let logs: TLog[];
const lanesOf = (options: Partial<ConstructorParameters<typeof FsLanes>[0]> = {}): FsLanes =>
  new FsLanes({
    budgets: RUNNER_THREAD_BUDGETS,
    table: table('/mnt/far', '/mnt/near'),
    log: (event, fields) => logs.push([event, fields]),
    now: () => Date.now(),
    ...options,
  });

/** Starts a call in `cls` on `target` that ends when its gate does; `ran` says whether the call body started. */
const hold = (lanes: FsLanes, cls: TLaneClass, target: string) => {
  const g = gate();
  const call = { ran: false, gate: g, result: undefined as unknown as Promise<string> };
  call.result = lanes.run(cls, target, () => {
    call.ran = true;
    return g.promise;
  });
  call.result.catch(() => {});
  return call;
};

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-04T20:00:00Z') });
  logs = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a lane: a mount and a class', () => {
  it(`runs at most ${RUNNER_MOUNT_LANE_MAX} calls of a class on one mount; the next waits and starts when one ends`, async () => {
    const lanes = lanesOf();
    const calls = Array.from({ length: RUNNER_MOUNT_LANE_MAX + 1 }, () => hold(lanes, 'files', '/mnt/far/a'));
    await state(calls[0].result);
    expect(calls.map((call) => call.ran)).toEqual([true, true, true, true, false]);
    expect(lanes.inFlight('files')).toBe(4);
    calls[0].gate.resolve('done');
    expect(await state(calls[0].result)).toEqual({ ok: 'done' });
    expect(calls[4].ran).toBe(true);
    // Another mount and the other class on the same mount have their own lanes.
    expect(hold(lanes, 'files', '/mnt/near/b').ran).toBe(true);
    expect(hold(lanes, 'tails', '/mnt/far/c').ran).toBe(true);
    expect(hold(lanes, 'files', '/home/agent/d').ran).toBe(true);
  });

  it('a class runs at most its row in all mounts; past it a call waits', async () => {
    const lanes = lanesOf({ budgets: { files: 6, tails: 16 }, table: table('/m1', '/m2', '/m3') });
    const calls = [...Array.from({ length: 4 }, () => hold(lanes, 'files', '/m1/x')), ...Array.from({ length: 3 }, () => hold(lanes, 'files', '/m2/x'))];
    const other = hold(lanes, 'files', '/m3/x');
    expect(calls.map((call) => call.ran)).toEqual([true, true, true, true, true, true, false]);
    expect(other.ran).toBe(false);
    expect(lanes.inFlight('files')).toBe(6);
    // The tails row is apart.
    expect(hold(lanes, 'tails', '/m3/y').ran).toBe(true);
    calls[0].gate.resolve('x');
    await state(calls[0].result);
    // In order: the first waiter whose lane has room (m2's third call) takes the class slot.
    expect(calls[6].ran).toBe(true);
    expect(other.ran).toBe(false);
  });

  it('a call that waits past the queue bound is refused EFSBUSY and never runs', async () => {
    const lanes = lanesOf({ stuckMs: 600_000 });
    const held = Array.from({ length: 4 }, () => hold(lanes, 'files', '/mnt/far/a'));
    const waiting = hold(lanes, 'files', '/mnt/far/b');
    await vi.advanceTimersByTimeAsync(RUNNER_LANE_QUEUE_MS - 1);
    expect(await state(waiting.result)).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(await state(waiting.result)).toEqual({ error: expect.objectContaining({ code: AGENT_FS_BUSY, message: '/mnt/far: no files slot came free in 5000 ms' }) });
    held[0].gate.resolve('x');
    await state(held[0].result);
    expect(waiting.ran).toBe(false);
    expect(lanes.inFlight('files')).toBe(3);
  });

  it('a call body that throws rejects with its error and frees its slot', async () => {
    const lanes = lanesOf({ budgets: { files: 1, tails: 1 } });
    const thrown = lanes.run('files', '/mnt/far/a', () => {
      throw Object.assign(new Error('bad'), { code: 'EINVAL' });
    });
    expect(await state(thrown)).toEqual({ error: expect.objectContaining({ code: 'EINVAL' }) });
    expect(lanes.inFlight('files')).toBe(0);
    expect(hold(lanes, 'files', '/mnt/far/b').ran).toBe(true);
  });
});

describe('the breaker: a mount that does not answer', () => {
  it(`a call in flight past ${RUNNER_LANE_STUCK_MS} ms marks its mount; every new call there is refused at once, of either class`, async () => {
    const lanes = lanesOf();
    const held = Array.from({ length: RUNNER_MOUNT_LANE_MAX }, () => hold(lanes, 'files', '/mnt/far/a'));
    const queued = hold(lanes, 'files', '/mnt/far/e');
    await vi.advanceTimersByTimeAsync(RUNNER_LANE_STUCK_MS - 1);
    expect(held.every((call) => call.ran)).toBe(true);
    expect(await state(queued.result)).toBe('pending');
    expect(lanes.notAnsweringMounts()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(logs).toContainEqual(['runner-mount-not-answering', { mount: '/mnt/far', since: '2026-12-04T20:00:05Z', stuckMs: 5000 }]);
    // The call that waited for a slot there is refused when the mount is marked, not at its queue bound.
    expect(await state(queued.result)).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING }) });
    expect(queued.ran).toBe(false);
    for (const cls of ['files', 'tails'] as const) {
      expect(await state(lanes.run(cls, '/mnt/far/z', async () => 'never'))).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING, message: '/mnt/far not answering since 2026-12-04T20:00:05Z' }) });
    }
    expect(lanes.notAnsweringMounts()).toEqual([{ mount: '/mnt/far', since: Date.parse('2026-12-04T20:00:05Z') }]);
    // Other mounts are served.
    expect(await state(lanes.run('files', '/mnt/near/a', async () => 'near'))).toEqual({ ok: 'near' });
    expect(await state(lanes.run('files', '/home/agent/a', async () => 'home'))).toEqual({ ok: 'home' });
    // A hung mount holds at most the lane's threads.
    expect(lanes.inFlight('files')).toBe(4);
  });

  it('a slow call that ends at 6 s heals the mount, and the next call is served (lead ruling 5)', async () => {
    const lanes = lanesOf();
    const slow = hold(lanes, 'files', '/mnt/far/a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await state(lanes.run('files', '/mnt/far/b', async () => 'x'))).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING }) });
    await vi.advanceTimersByTimeAsync(1_000);
    slow.gate.resolve('late');
    expect(await state(slow.result)).toEqual({ ok: 'late' });
    expect(logs).toContainEqual(['runner-mount-answering', { mount: '/mnt/far', afterMs: 1_000 }]);
    expect(lanes.notAnsweringMounts()).toEqual([]);
    expect(await state(lanes.run('files', '/mnt/far/c', async () => 'served'))).toEqual({ ok: 'served' });
  });

  it('a call that fails late heals the mount too: an answer is an answer', async () => {
    const lanes = lanesOf();
    const slow = hold(lanes, 'files', '/mnt/far/a');
    await vi.advanceTimersByTimeAsync(5_000);
    slow.gate.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    expect(await state(slow.result)).toEqual({ error: expect.objectContaining({ code: 'ENOENT' }) });
    expect(await state(lanes.run('files', '/mnt/far/c', async () => 'served'))).toEqual({ ok: 'served' });
  });

  it('with two stuck calls, the mount heals only when both have ended', async () => {
    const lanes = lanesOf();
    const first = hold(lanes, 'files', '/mnt/far/a');
    const second = hold(lanes, 'tails', '/mnt/far/b.jsonl');
    await vi.advanceTimersByTimeAsync(5_000);
    first.gate.resolve('a');
    await state(first.result);
    expect(await state(lanes.run('files', '/mnt/far/c', async () => 'x'))).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING }) });
    expect(logs.filter(([event]) => event === 'runner-mount-answering')).toEqual([]);
    second.gate.resolve('b');
    await state(second.result);
    expect(logs.filter(([event]) => event === 'runner-mount-answering')).toEqual([['runner-mount-answering', { mount: '/mnt/far', afterMs: 0 }]]);
    expect(await state(lanes.run('files', '/mnt/far/c', async () => 'y'))).toEqual({ ok: 'y' });
    // The mark is logged once per run of not answering.
    expect(logs.filter(([event]) => event === 'runner-mount-not-answering')).toHaveLength(1);
  });

  it('a call that ends under the stuck bound marks nothing', async () => {
    const lanes = lanesOf();
    const quick = hold(lanes, 'files', '/mnt/far/a');
    await vi.advanceTimersByTimeAsync(4_999);
    quick.gate.resolve('ok');
    await state(quick.result);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lanes.notAnsweringMounts()).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('isLaneRefusal names the two codes and nothing else', () => {
    expect([AGENT_FS_NOT_ANSWERING, AGENT_FS_BUSY, 'ETIMEDOUT', 'ENOENT', undefined].map((code) => isLaneRefusal({ code }))).toEqual([true, true, false, false, false]);
    expect(isLaneRefusal(null)).toBe(false);
  });
});

describe('the mount table under the lanes', () => {
  it('a table that cannot be read puts every path in one lane, `/`, logged once', async () => {
    const lanes = new FsLanes({ budgets: RUNNER_THREAD_BUDGETS, log: (event, fields) => logs.push([event, fields]) });
    // The default table is the process's; this test swaps its reader.
    (lanes as unknown as { table: MountTable }).table.configure({ read: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }); } });
    const calls = ['/mnt/far/a', '/mnt/near/b', '/home/c', '/tmp/d', '/srv/e'].map((target) => hold(lanes, 'files', target));
    expect(calls.map((call) => call.ran)).toEqual([true, true, true, true, false]);
    expect(logs).toEqual([['runner-mount-table-unreadable', { code: 'EACCES', note: 'every path is one lane until it is read' }]]);
  });

  it('a path is keyed by its mount as named: a mount point with a space is its own lane', async () => {
    const spaced = new MountTable({ ttlMs: 60_000, read: () => '/dev/a / ext4 rw 0 0\nfar:/x /mnt/with\\040space fuse.sshfs rw 0 0\n' });
    const lanes = lanesOf({ table: spaced });
    const calls = Array.from({ length: 4 }, () => hold(lanes, 'files', '/mnt/with space/a'));
    expect(calls.every((call) => call.ran)).toBe(true);
    expect(hold(lanes, 'files', '/mnt/with space/b').ran).toBe(false);
    expect(hold(lanes, 'files', '/mnt/with/b').ran).toBe(true);
  });

  it('a lane that trips reads the table again: a mount that came up after the last read gets its own lane (#219 r1 (5))', async () => {
    let text = '/dev/a / ext4 rw 0 0\n';
    let reads = 0;
    const fresh = new MountTable({ ttlMs: 60_000, read: () => (reads += 1, text) });
    const lanes = lanesOf({ table: fresh });
    // /mnt/new is not in the table yet: its call keys to `/`, and hangs.
    hold(lanes, 'files', '/mnt/new/a');
    expect(reads).toBe(1);
    text += 'far:/x /mnt/new fuse.sshfs rw 0 0\n';
    await vi.advanceTimersByTimeAsync(RUNNER_LANE_STUCK_MS);
    expect(lanes.notAnsweringMounts().map((lane) => lane.mount)).toEqual(['/']);
    // The next call reads the table again, well inside its TTL: /mnt/new is its own lane now, and it is served.
    expect(await state(lanes.run('files', '/mnt/new/b', async () => 'own lane'))).toEqual({ ok: 'own lane' });
    expect(reads).toBe(2);
    // `/` still refuses until its stuck call ends.
    expect(await state(lanes.run('files', '/home/x', async () => 'x'))).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING }) });
  });
});

describe('lanedFiles', () => {
  it('a list gets the type of its mount from the lane\'s own table, and null when the table cannot be read', async () => {
    let broken = false;
    const mounts = new MountTable({
      ttlMs: 0,
      read: () => {
        if (broken) throw Object.assign(new Error('no'), { code: 'EACCES' });
        return '/dev/a / ext4 rw 0 0\nfar:/d /mnt/far fuse.sshfs rw 0 0\n';
      },
    });
    const lanes = lanesOf({ table: mounts });
    const list = vi.fn(async () => []);
    const files = lanedFiles({ ...LOCAL_AGENT_FILES, list }, lanes);
    await files.list('/mnt/far/x');
    await files.list('/home/y');
    broken = true;
    await files.list('/mnt/far/x');
    expect(list.mock.calls).toEqual([
      ['/mnt/far/x', { fsType: 'fuse.sshfs' }],
      ['/home/y', { fsType: 'ext4' }],
      ['/mnt/far/x', { fsType: null }],
    ]);
  });

  it('names every call of IAgentFiles (the local side\'s keys)', () => {
    const lanes = lanesOf();
    expect(Object.keys(lanedFiles(LOCAL_AGENT_FILES, lanes)).sort()).toEqual(Object.keys(LOCAL_AGENT_FILES).sort());
  });

  it('each call goes to the lane of the path it names (a rename by `to`, a link by `link`); a tail is in the tails class', async () => {
    const seen: Array<[TLaneClass, string]> = [];
    const lanes = lanesOf();
    const run = lanes.run.bind(lanes);
    vi.spyOn(lanes, 'run').mockImplementation((cls, target, call) => {
      seen.push([cls, target]);
      return run(cls, target, call);
    });
    const inner = Object.fromEntries(Object.keys(LOCAL_AGENT_FILES).map((key) => [key, vi.fn(async () => key)])) as unknown as IAgentFiles;
    const files = lanedFiles(inner, lanes);
    const rule = { root: '/r' };
    const answers = await Promise.all([
      files.read('/a/read', { maxBytes: 1 }),
      files.write('/a/write', 'x', { atomic: true }),
      files.stat('/a/stat', { follow: false }),
      files.list('/a/list'),
      files.realpath('/a/realpath'),
      files.readlink('/a/readlink'),
      files.rm('/a/rm', { force: true }),
      files.mkdir('/a/mkdir', { recursive: true }),
      files.symlink('/target', '/a/link'),
      files.rename('/from', '/a/to'),
      files.chmod('/a/chmod', 0o600),
      files.createConfined('/a/created', 'x', rule as never),
      files.tail('/a/tail', { offset: 0, maxBytes: 1, rule } as never),
    ]);
    expect(answers).toEqual(['read', 'write', 'stat', 'list', 'realpath', 'readlink', 'rm', 'mkdir', 'symlink', 'rename', 'chmod', 'createConfined', 'tail']);
    expect(seen).toEqual([
      ['files', '/a/read'], ['files', '/a/write'], ['files', '/a/stat'], ['files', '/a/list'], ['files', '/a/realpath'],
      ['files', '/a/readlink'], ['files', '/a/rm'], ['files', '/a/mkdir'], ['files', '/a/link'], ['files', '/a/to'],
      ['files', '/a/chmod'], ['files', '/a/created'], ['tails', '/a/tail'],
    ]);
    // The arguments reach the inner call as given.
    expect(inner.read).toHaveBeenCalledWith('/a/read', { maxBytes: 1 });
    expect(inner.stat).toHaveBeenCalledWith('/a/stat', { follow: false });
    expect(inner.symlink).toHaveBeenCalledWith('/target', '/a/link');
    expect(inner.rename).toHaveBeenCalledWith('/from', '/a/to');
    expect(inner.chmod).toHaveBeenCalledWith('/a/chmod', 0o600);
  });
});

describe('lanedWatch: a stat in the lane before the watch is armed', () => {
  const sideWith = (stat: (file: string) => Promise<unknown>) => {
    const armed: string[] = [];
    const closed: string[] = [];
    const side = {
      kind: 'runner',
      files: { stat },
      watch: (request: { path: string }): IAgentWatch => {
        armed.push(request.path);
        return { ready: Promise.resolve(), close: () => closed.push(request.path) };
      },
      exec: vi.fn(async () => 'exec'),
    } as unknown as IAgentSide;
    return { side, armed, closed };
  };

  it('on a mount that does not answer: ready rejects EFSHUNG and the watch is never armed', async () => {
    const lanes = lanesOf();
    hold(lanes, 'files', '/mnt/far/a');
    await vi.advanceTimersByTimeAsync(5_000);
    const { side, armed } = sideWith(async () => ({}));
    const watch = lanedWatch(side, lanes)({ path: '/mnt/far/dir', kind: 'dir' }, { onChange: () => {} });
    expect(await state(watch.ready)).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING }) });
    expect(armed).toEqual([]);
  });

  it('a stat that hangs past the stuck bound: the watch is refused once the mount is marked, and never armed', async () => {
    const lanes = lanesOf();
    const hung = gate<unknown>();
    const { side, armed } = sideWith(() => hung.promise);
    const watch = lanedWatch(side, lanes)({ path: '/mnt/far/dir', kind: 'dir' }, { onChange: () => {} });
    await vi.advanceTimersByTimeAsync(5_000);
    // Its own stat is the stuck call: the watch waits on it; a second watch there is refused at once.
    const second = lanedWatch(side, lanes)({ path: '/mnt/far/other', kind: 'dir' }, { onChange: () => {} });
    expect(await state(second.ready)).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING }) });
    watch.close();
    hung.resolve({});
    expect(await state(watch.ready)).toEqual({ ok: undefined });
    expect(armed).toEqual([]);
  });

  it('a stat that the mount answers with an error (ENOENT) arms the watch, whose own arm names the failure', async () => {
    const lanes = lanesOf();
    const { side, armed } = sideWith(async () => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    });
    const watch = lanedWatch(side, lanes)({ path: '/mnt/near/gone', kind: 'file' }, { onChange: () => {} });
    expect(await state(watch.ready)).toEqual({ ok: undefined });
    expect(armed).toEqual(['/mnt/near/gone']);
  });

  it('a healthy mount arms the watch; ready is the inner ready; close closes the inner watch', async () => {
    const lanes = lanesOf();
    const failing = Object.assign(new Error('no'), { code: 'EACCES' });
    const side = {
      files: { stat: async () => ({}) },
      watch: () => ({ ready: Promise.reject(failing), close: closeInner }),
    } as unknown as IAgentSide;
    const closeInner = vi.fn();
    const watch = lanedWatch(side, lanes)({ path: '/home/agent/x', kind: 'file' }, { onChange: () => {} });
    expect(await state(watch.ready)).toEqual({ error: failing });
    watch.close();
    expect(closeInner).toHaveBeenCalledTimes(1);
  });

  it('a watch closed before its stat answers is never armed', async () => {
    const lanes = lanesOf();
    const slow = gate<unknown>();
    const { side, armed } = sideWith(() => slow.promise);
    const watch = lanedWatch(side, lanes)({ path: '/home/agent/x', kind: 'file' }, { onChange: () => {} });
    watch.close();
    slow.resolve({});
    expect(await state(watch.ready)).toEqual({ ok: undefined });
    expect(armed).toEqual([]);
  });
});

describe('lanedSide', () => {
  it('lanes the files and the watch; every other member is the side\'s own', async () => {
    const lanes = lanesOf();
    const exec = vi.fn(async () => 'ran');
    const stat = vi.fn(async () => 'stat');
    const side = { kind: 'runner', isLive: () => true, exec, files: { ...LOCAL_AGENT_FILES, stat }, watch: vi.fn() } as unknown as IAgentSide;
    const laned = lanedSide(side, lanes);
    expect(laned.kind).toBe('runner');
    expect(laned.isLive()).toBe(true);
    expect(laned.exec).toBe(exec);
    expect(laned.files).not.toBe(side.files);
    expect(laned.watch).not.toBe(side.watch);
    // A stuck mount refuses the files, and the exec still runs.
    hold(lanes, 'files', '/mnt/far/a');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await state(laned.files.stat('/mnt/far/b'))).toEqual({ error: expect.objectContaining({ code: AGENT_FS_NOT_ANSWERING }) });
    expect(stat).not.toHaveBeenCalled();
    expect(await state(laned.exec({ file: '/bin/true', args: [], timeoutMs: 1, maxBuffer: 1 } as never))).toEqual({ ok: 'ran' });
  });
});
