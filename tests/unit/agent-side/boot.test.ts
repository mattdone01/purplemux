import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import { bootAgentSide, reportServerThreadpool, serverProcessLanes, startServiceUserAgentSide, stopServiceUserAgentSide } from '@/lib/agent-side/boot';
import { FsLanes } from '@/lib/agent-side/runner-fs-lanes';
import { runnerThreads, SERVER_POOL_ENV, SERVER_THREAD_BUDGETS, serverThreads } from '@/lib/agent-side/thread-budgets';
import { MountTable } from '@/lib/mount-table';
import { LOCAL_ENTRY, loadLocalAgentSide, localEntryOf } from '@/lib/agent-side/load-local';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { isAgentSideDown, REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';
import type { IRunnerServer } from '@/lib/agent-side/runner-server';
import type { IAgentSide } from '@/lib/agent-side/types';

// The agent side at start (S5d consult ruling (A)): single-user mode loads the local side at run time; service-user mode
// never loads it, and puts the runner side in place once, for the server's life.

const SINGLE = {};
const SERVICE = { PMUX_AGENT_USER: 'pmux-agents' };
const fakeSide = { kind: 'local' } as IAgentSide;

afterEach(async () => {
  await stopServiceUserAgentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
});

describe('bootAgentSide', () => {
  it('single-user mode: loads the local side and puts it in place, its files and watch in the server\'s lanes (later_local_hung_fs)', async () => {
    setAgentSide(null);
    const stat = vi.fn(async () => ({ size: 1 }));
    const exec = vi.fn();
    const local = { kind: 'local', files: { stat }, exec, watch: vi.fn() } as unknown as IAgentSide;
    const runs: string[] = [];
    const lanes = new FsLanes({ budgets: { files: 1, tails: 1 } });
    const run = lanes.run.bind(lanes);
    vi.spyOn(lanes, 'run').mockImplementation(((cls: 'files' | 'tails', target: string, call: () => Promise<unknown>) => {
      runs.push(`${cls} ${target}`);
      return run(cls, target, call);
    }) as never);
    let laneEnv: unknown = null;
    const side = bootAgentSide(SINGLE, () => local, (env) => { laneEnv = env; return lanes; });
    expect(laneEnv).toBe(SINGLE);
    expect(agentSide()).toBe(side);
    expect(side).not.toBe(local);
    expect(side?.kind).toBe('local');
    // A file call goes through its lane; exec is the local side's own (no lane).
    await side?.files.stat('/srv/x');
    expect(runs).toEqual(['files /srv/x']);
    expect(stat).toHaveBeenCalledWith('/srv/x', undefined);
    expect(side?.exec).toBe(exec);
  });

  it('single-user mode by default: the server\'s own lanes, from the pool it started with', () => {
    setAgentSide(null);
    const side = bootAgentSide({ ...SINGLE, ...SERVER_POOL_ENV }, () => fakeSide);
    expect(side?.kind).toBe('local');
    expect(Object.getPrototypeOf(side)).toBe(fakeSide);
  });

  it('service-user mode: never loads the local side, and the refusing side stays', () => {
    setAgentSide(null);
    let loaded = false;
    expect(bootAgentSide(SERVICE, () => { loaded = true; return fakeSide; })).toBeNull();
    expect(loaded).toBe(false);
    expect(agentSide()).toBe(REFUSING_AGENT_SIDE);
  });
});

describe('startServiceUserAgentSide', () => {
  const fakeServer = () => {
    const state = { closed: 0, starts: 0 };
    const side = { kind: 'runner' } as unknown as IRunnerServer['side'];
    const server = { side, close: async () => { state.closed += 1; } } as unknown as IRunnerServer;
    const start = () => { state.starts += 1; return server; };
    return { state, server, side, start };
  };

  it('single-user mode: starts nothing', () => {
    const { state, start } = fakeServer();
    expect(startServiceUserAgentSide(() => {}, SINGLE, start)).toBeNull();
    expect(state.starts).toBe(0);
    expect(agentSide()).toBe(LOCAL_AGENT_SIDE);
  });

  it('service-user mode: puts the runner side in place once; stop closes it and the refusing side comes back', async () => {
    const { state, server, side, start } = fakeServer();
    expect(startServiceUserAgentSide(() => {}, SERVICE, start)).toBe(server);
    expect(startServiceUserAgentSide(() => {}, SERVICE, start)).toBe(server);
    expect(state.starts).toBe(1);
    expect(agentSide()).toBe(side);
    await stopServiceUserAgentSide();
    expect(state.closed).toBe(1);
    expect(agentSide()).toBe(REFUSING_AGENT_SIDE);
    await stopServiceUserAgentSide();
    expect(state.closed).toBe(1);
  });

  it('service-user mode with no usable gate: nothing listens, and every call refuses', async () => {
    setAgentSide(null);
    expect(startServiceUserAgentSide(() => {}, SERVICE, () => null)).toBeNull();
    await expect(agentSide().exec({ file: 'true', args: [], timeoutMs: 1_000, maxBuffer: 10 })).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
  });
});

describe('the refusing side', () => {
  it('every call refuses ENOAGENTSIDE, a watch included: its ready rejects and no handler runs (#141 merge)', async () => {
    const side = REFUSING_AGENT_SIDE;
    await expect(side.exec({ file: 'true', args: [], timeoutMs: 1_000, maxBuffer: 10 })).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    await expect(side.signal({ pid: 4242, signal: 'SIGTERM' })).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    expect(() => side.process({ file: 'true', args: [] })).toThrow(expect.objectContaining({ code: 'ENOAGENTSIDE' }));
    expect(() => side.pty({ file: 'sh', args: [], cols: 80, rows: 24 })).toThrow(expect.objectContaining({ code: 'ENOAGENTSIDE' }));
    for (const call of Object.values(side.files) as Array<(...args: never[]) => Promise<unknown>>) {
      await expect(call()).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    }
    const onChange = vi.fn();
    const onLost = vi.fn();
    const watch = side.watch({ path: '/tmp', kind: 'dir' }, { onChange, onLost });
    const refused = await watch.ready.then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'ENOAGENTSIDE' });
    expect(isAgentSideDown(refused)).toBe(true);
    watch.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(onChange).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();
  });
});

describe('loadLocalAgentSide', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-load-local-'));
    dirs.push(dir);
    return dir;
  };

  // tsx loads local.ts with the '@' paths; vitest's own require does not, so this test checks the choice of file.
  // tests/unit/build/no-spawn.test.ts starts the real entry under tsx.
  it('from the source tree: local.ts beside it', () => {
    const dir = path.resolve(__dirname, '../../../src/lib/agent-side');
    expect(localEntryOf(dir)).toBe(path.join(dir, 'local.ts'));
  });

  it('from a bundle: the agent-local entry beside it wins', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, LOCAL_ENTRY), "exports.LOCAL_AGENT_SIDE = { kind: 'local', marker: 'bundle' };\n");
    expect((loadLocalAgentSide(dir) as IAgentSide & { marker?: string }).marker).toBe('bundle');
  });

  it('an entry with no local side is an error, not a quiet start', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, LOCAL_ENTRY), "exports.LOCAL_AGENT_SIDE = { kind: 'runner' };\n");
    expect(() => loadLocalAgentSide(dir)).toThrow(/holds no local agent side/);
  });
});

describe('reportServerThreadpool (server.ts, at its start)', () => {
  it('single-user mode on a pool under the need: one line with the rows the lanes got', () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    expect(reportServerThreadpool((event, fields) => lines.push([event, fields]), {})).toBe(true);
    expect(lines).toEqual([['server-threadpool-small', { size: 4, need: 64, budgets: { files: 1, tails: 1, server: 1 } }]]);
  });

  it('with the key, or in service-user mode (no lanes in the server): nothing', () => {
    const lines: string[] = [];
    expect(reportServerThreadpool((event) => lines.push(event), SERVER_POOL_ENV)).toBe(false);
    expect(reportServerThreadpool((event) => lines.push(event), { PMUX_AGENT_USER: 'pmux-agents' })).toBe(false);
    expect(lines).toEqual([]);
  });
});

describe('serverProcessLanes', () => {
  it('a server started with its pool of 64: no small-pool line, and the files row holds 32 calls in all mounts', async () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    const lanes = serverProcessLanes(SERVER_POOL_ENV, (event, fields) => lines.push([event, fields]));
    expect(lines).toEqual([]);
    // 9 mounts of 4 slots hold 36 calls, but the files row holds 32: the 33rd waits.
    const table = new MountTable({ ttlMs: 60_000, read: () => Array.from({ length: 9 }, (_, n) => `d /m${n} ext4 rw 0 0`).join('\n') });
    const counted = new FsLanes({ budgets: serverThreads(SERVER_POOL_ENV).budgets, table, process: 'server' });
    const holds: Array<() => void> = [];
    const calls = Array.from({ length: 33 }, (_, n) => counted.run('files', `/m${n % 9}/f`, () => new Promise<void>((resolve) => holds.push(resolve))));
    await Promise.resolve();
    expect(holds).toHaveLength(SERVER_THREAD_BUDGETS.files);
    let settled = 0;
    void Promise.allSettled(calls).then(() => { settled = 1; });
    while (settled === 0) {
      holds.splice(0).forEach((release) => release());
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(lanes).toBeInstanceOf(FsLanes);
  });

  it('at pool 32 the booted lanes hold the server rows (files 15, tails 7), not the runner\'s (7, 4), counted in flight', async () => {
    const env = { UV_THREADPOOL_SIZE: '32' };
    const rows = serverThreads(env).budgets;
    expect({ files: rows.files, tails: rows.tails }).toEqual({ files: 15, tails: 7 });
    // the runner's joined table (later_runner_proc: procs 64 and finds 8 beside files and tails) scales to this at 32
    expect(runnerThreads(env).budgets).toEqual({ files: 7, tails: 4, procs: 15, finds: 2 });
    // 9 mounts of 4 slots hold 36 calls: only the class row bounds the count.
    const table = new MountTable({ ttlMs: 60_000, read: () => Array.from({ length: 9 }, (_, n) => `d /m${n} ext4 rw 0 0`).join('\n') });
    const lanes = serverProcessLanes(env, () => {}, table);
    for (const cls of ['files', 'tails'] as const) {
      const holds: Array<() => void> = [];
      const calls = Array.from({ length: 20 }, (_, n) => lanes.run(cls, `/m${n % 9}/f`, () => new Promise<void>((resolve) => holds.push(resolve))));
      await Promise.resolve();
      expect({ cls, inFlight: holds.length }).toEqual({ cls, inFlight: rows[cls] });
      let settled = false;
      void Promise.allSettled(calls).then(() => { settled = true; });
      while (!settled) {
        holds.splice(0).forEach((release) => release());
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
  });

  it('a server started with no key (libuv\'s pool of 4): the lanes get 1 file call and 1 tail, and log nothing at boot', async () => {
    const lines: Array<[string, Record<string, unknown>]> = [];
    const lanes = serverProcessLanes({}, (event, fields) => lines.push([event, fields]));
    // A CLI script that loads the agent side boots these lanes too: the pool line is the server's, at its start.
    expect(lines).toEqual([]);
    expect(lanes.rows).toEqual({ files: 1, tails: 1 });
    let release: () => void = () => {};
    const first = lanes.run('files', '/a', () => new Promise<void>((resolve) => { release = resolve; }));
    let second = false;
    const next = lanes.run('files', '/b', async () => { second = true; });
    await Promise.resolve();
    expect(second).toBe(false);
    release();
    await Promise.all([first, next]);
    expect(second).toBe(true);
  });

  it('a mount that stops answering logs server-mount-not-answering, never a runner line', async () => {
    vi.useFakeTimers();
    try {
      const lines: string[] = [];
      const lanes = serverProcessLanes(SERVER_POOL_ENV, (event) => lines.push(event));
      void lanes.run('files', '/', () => new Promise(() => {})).catch(() => {});
      await vi.advanceTimersByTimeAsync(5_001);
      expect(lines).toContain('server-mount-not-answering');
      expect(lines.some((line) => line.startsWith('runner-'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
