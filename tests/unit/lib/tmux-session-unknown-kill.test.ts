import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { RemoteHostError } from '@/lib/remote-host';
import { assertLocalSessionsKnown, hasSession, hasSessionOrUnreachable, killSession } from '@/lib/tmux';

// The S5d r1 gate, part 2, and later_local_presence_unknown: a has-session that fails without tmux's own word is
// unknown, through the runner and without one (the text names the side that did not answer). hasSession
// stays a boolean (false: not usable now); a close never treats an unknown session as gone (consult ruling 2K).

const LOCAL = 'pt-s5d-gate-kill';
const coded = (code: string | number, stderr = '') => Object.assign(new Error(`failed ${code}`), { code, stderr, killed: false, signal: null });
const absent = () => coded(1, `can't find session: ${LOCAL}\n`);

/** A fake agent side: each has-session answers from `presence` in turn (the last one repeats); other calls succeed. */
const sideWith = (presence: Array<'present' | 'absent' | 'timeout' | 'missing'>, kind: 'runner' | 'local') => {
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
      throw answer === 'absent' ? absent() : coded(answer === 'missing' ? 'ENOENT' : 'ETIMEDOUT');
    },
    signal: async () => {},
  } as unknown as IAgentSide;
  setAgentSide(side);
  return { calls, kills: () => calls.filter((args) => args.includes('kill-session')).length };
};

afterEach(() => { setAgentSide(null); });

const SIDES = [['runner', 'the agent side'], ['local', 'tmux']] as const;

describe.each(SIDES)('hasSession and hasSessionOrUnreachable of a local session (%s side)', (kind, who) => {
  it('a timeout is false for hasSession, and a thrown RemoteHostError naming the side for the unknown-aware form', async () => {
    sideWith(['timeout'], kind);
    expect(await hasSession(LOCAL)).toBe(false);
    const err = await hasSessionOrUnreachable(LOCAL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteHostError);
    expect((err as Error).message).toBe(`${who} did not answer; ${LOCAL} may still run on this host`);
    expect((err as Error).message).not.toContain('ssh');
  });
});

describe.each(SIDES)('killSession of a local session whose presence is unknown (%s side)', (kind) => {
  it.each([[{}], [{ tabId: 'tab-s5d-gate' }]])('unknown at entry throws, with no kill-session and no reap (%o)', async (opts) => {
    const side = sideWith(['timeout'], kind);
    await expect(killSession(LOCAL, opts)).rejects.toMatchObject({ name: 'RemoteHostError', nothingClosed: true });
    expect(side.kills()).toBe(0);
    expect(side.calls).toHaveLength(1);
  });

  it('unknown after the kill throws, never "done"', async () => {
    const side = sideWith(['present', 'timeout'], kind);
    await expect(killSession(LOCAL)).rejects.toMatchObject({ name: 'RemoteHostError', nothingClosed: false });
    expect(side.kills()).toBe(1);
  });

  it('unknown in the SIGKILL loop throws, never "done" (the third presence read)', async () => {
    vi.useFakeTimers();
    try {
      // Entry, five SIGTERM-loop reads that find the session, then the SIGKILL loop's first read times out.
      const side = sideWith(['present', 'present', 'present', 'present', 'present', 'present', 'timeout'], kind);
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
    const side = sideWith(['present', 'absent'], kind);
    await expect(killSession(LOCAL)).resolves.toBeNull();
    expect(side.kills()).toBe(1);
  });

  it('a session absent at entry (tmux says so) and no tab id: nothing to do, as before', async () => {
    const side = sideWith(['absent'], kind);
    await expect(killSession(LOCAL)).resolves.toBeNull();
    expect(side.kills()).toBe(0);
  });
});

describe.each(SIDES)('assertLocalSessionsKnown (#152 r1 (4), %s side)', (kind, who) => {
  it('passes when every local session answers, present or absent', async () => {
    const side = sideWith(['present', 'absent'], kind);
    await expect(assertLocalSessionsKnown([LOCAL, `${LOCAL}-2`])).resolves.toBeUndefined();
    expect(side.kills()).toBe(0);
  });

  it('one unknown refuses with nothingClosed, before any kill', async () => {
    const side = sideWith(['present', 'timeout'], kind);
    const err = await assertLocalSessionsKnown([LOCAL, `${LOCAL}-2`]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteHostError);
    expect(err).toMatchObject({ host: 'unknown', nothingClosed: true, message: `${who} did not answer; ${LOCAL}-2 may still run on this host; nothing was closed` });
    expect(side.kills()).toBe(0);
  });

  it('no sessions: nothing to ask', async () => {
    const side = sideWith(['timeout'], kind);
    await expect(assertLocalSessionsKnown([])).resolves.toBeUndefined();
    expect(side.calls).toEqual([]);
  });
});

// #202 r2 (4): with no tmux binary on this host, no session of this host runs; the text does not say that it may.
describe('a local session with no tmux binary', () => {
  it('names the missing tmux, and not a session that may still run', async () => {
    sideWith(['missing'], 'local');
    expect(await hasSessionOrUnreachable(LOCAL).catch((e: unknown) => (e as Error).message)).toBe('tmux is not installed');
    const err = await assertLocalSessionsKnown([LOCAL]).catch((e: unknown) => e);
    expect(err).toMatchObject({ host: 'unknown', nothingClosed: true, message: 'tmux is not installed; nothing was closed' });
  });
});
