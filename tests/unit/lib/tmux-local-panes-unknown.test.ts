import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { getAllPanesInfo, paneUnread, type IPaneMap } from '@/lib/tmux';

// The S5d r1 gate (the later list's localPanes line): this host's pane list is unknown when no agent side took the
// call, or through the runner on a failure that is not tmux's own "no server". The scan then says so (localUnknown),
// so no reader takes a missing local session as gone. The local side keeps its answer: an empty list.

vi.mock('@/lib/session-host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-host')>()),
  remoteHostsInUse: async () => [],
  knownRemoteHosts: () => [],
  sessionHostOf: async () => null,
}));

const coded = (code: string | number, stderr = '') => Object.assign(new Error(`failed ${code}`), { code, stderr, killed: false, signal: null });
const LINE = 'pt-ws-a-pane-1-tab-1\tclaude\t/home/user/repo\t4242\t1796338800\tclaude';

const sideThat = (exec: (request: IAgentExecRequest) => Promise<{ stdout: string; stderr: string }>, kind: 'runner' | 'local' = 'runner') =>
  setAgentSide({ kind, exec } as unknown as IAgentSide);

afterEach(() => { setAgentSide(null); });

describe('getAllPanesInfo and this host\'s pane list', () => {
  it('a list that answered gives its panes, and is known', async () => {
    sideThat(async () => ({ stdout: `${LINE}\n`, stderr: '' }));
    const panes = await getAllPanesInfo();
    expect(panes.get('pt-ws-a-pane-1-tab-1')).toMatchObject({ command: 'claude', pid: 4242 });
    expect(panes.localUnknown).toBeUndefined();
  });

  it.each([
    ['ETIMEDOUT on the runner connection', coded('ETIMEDOUT')],
    ['EAGAIN (the runner is full)', coded('EAGAIN')],
    ['tmux killed by its timeout', Object.assign(coded(1, 'no server running on /tmp/tmux-1000/purple'), { killed: true, signal: 'SIGTERM' })],
    ['a failure with no word from tmux', coded(1)],
  ])('through the runner, %s: unknown, never an empty host', async (_name, error) => {
    sideThat(async () => { throw error; });
    const panes = await getAllPanesInfo();
    expect(panes.size).toBe(0);
    expect(panes.localUnknown).toBe(true);
  });

  it('through the runner, tmux\'s own "no server" is a known empty list', async () => {
    sideThat(async () => { throw coded(1, 'no server running on /tmp/tmux-1000/purple\n'); });
    const panes = await getAllPanesInfo();
    expect(panes.size).toBe(0);
    expect(panes.localUnknown).toBeUndefined();
  });

  it.each(['ERUNNERDOWN', 'ERUNNERLOST', 'ENOAGENTSIDE'])('unknown when the call fails %s, on either side', async (code) => {
    for (const kind of ['runner', 'local'] as const) {
      sideThat(async () => { throw coded(code); }, kind);
      expect((await getAllPanesInfo()).localUnknown).toBe(true);
    }
  });

  it('unknown with nothing installed', async () => {
    setAgentSide(null);
    expect((await getAllPanesInfo()).localUnknown).toBe(true);
  });

  it('the local side keeps its answer: any tmux failure is a known empty list', async () => {
    sideThat(async () => { throw coded('ETIMEDOUT'); }, 'local');
    const panes = await getAllPanesInfo();
    expect(panes.size).toBe(0);
    expect(panes.localUnknown).toBeUndefined();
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
