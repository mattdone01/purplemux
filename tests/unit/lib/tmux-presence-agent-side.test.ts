import { afterEach, describe, expect, it } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { isAgentSideDown } from '@/lib/agent-side/refusing';
import { startRunnerServer } from '@/lib/agent-side/runner-server';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { listSessions, sessionPresence } from '@/lib/tmux';

// S5d: in service-user mode a local tmux call goes to the runner. A call that no agent side could take (no runner,
// a lost runner, nothing installed) says nothing about the session: its presence is 'unknown', so a terminal retries
// (4001) and is never closed as a session that is gone. tmux's own failure stays 'absent'.

const LOCAL = 'pt-s5d-presence';
const coded = (code: string | number, stderr = '') => Object.assign(new Error(`failed ${code}`), { code, stderr, killed: false, signal: null });

const sideThat = (exec: (request: IAgentExecRequest) => Promise<{ stdout: string; stderr: string }>, kind: 'runner' | 'local' = 'runner'): IAgentSide =>
  ({ kind, exec } as unknown as IAgentSide);

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('sessionPresence of a local session, through the agent side', () => {
  it('present when tmux has the session', async () => {
    const calls: IAgentExecRequest[] = [];
    setAgentSide(sideThat(async (request) => { calls.push(request); return { stdout: '', stderr: '' }; }));
    expect(await sessionPresence(LOCAL)).toBe('present');
    expect(calls[0].file).toBe('tmux');
    expect(calls[0].args.slice(-3)).toEqual(['has-session', '-t', LOCAL]);
  });

  it('absent when tmux itself says so, through the runner (no such session, no server)', async () => {
    for (const stderr of [`can't find session: ${LOCAL}`, 'no server running on /tmp/tmux-1000/purple', 'error connecting to /tmp/tmux-1000/purple (No such file or directory)']) {
      setAgentSide(sideThat(async () => { throw coded(1, `${stderr}\n`); }));
      expect(await sessionPresence(LOCAL)).toBe('absent');
    }
  });

  it.each([
    ['ETIMEDOUT on the runner connection', coded('ETIMEDOUT')],
    ['EAGAIN (the runner is full)', coded('EAGAIN')],
    ['tmux killed by its timeout', Object.assign(coded(1, `can't find session: ${LOCAL}`), { killed: true, signal: 'SIGTERM' })],
    ['a failure with no word from tmux', coded(1)],
  ])('through the runner, unknown (never absent) on %s (S5d r1 F1)', async (_name, error) => {
    setAgentSide(sideThat(async () => { throw error; }));
    expect(await sessionPresence(LOCAL)).toBe('unknown');
  });

  it('the local side keeps today\'s answer: any tmux failure is absent', async () => {
    setAgentSide(sideThat(async () => { throw coded('ETIMEDOUT'); }, 'local'));
    expect(await sessionPresence(LOCAL)).toBe('absent');
  });

  it.each(['ERUNNERDOWN', 'ERUNNERLOST', 'ENOAGENTSIDE'])('unknown when the call fails %s', async (code) => {
    setAgentSide(sideThat(async () => { throw coded(code); }));
    expect(await sessionPresence(LOCAL)).toBe('unknown');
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

  it('an empty list when tmux itself says there is no server, through the runner', async () => {
    setAgentSide(sideThat(async () => { throw coded(1, 'no server running on /tmp/tmux-1000/purple\n'); }));
    expect(await listSessions()).toEqual([]);
  });

  it.each([
    ['ETIMEDOUT on the runner connection', coded('ETIMEDOUT')],
    ['EAGAIN (the runner is full)', coded('EAGAIN')],
    ['tmux killed by its timeout', Object.assign(coded(1, 'no server running on /tmp/tmux-1000/purple'), { killed: true, signal: 'SIGTERM' })],
    ['a failure with no word from tmux', coded(1)],
  ])('through the runner, unknown (null, never an empty list) on %s', async (_name, error) => {
    setAgentSide(sideThat(async () => { throw error; }));
    expect(await listSessions()).toBeNull();
  });

  it.each(['ERUNNERDOWN', 'ERUNNERLOST', 'ENOAGENTSIDE'])('unknown when the call fails %s, on either side', async (code) => {
    setAgentSide(sideThat(async () => { throw coded(code); }));
    expect(await listSessions()).toBeNull();
    setAgentSide(sideThat(async () => { throw coded(code); }, 'local'));
    expect(await listSessions()).toBeNull();
  });

  it('unknown with nothing installed', async () => {
    setAgentSide(null);
    expect(await listSessions()).toBeNull();
  });

  it('the local side keeps its answer: any tmux failure is an empty list', async () => {
    setAgentSide(sideThat(async () => { throw coded('ETIMEDOUT'); }, 'local'));
    expect(await listSessions()).toEqual([]);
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
