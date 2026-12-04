import { promisify } from 'util';
import { afterEach, describe, expect, it, vi } from 'vitest';

// #212 r1 (3): the tmux server's pid is a part of the reaper's protected set. Only tmux's own word that no server runs
// (no socket, or a socket no server answers) is no server; any other failure is unknown, and then the reaper signals
// nothing.

const answer = vi.hoisted(() => ({ next: null as null | (() => Promise<{ stdout: string; stderr: string }>) }));

vi.mock('@/lib/child-process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/child-process')>();
  const real = promisify(actual.execFile) as (...a: unknown[]) => Promise<unknown>;
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: (file: string, ...rest: unknown[]) => (file === 'tmux' && answer.next ? answer.next() : real(file, ...rest)),
  });
  return { ...actual, execFile };
});

const { getTmuxServerPid } = await import('@/lib/tmux');

const failure = (code: unknown, stderr: string, extra: Record<string, unknown> = {}) =>
  async () => { throw Object.assign(new Error('tmux failed'), { code, stderr, killed: false, signal: null, ...extra }); };

afterEach(() => { answer.next = null; });

describe('getTmuxServerPid', () => {
  it('a pid that tmux names', async () => {
    answer.next = async () => ({ stdout: '4242\n', stderr: '' });
    expect(await getTmuxServerPid()).toBe(4242);
  });

  // tmux 3.6 client.c: ECONNREFUSED (a socket with no server) prints "no server running on"; any other connect error
  // prints "error connecting to <path> (<strerror>)". No socket file (ENOENT) is no server too (measured: tmux 3.6).
  it.each([
    ['"no server running" (a stale socket)', 'no server running on /tmp/tmux-1000/purple\n'],
    ['no socket file', 'error connecting to /tmp/tmux-1000/purple (No such file or directory)\n'],
  ])('tmux\'s own %s: no server (null)', async (_name, stderr) => {
    answer.next = failure(1, stderr);
    expect(await getTmuxServerPid()).toBeNull();
  });

  it.each([
    ['another connect error', failure(1, 'error connecting to /tmp/tmux-1000/purple (Permission denied)\n')],
    ['no socket file, but tmux was killed', failure(1, 'error connecting to /tmp/tmux-1000/purple (No such file or directory)\n', { killed: true })],
    ['another error text', failure(1, 'server exited unexpectedly\n')],
    ['a timeout', failure(null, '', { killed: true, signal: 'SIGTERM' })],
    ['no tmux', failure('ENOENT', '')],
    ['an answer that is no pid', async () => ({ stdout: '\n', stderr: '' })],
    ['pid 1', async () => ({ stdout: '1\n', stderr: '' })],
  ])('%s is unknown, never no server', async (_name, next) => {
    answer.next = next;
    expect(await getTmuxServerPid()).toBe('unknown');
  });
});
