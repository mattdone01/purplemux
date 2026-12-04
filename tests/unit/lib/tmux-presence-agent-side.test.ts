import { afterEach, describe, expect, it } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { isAgentSideDown } from '@/lib/agent-side/refusing';
import { startRunnerServer } from '@/lib/agent-side/runner-server';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { sessionPresence } from '@/lib/tmux';

// S5d: in service-user mode a local tmux call goes to the runner. A call that no agent side could take (no runner,
// a lost runner, nothing installed) says nothing about the session: its presence is 'unknown', so a terminal retries
// (4001) and is never closed as a session that is gone. tmux's own failure stays 'absent'.

const LOCAL = 'pt-s5d-presence';
const coded = (code: string | number) => Object.assign(new Error(`failed ${code}`), { code });

const sideThat = (exec: (request: IAgentExecRequest) => Promise<{ stdout: string; stderr: string }>): IAgentSide =>
  ({ kind: 'runner', exec } as unknown as IAgentSide);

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

  it('absent when tmux itself fails (no such session)', async () => {
    setAgentSide(sideThat(async () => { throw coded(1); }));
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

describe('isAgentSideDown', () => {
  it('holds for the three codes only', () => {
    expect(['ENOAGENTSIDE', 'ERUNNERDOWN', 'ERUNNERLOST'].map((code) => isAgentSideDown(coded(code)))).toEqual([true, true, true]);
    for (const other of [coded('ENOENT'), coded(1), coded('ETIMEDOUT'), new Error('x'), null, undefined, 'ERUNNERDOWN']) {
      expect(isAgentSideDown(other)).toBe(false);
    }
  });
});
