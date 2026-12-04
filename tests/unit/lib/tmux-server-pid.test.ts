import { promisify } from 'util';
import { afterEach, describe, expect, it, vi } from 'vitest';

// #212 r1 (3): the tmux server's pid is a part of the reaper's protected set. Only tmux's own word that no server runs
// (no socket, or a socket no server answers) is no server; any other failure is unknown, and then the reaper signals
// nothing.

type TAnswer = () => Promise<{ stdout: string; stderr: string }>;
/** `next` answers every tmux call; `queue`, when set, answers the calls in order before it. `calls` counts them. */
const answer = vi.hoisted(() => ({ next: null as null | TAnswer, queue: [] as TAnswer[], calls: 0 }));

vi.mock('@/lib/child-process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/child-process')>();
  const real = promisify(actual.execFile) as (...a: unknown[]) => Promise<unknown>;
  const execFile = Object.assign(vi.fn(), {
    [promisify.custom]: (file: string, ...rest: unknown[]) => {
      if (file !== 'tmux' || (!answer.next && !answer.queue.length)) return real(file, ...rest);
      answer.calls += 1;
      return (answer.queue.shift() ?? answer.next!)();
    },
  });
  return { ...actual, execFile };
});

const { getTmuxServerPid } = await import('@/lib/tmux');

const failure = (code: unknown, stderr: string, extra: Record<string, unknown> = {}) =>
  async () => { throw Object.assign(new Error('tmux failed'), { code, stderr, killed: false, signal: null, ...extra }); };

afterEach(() => { answer.next = null; answer.queue = []; answer.calls = 0; });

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
    ['another error text', failure(1, 'lost server\n')],
    ['a timeout', failure(null, '', { killed: true, signal: 'SIGTERM' })],
    ['no tmux', failure('ENOENT', '')],
    ['an answer that is no pid', async () => ({ stdout: '\n', stderr: '' })],
    ['pid 1', async () => ({ stdout: '1\n', stderr: '' })],
  ])('%s is unknown, never no server', async (_name, next) => {
    answer.next = next;
    expect(await getTmuxServerPid()).toBe('unknown');
  });

  // #212 r2 (1), #202's rule: "server exited unexpectedly" comes straight after the last session is killed (64 of 300
  // reads), and says nothing yet; tmux is asked again, at most 3 more times, 50 ms apart.
  describe('a server that exited during the call', () => {
    const exited = failure(1, 'server exited unexpectedly\n');

    it('is asked again: the next answer decides (a pid)', async () => {
      answer.queue = [exited, async () => ({ stdout: '4242\n', stderr: '' })];
      expect(await getTmuxServerPid()).toBe(4242);
      expect(answer.calls).toBe(2);
    });

    it('is asked again: the next answer decides (no server)', async () => {
      answer.queue = [exited, exited, failure(1, 'error connecting to /tmp/tmux-1000/purple (No such file or directory)\n')];
      expect(await getTmuxServerPid()).toBeNull();
      expect(answer.calls).toBe(3);
    });

    it('when that stays the answer, unknown after 4 reads', async () => {
      answer.next = exited;
      expect(await getTmuxServerPid()).toBe('unknown');
      expect(answer.calls).toBe(4);
    });
  });
});
