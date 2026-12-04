import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { getAllPanesInfo, listSessions, paneUnread, type IPaneMap } from '@/lib/tmux';
import { ABSENT_ANSWERS, UNKNOWN_ANSWERS } from './tmux-answers';

// The S5d r1 gate (the later list's localPanes line) and later_local_presence_unknown: this host's pane list is unknown
// on every failure that is not tmux's own "no server", through the runner and without one. The scan then says so
// (localUnknown), so no reader takes a missing local session as gone.

vi.mock('@/lib/session-host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-host')>()),
  remoteHostsInUse: async () => [],
  knownRemoteHosts: () => [],
  sessionHostOf: async () => null,
}));

const LINE = 'pt-ws-a-pane-1-tab-1\tclaude\t/home/user/repo\t4242\t1796338800\tclaude';

const sideThat = (exec: (request: IAgentExecRequest) => Promise<{ stdout: string; stderr: string }>, kind: 'runner' | 'local') =>
  setAgentSide({ kind, exec } as unknown as IAgentSide);

afterEach(() => { setAgentSide(null); });

describe.each(['runner', 'local'] as const)('getAllPanesInfo and this host\'s pane list (%s side)', (kind) => {
  it('a list that answered gives its panes, and is known', async () => {
    sideThat(async () => ({ stdout: `${LINE}\n`, stderr: '' }), kind);
    const panes = await getAllPanesInfo();
    expect(panes.get('pt-ws-a-pane-1-tab-1')).toMatchObject({ command: 'claude', pid: 4242 });
    expect(panes.localUnknown).toBeUndefined();
  });

  it.each(UNKNOWN_ANSWERS)('%s: unknown, never an empty host', async (_name, failure) => {
    sideThat(async () => { throw failure(); }, kind);
    const panes = await getAllPanesInfo();
    expect(panes.size).toBe(0);
    expect(panes.localUnknown).toBe(true);
  });

  it.each(ABSENT_ANSWERS)('%s: a known empty list', async (_name, failure) => {
    sideThat(async () => { throw failure(); }, kind);
    const panes = await getAllPanesInfo();
    expect(panes.size).toBe(0);
    expect(panes.localUnknown).toBeUndefined();
  });

  // #202 r1 (3): a tmux server always has a session and a pane, so an exit 0 with nothing is no list (an outside SIGTERM).
  it.each(['', '\n'])('an exit 0 with nothing on stdout (%j): both lists unknown, never empty', async (stdout) => {
    sideThat(async () => ({ stdout, stderr: '' }), kind);
    expect((await getAllPanesInfo()).localUnknown).toBe(true);
    expect(await listSessions()).toBeNull();
  });

  it('unknown with nothing installed', async () => {
    setAgentSide(null);
    expect((await getAllPanesInfo()).localUnknown).toBe(true);
  });
});

describe('paneUnread', () => {
  const scan = (sessions: string[], over: Partial<Pick<IPaneMap, 'answeredRemoteHosts' | 'localUnknown'>> = {}): IPaneMap =>
    Object.assign(new Map(sessions.map((s) => [s, { command: 'bash', path: '/', pid: 1, windowActivity: 0 }])), over);

  it('a local session: unread only when the list is unknown and the pane is missing', () => {
    expect(paneUnread(scan([], { localUnknown: true }), { sessionName: 'pt-a' })).toBe(true);
    expect(paneUnread(scan([]), { sessionName: 'pt-a' })).toBe(false);
    expect(paneUnread(scan(['pt-a'], { localUnknown: true }), { sessionName: 'pt-a' })).toBe(false);
  });

  it('a remote session: unread only when its host did not answer and the pane is missing; the local list does not count', () => {
    expect(paneUnread(scan([]), { sessionName: 'pt-r', host: 'host-b' })).toBe(true);
    expect(paneUnread(scan([], { answeredRemoteHosts: new Set(['host-b']) }), { sessionName: 'pt-r', host: 'host-b' })).toBe(false);
    expect(paneUnread(scan([], { answeredRemoteHosts: new Set(['host-b']), localUnknown: true }), { sessionName: 'pt-r', host: 'host-b' })).toBe(false);
    expect(paneUnread(scan(['pt-r']), { sessionName: 'pt-r', host: 'host-b' })).toBe(false);
  });
});

describe('the word for this host when tmux gives no list (#202 r1 (6))', () => {
  it('not installed after ENOENT; did not answer once tmux ran again, also for an empty list', async () => {
    const { unanswered } = await import('@/lib/unanswered-side');
    const answers: Array<() => Promise<{ stdout: string; stderr: string }>> = [
      async () => { throw Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }); },
      async () => ({ stdout: '', stderr: '' }),
    ];
    sideThat(async () => answers.shift()!(), 'local');
    expect(await listSessions()).toBeNull();
    expect(unanswered()).toBe('tmux is not installed');
    expect(await listSessions()).toBeNull();
    expect(unanswered()).toBe('tmux did not answer');
  });
});
