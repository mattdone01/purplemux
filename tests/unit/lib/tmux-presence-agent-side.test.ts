import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { isAgentSideDown } from '@/lib/agent-side/refusing';
import { startRunnerServer } from '@/lib/agent-side/runner-server';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { TMUX_ASK_AGAIN, TMUX_ASK_AGAIN_MS, getAllPanesInfo, listSessions, sessionPresence } from '@/lib/tmux';
import { ABSENT_ANSWERS, SERVER_EXIT, UNKNOWN_ANSWERS, coded } from './tmux-answers';

// S5d: in service-user mode a local tmux call goes to the runner. A call that no agent side could take (no runner,
// a lost runner, nothing installed) says nothing about the session: its presence is 'unknown', so a terminal retries
// (4001) and is never closed as a session that is gone. later_local_presence_unknown: one rule with and without a runner.
// Only tmux's own word is 'absent'; tmux-real-answers.test.ts measures the same answers on a real tmux.

vi.mock('@/lib/session-host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-host')>()),
  remoteHostsInUse: async () => [],
  knownRemoteHosts: () => [],
  sessionHostOf: async () => null,
}));

const LOCAL = 'pt-s5d-presence';

const sideThat = (exec: (request: IAgentExecRequest) => Promise<{ stdout: string; stderr: string }>, kind: 'runner' | 'local' = 'runner'): IAgentSide =>
  ({ kind, exec } as unknown as IAgentSide);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('sessionPresence of a local session', () => {
  it('present when tmux has the session', async () => {
    const calls: IAgentExecRequest[] = [];
    setAgentSide(sideThat(async (request) => { calls.push(request); return { stdout: '', stderr: '' }; }));
    expect(await sessionPresence(LOCAL)).toBe('present');
    expect(calls[0].file).toBe('tmux');
    expect(calls[0].args.slice(-3)).toEqual(['has-session', '-t', LOCAL]);
  });

  describe.each(['runner', 'local'] as const)('%s side', (kind) => {
    it.each(ABSENT_ANSWERS)('absent: %s', async (_name, failure) => {
      const exec = vi.fn(async () => { throw failure(); });
      setAgentSide(sideThat(exec, kind));
      expect(await sessionPresence(LOCAL)).toBe('absent');
      expect(exec).toHaveBeenCalledTimes(1);
    });

    it.each(UNKNOWN_ANSWERS)('unknown, never absent: %s', async (_name, failure) => {
      const exec = vi.fn(async () => { throw failure(); });
      setAgentSide(sideThat(exec, kind));
      expect(await sessionPresence(LOCAL)).toBe('unknown');
      expect(exec).toHaveBeenCalledTimes(1);
    });
  });

  it('unknown with nothing installed', async () => {
    setAgentSide(null);
    expect(await sessionPresence(LOCAL)).toBe('unknown');
  });

  it('unknown from a real runner side with no runner connected', async () => {
    const server = startRunnerServer({
      path: `\0pmux-s5d-presence-${process.pid}`, allowedUid: process.getuid?.() ?? 0, peercred: () => ({ pid: 1, uid: -1, gid: 0 }), log: () => {},
    });
    cleanups.push(() => server.close());
    await server.listening;
    setAgentSide(server.side);
    expect(await sessionPresence(LOCAL)).toBe('unknown');
  });
});

describe('listSessions through the agent side (S5d r1 gate: unknown for each caller)', () => {
  it('the pt- sessions when tmux lists them', async () => {
    setAgentSide(sideThat(async () => ({ stdout: 'pt-ws-a-pane-p-tab-1\nother\npt-ws-b-pane-q-tab-2\n', stderr: '' })));
    expect(await listSessions()).toEqual(['pt-ws-a-pane-p-tab-1', 'pt-ws-b-pane-q-tab-2']);
  });

  describe.each(['runner', 'local'] as const)('%s side', (kind) => {
    it.each(ABSENT_ANSWERS)('an empty list: %s', async (_name, failure) => {
      setAgentSide(sideThat(async () => { throw failure(); }, kind));
      expect(await listSessions()).toEqual([]);
    });

    it.each(UNKNOWN_ANSWERS)('unknown (null, never an empty list): %s', async (_name, failure) => {
      setAgentSide(sideThat(async () => { throw failure(); }, kind));
      expect(await listSessions()).toBeNull();
    });
  });

  it('unknown with nothing installed', async () => {
    setAgentSide(null);
    expect(await listSessions()).toBeNull();
  });
});

describe.each(['runner', 'local'] as const)('the tmux server ended during the call: ask again (%s side)', (kind) => {
  const LINE = `${LOCAL}\tclaude\t/home/user/repo\t4242\t1796338800\tclaude`;
  const READS = [
    ['sessionPresence', () => sessionPresence(LOCAL), 'present', 'absent', 'unknown'],
    ['listSessions', () => listSessions(), [LINE], [], null],
    ['the pane list', async () => { const panes = await getAllPanesInfo(); return panes.localUnknown ? 'unknown' : [...panes.keys()]; }, [LOCAL], [], 'unknown'],
  ] as const;

  afterEach(() => { vi.useRealTimers(); });

  /** The calls fail with the server's exit `times` times, then `last` answers; the waits between them are fake. */
  const ask = async (read: () => Promise<unknown>, times: number, last: () => { stdout: string; stderr: string }) => {
    vi.useFakeTimers();
    const at: number[] = [];
    setAgentSide(sideThat(async () => {
      at.push(Date.now());
      if (at.length <= times) throw SERVER_EXIT();
      return last();
    }, kind));
    const answer = read();
    await vi.runAllTimersAsync();
    return { answer: await answer, waits: at.slice(1).map((time, i) => time - at[i]) };
  };
  const waits = (count: number) => Array.from({ length: count }, () => 50);

  it('the bound: 3 more reads, 50 ms apart', () => {
    expect([TMUX_ASK_AGAIN, TMUX_ASK_AGAIN_MS]).toEqual([3, 50]);
  });

  it.each(READS)('%s takes the next answer, up to the last read', async (_name, read, present, absent, unknown) => {
    expect(await ask(read, 3, () => ({ stdout: `${LINE}\n`, stderr: '' }))).toEqual({ answer: present, waits: waits(3) });
    expect(await ask(read, 1, () => { throw ABSENT_ANSWERS[2][1](); })).toEqual({ answer: absent, waits: waits(1) });
    expect(await ask(read, 1, () => { throw coded('ETIMEDOUT'); })).toEqual({ answer: unknown, waits: waits(1) });
  });

  it.each(READS)('%s is unknown when the same answer stays, never absent', async (_name, read, _present, _absent, unknown) => {
    expect(await ask(read, 99, () => ({ stdout: '', stderr: '' }))).toEqual({ answer: unknown, waits: waits(3) });
  });

  it('the same words in a call that was killed, or with another exit code, are unknown at once', async () => {
    for (const failure of [coded(1, 'server exited unexpectedly\n', { killed: true }), coded(1, 'server exited unexpectedly\n', { signal: 'SIGTERM' }), coded(2, 'server exited unexpectedly\n'), coded(1, 'lost server: server exited unexpectedly now\n')]) {
      const exec = vi.fn(async () => { throw failure; });
      setAgentSide(sideThat(exec, kind));
      expect(await sessionPresence(LOCAL)).toBe('unknown');
      expect(exec).toHaveBeenCalledTimes(1);
    }
  });
});

describe('isAgentSideDown', () => {
  it('holds for the three codes only', () => {
    expect(['ENOAGENTSIDE', 'ERUNNERDOWN', 'ERUNNERLOST'].map((code) => isAgentSideDown(coded(code)))).toEqual([true, true, true]);
    for (const other of [coded('ENOENT'), coded(1), coded('ETIMEDOUT'), new Error('x'), null, undefined, 'ERUNNERDOWN']) {
      expect(isAgentSideDown(other)).toBe(false);
    }
  });
});
