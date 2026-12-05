import { describe, expect, it } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import {
  liveTmuxProcesses,
  reapLocalOrphans,
  usesTmuxSocket,
  type IOrphanProcessFact,
  type IOrphanScanDeps,
  type ITmuxProcessDeps,
} from '@/lib/tab-orphans';
import { readLocalTree } from '@/lib/tmux';
import { tmuxUidOf } from '@/lib/tmux-socket-dir';

// The orphan sweep's read of this server's tmux: only tmux's own "no server" is an empty tree. Any other failure or
// a timeout is unreadable, never an empty pane list that would leave every live seat unheld.

const fail = (fields: Record<string, unknown>) => Object.assign(new Error('Command failed: tmux'), fields);

const execOf = (answers: Record<string, () => Promise<{ stdout: string }>>) => async (args: string[]) => answers[args[0]]();

describe('readLocalTree', () => {
  it('reads the server pid and every pane root', async () => {
    const tree = await readLocalTree(execOf({
      'display-message': async () => ({ stdout: '4100\n' }),
      'list-panes': async () => ({ stdout: '4101 1700000000 pt-ws-test1-pane-p1-tab-aaaa\n4102 1700000000 pt-ws-test1-pane-p2-tab-bbbb\n' }),
    }));
    expect(tree).toMatchObject({ readable: true, serverPid: 4100 });
    expect(tree.readable && tree.panes.map((p) => [p.panePid, p.session])).toEqual([[4101, 'pt-ws-test1-pane-p1-tab-aaaa'], [4102, 'pt-ws-test1-pane-p2-tab-bbbb']]);
  });

  const absent = execOf({
    'display-message': async () => { throw fail({ code: 1, stderr: 'no server running on /tmp/tmux-1000/purple\n' }); },
    'list-panes': async () => ({ stdout: '' }),
  });

  it('tmux\'s own "no server running", with no tmux process left on the socket, is a known empty tree', async () => {
    expect(await readLocalTree(absent, async () => [])).toEqual({ readable: true, serverPid: null, panes: [] });
  });

  it('"no server" while a tmux process still names the socket (its file was deleted) is unreadable', async () => {
    expect(await readLocalTree(absent, async () => [4100])).toEqual({ readable: false, reason: 'socket gone, server alive (pid 4100)' });
    const listGone = execOf({
      'display-message': async () => ({ stdout: '4100\n' }),
      'list-panes': async () => { throw fail({ code: 1, stderr: 'error connecting to /tmp/tmux-1000/purple (No such file or directory)\n' }); },
    });
    expect(await readLocalTree(listGone, async () => [4100])).toEqual({ readable: false, reason: 'socket gone, server alive (pid 4100)' });
  });

  it('"no server" with a process table that cannot be read is unreadable', async () => {
    expect(await readLocalTree(absent, async () => null)).toMatchObject({ readable: false });
  });

  it('a connect error that is not absence is unreadable', async () => {
    const tree = await readLocalTree(execOf({
      'display-message': async () => { throw fail({ code: 1, stderr: 'error connecting to /tmp/tmux-1000/purple (Permission denied)\n' }); },
      'list-panes': async () => ({ stdout: '' }),
    }), async () => []);
    expect(tree).toEqual({ readable: false, reason: 'tmux display-message failed (exit 1: error connecting to /tmp/tmux-1000/purple (Permission denied))' });
  });

  it('a tmux error on the pane list is unreadable, with the reason', async () => {
    const tree = await readLocalTree(execOf({
      'display-message': async () => ({ stdout: '4100\n' }),
      'list-panes': async () => { throw fail({ code: 1, stderr: 'server exited unexpectedly\n' }); },
    }));
    expect(tree).toEqual({ readable: false, reason: 'tmux list-panes failed (exit 1: server exited unexpectedly)' });
  });

  it('a timeout is unreadable, never empty', async () => {
    const tree = await readLocalTree(execOf({
      'display-message': async () => ({ stdout: '4100\n' }),
      'list-panes': async () => { throw fail({ killed: true, signal: 'SIGTERM', code: null, stderr: '' }); },
    }));
    expect(tree).toEqual({ readable: false, reason: 'tmux list-panes timed out' });
    const server = await readLocalTree(execOf({
      'display-message': async () => { throw fail({ killed: true, signal: 'SIGTERM', code: null, stderr: '' }); },
      'list-panes': async () => ({ stdout: '' }),
    }));
    expect(server).toEqual({ readable: false, reason: 'tmux display-message timed out' });
  });

  it('a server pid or a pane line it cannot parse is unreadable', async () => {
    expect(await readLocalTree(execOf({
      'display-message': async () => ({ stdout: '\n' }),
      'list-panes': async () => ({ stdout: '' }),
    }))).toEqual({ readable: false, reason: 'tmux server pid unreadable' });
    expect(await readLocalTree(execOf({
      'display-message': async () => ({ stdout: '4100\n' }),
      'list-panes': async () => ({ stdout: 'garbage\n' }),
    }))).toMatchObject({ readable: false });
  });
});

describe('usesTmuxSocket', () => {
  it('finds -L name or -S path alone, joined or behind other flags, before the command', () => {
    for (const argv of [
      ['tmux', '-L', 'purple', 'new-session'], ['tmux', '-Lpurple'], ['tmux', '-uL', 'purple', 'ls'], ['tmux', '-f', '/x.conf', '-L', 'purple'],
      ['tmux', '-S', '/tmp/tmux-1000/purple', 'new-session'], ['tmux', '-S/tmp/tmux-1000/purple'],
    ]) expect(usesTmuxSocket(argv, 'purple', '/tmp/tmux-1000/purple')).toBe(true);
    for (const argv of [
      ['tmux', '-L', 'other'], ['tmux', 'new-session', '-L', 'purple'], ['tmux', '-f', 'purple'], ['tmux', '--', '-L', 'purple'], ['tmux'],
      ['tmux', '-S', '/tmp/tmux-1000/other'],
    ]) expect(usesTmuxSocket(argv, 'purple', '/tmp/tmux-1000/purple')).toBe(false);
  });
});

describe('liveTmuxProcesses (fake /proc)', () => {
  const procs: Record<number, { uid: number; comm: string; argv: string[] }> = {
    4100: { uid: 1000, comm: 'tmux: server', argv: ['tmux', '-L', 'purple', '-f', '/x.conf', 'new-session', '-d'] },
    4101: { uid: 1000, comm: 'tmux: server', argv: ['tmux', '-L', 'other', 'new-session'] },
    4102: { uid: 0, comm: 'tmux: server', argv: ['tmux', '-L', 'purple'] },
    4103: { uid: 1000, comm: 'bash', argv: ['bash', '-c', 'tmux -L purple attach'] },
  };
  const argvRead: number[] = [];
  const deps: ITmuxProcessDeps = {
    // The side's scan: its own euid (1000) only.
    procFind: async () => ({ matches: Object.entries(procs).filter(([, p]) => p.uid === 1000).map(([pid]) => ({ pid: Number(pid), startTime: '1' })), unread: 0 }),
    comm: async (pid) => procs[pid]?.comm ?? null,
    argv: async (pid) => { argvRead.push(pid); return procs[pid]?.argv ?? null; },
  };

  it('names only this user\'s tmux processes on this socket, and reads no other process\'s argv', async () => {
    expect(await liveTmuxProcesses(deps, 'purple', '/tmp/tmux-1000/purple')).toEqual([4100]);
    expect(argvRead.sort()).toEqual([4100, 4101]);
  });

  it('a process table that cannot be listed is null, never "none"', async () => {
    expect(await liveTmuxProcesses({ ...deps, procFind: async () => { throw new Error('no /proc'); } }, 'purple', null)).toBeNull();
  });

  it('#223 r1 (2): a scan that could not read a process is null too: a tmux it left out may name the socket', async () => {
    const scan = await deps.procFind({});
    expect(await liveTmuxProcesses({ ...deps, procFind: async () => ({ ...scan, unread: 1 }) }, 'purple', null)).toBeNull();
  });
});

const refused = () => Promise.reject(Object.assign(new Error('no runner'), { code: 'ERUNNERUNSUPPORTED' }));

describe.runIf(process.platform === 'linux')('HARDEST INPUT 3: a scan the agent side cannot make under tmux "no server" (S5b2-2b)', () => {
  const absent = execOf({
    'display-message': async () => { throw fail({ code: 1, stderr: 'no server running on /tmp/tmux-1000/purple\n' }); },
    'list-panes': async () => ({ stdout: '' }),
  });

  it('readLocalTree is unreadable, never a readable empty tree', async () => {
    setAgentSide({ ...LOCAL_AGENT_SIDE, procFind: refused });
    const tree = await readLocalTree(absent);
    expect(tree.readable).toBe(false);
    expect(tree).not.toEqual({ readable: true, serverPid: null, panes: [] });
  });

  it('and no seat is reaped: every target is refused tree-unreadable, and nothing is signalled', async () => {
    setAgentSide({ ...LOCAL_AGENT_SIDE, proc: refused, procFind: refused });
    const signals: number[] = [];
    const seat: IOrphanProcessFact = {
      pid: 4242, ppid: 1, comm: 'claude', ageMs: 3_600_000, cwd: null, start: '100', tabId: 'tab-aaaa', urlMatch: false, socketMatch: true,
      underServer: false, heldBy: null, heldKnown: true, agentAbove: false, agent: true,
    };
    const deps = { selfPid: 2, protectedPids: async () => [], serverDescendants: async () => [], kill: (pid: number) => { signals.push(pid); } } as unknown as IOrphanScanDeps;
    const outcomes = await reapLocalOrphans(deps, [{ entry: { kind: 'unowned-tab', process: seat } }], { complete: true }, () => readLocalTree(absent));
    expect(outcomes).toEqual([expect.objectContaining({ pid: 4242, outcome: 'refused', refusal: 'tree-unreadable' })]);
    expect(signals).toEqual([]);
  });
});

describe('the tmux socket fallback names the agents\' uid (S5b2-2b)', () => {
  it('reads PMUX_AGENT_UID as the runner gate does, else the server\'s own uid', () => {
    expect(tmuxUidOf('2001', 1000)).toBe(2001);
    expect(tmuxUidOf(undefined, 1000)).toBe(1000);
    expect(tmuxUidOf('', 1000)).toBe(1000);
    expect(tmuxUidOf('abc', 1000)).toBe(1000);
    expect(tmuxUidOf('1000', 1000)).toBe(1000);
  });
});
