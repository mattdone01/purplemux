import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import type { FSWatcher } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side';
import { localWatchWith } from '@/lib/agent-side/local-watch';
import type { TWatchFn } from '@/lib/agent-side/local-watch';

// S5b2: the agent side's watch (S5 Q2 ruling (a): content-free events) and signal calls. The local side is fs.watch and
// process.kill; a runner answers the same calls in service-user mode (S5c).

const side = LOCAL_AGENT_SIDE;
let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-watch-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const until = async (check: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** A fake fs.watch: the test fires its events and errors by hand. */
const fakeWatch = () => {
  const made: { path: string; emit: (event: string, filename: string | null) => void; watcher: FSWatcher; closed: boolean }[] = [];
  const watchFn: TWatchFn = (p, listener) => {
    const emitter = new EventEmitter() as unknown as FSWatcher;
    const entry = { path: p, emit: listener, watcher: emitter, closed: false };
    (emitter as unknown as { close: () => void }).close = () => { entry.closed = true; };
    made.push(entry);
    return emitter;
  };
  return { watchFn, made };
};

describe('LocalAgentSide.watch: the request', () => {
  it.each([
    ['a relative path', { path: 'rel/dir', kind: 'dir' as const }],
    ['a path with ..', { path: '/tmp/../etc', kind: 'dir' as const }],
    ['a NUL byte', { path: '/tmp/a\0b', kind: 'file' as const }],
    ['an unknown kind', { path: '/tmp', kind: 'socket' as unknown as 'dir' }],
    ['a name with /', { path: '/tmp', kind: 'dir' as const, name: 'a/b' }],
    ['a name ..', { path: '/tmp', kind: 'dir' as const, name: '..' }],
    ['a name on a file watch', { path: '/tmp/x', kind: 'file' as const, name: 'x' }],
  ])('refuses %s in ready, before any watch', async (_why, request) => {
    const { watchFn, made } = fakeWatch();
    const handle = localWatchWith(watchFn)(request, { onChange: () => {} });
    await expect(handle.ready).rejects.toThrow(TypeError);
    expect(made).toEqual([]);
  });

  it('rejects ready with ENOENT for a missing path', async () => {
    const handle = side.watch({ path: path.join(dir, 'missing'), kind: 'dir' }, { onChange: () => {} });
    await expect(handle.ready).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('LocalAgentSide.watch: events', () => {
  it('a file watch calls onChange with no argument when the file changes', async () => {
    const file = path.join(dir, 'a.jsonl');
    await fs.writeFile(file, '');
    const calls: unknown[][] = [];
    const handle = side.watch({ path: file, kind: 'file' }, { onChange: (...args: unknown[]) => { calls.push(args); } });
    await handle.ready;
    await fs.appendFile(file, '{"x":1}\n');
    await until(() => calls.length > 0);
    expect(calls[0]).toEqual([]);
    handle.close();
  });

  it('a dir watch with a name fires for that entry only', async () => {
    const { watchFn, made } = fakeWatch();
    const onChange = vi.fn();
    const handle = localWatchWith(watchFn)({ path: dir, kind: 'dir', name: 'cache.json' }, { onChange });
    await handle.ready;
    made[0].emit('rename', 'other.json');
    made[0].emit('change', null);
    expect(onChange).not.toHaveBeenCalled();
    made[0].emit('change', 'cache.json');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith();
  });

  it('a dir watch with a name fires on a real write of that entry', async () => {
    const onChange = vi.fn();
    const handle = side.watch({ path: dir, kind: 'dir', name: 'cache.json' }, { onChange });
    await handle.ready;
    await fs.writeFile(path.join(dir, 'cache.json'), '{}');
    await until(() => onChange.mock.calls.length > 0);
    handle.close();
  });

  it('a dir watch with no name fires for every entry', async () => {
    const { watchFn, made } = fakeWatch();
    const onChange = vi.fn();
    await localWatchWith(watchFn)({ path: dir, kind: 'dir' }, { onChange }).ready;
    made[0].emit('rename', 'a');
    made[0].emit('change', null);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('close ends the watch: the watcher closes and no handler runs after it', async () => {
    const { watchFn, made } = fakeWatch();
    const onChange = vi.fn();
    const onLost = vi.fn();
    const handle = localWatchWith(watchFn)({ path: dir, kind: 'dir' }, { onChange, onLost });
    await handle.ready;
    handle.close();
    expect(made[0].closed).toBe(true);
    made[0].emit('change', 'a');
    made[0].watcher.emit('error', new Error('late'));
    expect(onChange).not.toHaveBeenCalled();
    expect(onLost).not.toHaveBeenCalled();
  });

  it('an error closes the watcher and calls onLost once; no change after it', async () => {
    const { watchFn, made } = fakeWatch();
    const onChange = vi.fn();
    const onLost = vi.fn();
    await localWatchWith(watchFn)({ path: dir, kind: 'dir' }, { onChange, onLost }).ready;
    made[0].watcher.emit('error', new Error('EPERM'));
    made[0].watcher.emit('error', new Error('again'));
    made[0].emit('change', 'a');
    expect(made[0].closed).toBe(true);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('an error with no onLost is still handled (no unhandled error event)', async () => {
    const { watchFn, made } = fakeWatch();
    await localWatchWith(watchFn)({ path: dir, kind: 'dir' }, { onChange: () => {} }).ready;
    expect(() => made[0].watcher.emit('error', new Error('x'))).not.toThrow();
    expect(made[0].closed).toBe(true);
  });
});

describe('LocalAgentSide.signal', () => {
  it.each([
    ['pid 0 (the own group)', 0],
    ['pid 1', 1],
    ['a negative pid', -5],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
  ])('refuses %s before any kill', async (_why, pid) => {
    const kill = vi.spyOn(process, 'kill');
    await expect(side.signal({ pid, signal: 'SIGTERM' })).rejects.toThrow(TypeError);
    expect(kill).not.toHaveBeenCalled();
    kill.mockRestore();
  });

  it('refuses a signal outside the list', async () => {
    const kill = vi.spyOn(process, 'kill');
    await expect(side.signal({ pid: 4242, signal: 'SIGHUP' as unknown as 'SIGTERM' })).rejects.toThrow(TypeError);
    expect(kill).not.toHaveBeenCalled();
    kill.mockRestore();
  });

  it('sends to the pid, or to the group it leads', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await side.signal({ pid: 4242, signal: 'SIGCONT' });
    await side.signal({ pid: 4242, signal: 'SIGKILL', group: true });
    expect(kill.mock.calls).toEqual([[4242, 'SIGCONT'], [-4242, 'SIGKILL']]);
    kill.mockRestore();
  });

  it('rejects with the errno error (ESRCH) for a process that is gone', async () => {
    const child = spawn('true');
    await new Promise((resolve) => child.on('exit', resolve));
    await expect(side.signal({ pid: child.pid as number, signal: 'SIGTERM' })).rejects.toMatchObject({ code: 'ESRCH' });
  });

  it('a group signal ends a real process group', async () => {
    const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.on('exit', (_code, sig) => resolve(sig)));
    await side.signal({ pid: child.pid as number, signal: 'SIGTERM', group: true });
    expect(await exited).toBe('SIGTERM');
  });
});
