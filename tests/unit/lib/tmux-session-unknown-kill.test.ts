import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { RemoteHostError } from '@/lib/remote-host';
import { assertLocalSessionsKnown, hasSession, hasSessionOrUnreachable, killSession } from '@/lib/tmux';

// The S5d r1 gate, part 2: through the runner, a has-session that fails without tmux's own word is unknown. hasSession
// stays a boolean (false: not usable now); a close never treats an unknown session as gone (consult ruling 2K).

const LOCAL = 'pt-s5d-gate-kill';
const coded = (code: string | number, stderr = '') => Object.assign(new Error(`failed ${code}`), { code, stderr, killed: false, signal: null });
const absent = () => coded(1, `can't find session: ${LOCAL}\n`);

/** A fake agent side: each has-session answers from `presence` in turn (the last one repeats); other calls succeed. */
const sideWith = (presence: Array<'present' | 'absent' | 'timeout'>, kind: 'runner' | 'local' = 'runner') => {
  const calls: string[][] = [];
  let next = 0;
  const side = {
    kind,
    exec: async (request: IAgentExecRequest) => {
      calls.push([...request.args]);
      if (!request.args.includes('has-session')) return { stdout: '', stderr: '' };
      const answer = presence[Math.min(next, presence.length - 1)];
      next += 1;
      if (answer === 'present') return { stdout: '', stderr: '' };
      throw answer === 'absent' ? absent() : coded('ETIMEDOUT');
    },
    signal: async () => {},
  } as unknown as IAgentSide;
  setAgentSide(side);
  return { calls, kills: () => calls.filter((args) => args.includes('kill-session')).length };
};

afterEach(() => { setAgentSide(null); });

describe('hasSession and hasSessionOrUnreachable of a local session through the runner', () => {
  it('a timeout is false for hasSession, and a thrown RemoteHostError naming the agent side for the unknown-aware form', async () => {
    sideWith(['timeout']);
    expect(await hasSession(LOCAL)).toBe(false);
    const err = await hasSessionOrUnreachable(LOCAL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteHostError);
    expect((err as Error).message).toBe(`the agent side did not answer; ${LOCAL} may still run on this host`);
    expect((err as Error).message).not.toContain('ssh');
  });

  it('a local-side failure that is not absence is still false, and still absent for the unknown-aware form', async () => {
    sideWith(['timeout'], 'local');
    expect(await hasSession(LOCAL)).toBe(false);
    expect(await hasSessionOrUnreachable(LOCAL)).toBe(false);
  });
});

describe('killSession of a local session whose presence is unknown', () => {
  it.each([[{}], [{ tabId: 'tab-s5d-gate' }]])('unknown at entry throws, with no kill-session and no reap (%o)', async (opts) => {
    const side = sideWith(['timeout']);
    await expect(killSession(LOCAL, opts)).rejects.toMatchObject({ name: 'RemoteHostError', nothingClosed: true });
    expect(side.kills()).toBe(0);
    expect(side.calls).toHaveLength(1);
  });

  it('unknown after the kill throws, never "done"', async () => {
    const side = sideWith(['present', 'timeout']);
    await expect(killSession(LOCAL)).rejects.toMatchObject({ name: 'RemoteHostError', nothingClosed: false });
    expect(side.kills()).toBe(1);
  });

  it('unknown in the SIGKILL loop throws, never "done" (the third presence read)', async () => {
    vi.useFakeTimers();
    try {
      // Entry, five SIGTERM-loop reads that find the session, then the SIGKILL loop's first read times out.
      const side = sideWith(['present', 'present', 'present', 'present', 'present', 'present', 'timeout']);
      const closing = killSession(LOCAL);
      const outcome = closing.then(() => 'done', (err: unknown) => err);
      await vi.runAllTimersAsync();
      expect(await outcome).toBeInstanceOf(RemoteHostError);
      expect(side.kills()).toBe(2);
      expect(side.calls.filter((args) => args.includes('has-session'))).toHaveLength(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a session gone after the kill is done, as before', async () => {
    const side = sideWith(['present', 'absent']);
    await expect(killSession(LOCAL)).resolves.toBeNull();
    expect(side.kills()).toBe(1);
  });

  it('a session absent at entry (tmux says so) and no tab id: nothing to do, as before', async () => {
    const side = sideWith(['absent']);
    await expect(killSession(LOCAL)).resolves.toBeNull();
    expect(side.kills()).toBe(0);
  });
});

describe('assertLocalSessionsKnown (#152 r1 (4))', () => {
  it('passes when every local session answers, present or absent', async () => {
    const side = sideWith(['present', 'absent']);
    await expect(assertLocalSessionsKnown([LOCAL, `${LOCAL}-2`])).resolves.toBeUndefined();
    expect(side.kills()).toBe(0);
  });

  it('one unknown refuses with nothingClosed, before any kill', async () => {
    const side = sideWith(['present', 'timeout']);
    const err = await assertLocalSessionsKnown([LOCAL, `${LOCAL}-2`]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteHostError);
    expect(err).toMatchObject({ host: 'unknown', nothingClosed: true, message: `the agent side did not answer; ${LOCAL}-2 may still run on this host; nothing was closed` });
    expect(side.kills()).toBe(0);
  });

  it('no sessions: nothing to ask', async () => {
    const side = sideWith(['timeout']);
    await expect(assertLocalSessionsKnown([])).resolves.toBeUndefined();
    expect(side.calls).toEqual([]);
  });
});
