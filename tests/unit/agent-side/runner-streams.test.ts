import { afterEach, describe, expect, it } from 'vitest';
import { STREAM_CREDIT_STEP } from '@/lib/agent-side/protocol';
import { startRunner } from '@/lib/agent-side/runner';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import { PTY_LOST_EXIT_CODE } from '@/lib/agent-side/runner-streams';
import type { IAgentProcess, IAgentPty } from '@/lib/agent-side/types';

// Terminals and children through the runner, end to end (S5d; design §R2-D1 F10): a server and a runner in this
// process over an abstract unix socket, with real ptys and real children on the runner's side.

const UID = process.getuid?.() ?? 0;
let pidSeq = 60_000;
const stubCred = () => ({ pid: (pidSeq += 1), uid: UID, gid: 0 });
const log = () => {};

let n = 0;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const waitFor = async (check: () => boolean, ms = 5_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const serve = async (): Promise<{ server: IRunnerServer; path: string }> => {
  n += 1;
  const path = `\0pmux-s5d-test-${process.pid}-${n}`;
  const server = startRunnerServer({ path, allowedUid: UID, peercred: stubCred, log });
  await server.listening;
  cleanups.push(() => server.close());
  return { server, path };
};

const ready = async () => {
  const { server, path } = await serve();
  const handle = startRunner({ socketPath: path, log, retryMs: 20 });
  cleanups.push(() => handle.stop());
  await waitFor(() => server.side.live !== null);
  return { server, handle };
};

const collect = (term: IAgentPty) => {
  const state = { text: '', exit: null as { exitCode: number; signal?: number } | null };
  term.onData((data) => { state.text += data; });
  term.onExit((event) => { state.exit = event; });
  cleanups.push(() => term.destroy());
  return state;
};

const collectProcess = (child: IAgentProcess) => {
  const state = { out: [] as Buffer[], err: '', errors: [] as Array<string | undefined>, exit: null as [number | null, NodeJS.Signals | null] | null };
  child.onStdout((chunk) => state.out.push(chunk));
  child.onStderr((chunk) => { state.err += chunk.toString(); });
  child.onError((error) => state.errors.push((error as NodeJS.ErrnoException).code));
  child.onExit((code, signal) => { state.exit = [code, signal]; });
  return state;
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== 'linux')('a terminal through the runner', () => {
  it('runs, takes input, resizes, and exits with its code; its pid is the runner side\'s', async () => {
    const { server } = await ready();
    const term = server.side.pty({
      file: '/bin/sh', args: ['-c', 'printf ready; read line; stty size; printf "got:%s" "$line"; exit 3'], cols: 80, rows: 24,
    });
    const state = collect(term);
    await waitFor(() => state.text.includes('ready'));
    expect(term.pid).toBeGreaterThan(1);
    term.resize(100, 30);
    await new Promise((resolve) => setTimeout(resolve, 50));
    term.write('héllo\r');
    await waitFor(() => state.exit !== null);
    expect(state.text).toContain('30 100');
    expect(state.text).toContain('got:héllo');
    // node-pty reports signal 0 on a plain exit, and the runner passes it on as the local side gives it.
    expect(state.exit).toEqual({ exitCode: 3, signal: 0 });
  });

  it('the runner goes: the terminal exits with -1, and the runner ended its process', async () => {
    const { server, handle } = await ready();
    const term = server.side.pty({ file: '/bin/sh', args: ['-c', 'printf up; exec sleep 30'], cols: 80, rows: 24 });
    const state = collect(term);
    await waitFor(() => state.text.includes('up'));
    const pid = term.pid;
    expect(alive(pid)).toBe(true);
    handle.stop();
    await waitFor(() => state.exit !== null);
    expect(state.exit).toEqual({ exitCode: PTY_LOST_EXIT_CODE });
    await waitFor(() => !alive(pid));
  });

  it('with no runner: a terminal ends on the next turn, a process fails to start (ERUNNERDOWN)', async () => {
    const { server } = await serve();
    const state = collect(server.side.pty({ file: 'tmux', args: [], cols: 80, rows: 24 }));
    const child = collectProcess(server.side.process({ file: 'true', args: [] }));
    expect(state.exit).toBeNull();
    await waitFor(() => state.exit !== null && child.exit !== null);
    expect(state.exit).toEqual({ exitCode: PTY_LOST_EXIT_CODE });
    expect(child.errors).toEqual(['ERUNNERDOWN']);
    expect(child.exit).toEqual([null, null]);
  });
});

describe.skipIf(process.platform !== 'linux')('a process through the runner', () => {
  it('flow control: a paused stream gets one step and no more; resume brings every byte, in order', async () => {
    const { server } = await ready();
    const total = 1_500_000;
    const child = server.side.process({ file: '/bin/sh', args: ['-c', `head -c ${total} /dev/zero | tr '\\0' a`], stdin: 'ignore' });
    child.pause();
    const state = collectProcess(child);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const held = state.out.reduce((sum, b) => sum + b.length, 0);
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThanOrEqual(STREAM_CREDIT_STEP);
    expect(state.exit).toBeNull();
    child.resume();
    await waitFor(() => state.exit !== null, 10_000);
    expect(state.errors).toEqual([]);
    const out = Buffer.concat(state.out);
    expect(out.length).toBe(total);
    expect(out.every((byte) => byte === 0x61)).toBe(true);
    expect(state.exit).toEqual([0, null]);
  });

  it('stdin: write then end', async () => {
    const { server } = await ready();
    const child = server.side.process({ file: 'cat', args: [] });
    const state = collectProcess(child);
    child.write(Buffer.from('through the runner'));
    child.end();
    await waitFor(() => state.exit !== null);
    expect(Buffer.concat(state.out).toString()).toBe('through the runner');
    expect(state.exit).toEqual([0, null]);
  });

  it('a detached child: the signal reaches its group', async () => {
    const { server } = await ready();
    const child = server.side.process({ file: '/bin/sh', args: ['-c', 'sleep 30 & wait'], detached: true, stdin: 'ignore' });
    const state = collectProcess(child);
    await waitFor(() => child.pid !== undefined);
    child.signal('SIGTERM');
    await waitFor(() => state.exit !== null);
    expect(state.exit).toEqual([null, 'SIGTERM']);
  });

  it('a file that does not exist: the error, then the exit', async () => {
    const { server } = await ready();
    const state = collectProcess(server.side.process({ file: '/nonexistent/s5d', args: [] }));
    await waitFor(() => state.exit !== null);
    expect(state.errors).toEqual(['ENOENT']);
    expect(state.exit?.[1]).toBeNull();
  });
});
