import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import type { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentExecRequest, IAgentPty, IAgentPtyRequest, IAgentSide } from '@/lib/agent-side/types';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { MSG_STDOUT, REMOTE_ATTACH_LOST_CODE, RUNNER_UNAVAILABLE_REASON, TMUX_MISSING_REASON, TMUX_UNANSWERED_REASON } from '@/lib/terminal-protocol';

// S5d review r1 F1: through the runner, a fault of the connection (ETIMEDOUT, EAGAIN) is no proof that a session is
// gone. The attach that ends then closes 4001 (the client retries), never 1000 (the client closes the tab, and the tab
// is reaped). The real sessionPresence and the real terminal server, on a runner side whose calls fail as told.

const SESSION = 'pt-ws-s5d-pane-p-tab-runner1';

vi.mock('@/lib/session-host', () => ({ sessionHostOf: async () => null }));
vi.mock('@/lib/layout-store', () => ({ reconcileTabCwd: vi.fn(async () => {}) }));
vi.mock('@/lib/agent-prompt-delivery', () => ({ sessionUsesTypedDelivery: async () => false }));
vi.mock('@/lib/terminal-input', () => ({ withRecordedTerminalInput: async (_s: string, _d: string, work: () => Promise<void>) => work() }));

/** A runner side: has-session answers by `presence`; the attach is a fake terminal whose exit the test fires. */
const runnerSide = (state: { hasSession: () => Promise<void> }, kind: 'runner' | 'local' = 'runner', ptys: IAgentPtyRequest[] = []) => {
  let exit: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  const term: IAgentPty = {
    pid: 7,
    onData: () => ({ dispose: () => {} }),
    onExit: (listener) => { exit = listener; return { dispose: () => {} }; },
    write: () => {}, resize: () => {}, pause: () => {}, resume: () => {}, kill: () => {}, destroy: () => {},
  };
  const side = {
    ...LOCAL_AGENT_SIDE,
    kind,
    exec: async (request: IAgentExecRequest) => {
      if (request.args.includes('has-session')) await state.hasSession();
      return { stdout: '', stderr: '' };
    },
    pty: (request: IAgentPtyRequest) => {
      ptys.push(request);
      return term;
    },
  } as unknown as IAgentSide;
  return { side, end: (exitCode: number) => exit?.({ exitCode }) };
};

const connect = async () => {
  const ws = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send: vi.fn(), close: vi.fn() });
  const { handleConnection } = await import('@/lib/terminal-server');
  await handleConnection(ws as unknown as WebSocket, { url: '/api/terminal' } as IncomingMessage, SESSION);
  return ws;
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
/** The stdout frames sent on the socket: any send whose first byte is MSG_STDOUT. */
const stdoutFrames = (ws: { send: { mock: { calls: unknown[][] } } }) =>
  ws.send.mock.calls.filter(([data]) => data instanceof Uint8Array && data[0] === MSG_STDOUT);
const failure = (code: string | number, stderr = '') => Object.assign(new Error('failed'), { code, stderr, killed: false, signal: null });

afterEach(() => setAgentSide(LOCAL_AGENT_SIDE));

describe.each(['runner', 'local'] as const)('an attach ends (S5d r1 F1; %s side: later_local_presence_unknown)', (kind) => {
  it.each([['ETIMEDOUT'], ['EAGAIN'], ['ERUNNERLOST']])('has-session fails %s: 4001, never 1000', async (code) => {
    const state = { hasSession: async () => {} };
    const { side, end } = runnerSide(state, kind);
    setAgentSide(side);
    const ws = await connect();
    expect(ws.close).not.toHaveBeenCalled();
    state.hasSession = async () => { throw failure(code); };
    end(-1);
    await settle();
    expect(ws.close).toHaveBeenCalledWith(4001, 'Attach lost');
    expect(ws.close).not.toHaveBeenCalledWith(1000, expect.anything());
  });

  it('tmux itself says the session is gone: 1000', async () => {
    const state = { hasSession: async () => {} };
    const { side, end } = runnerSide(state, kind);
    setAgentSide(side);
    const ws = await connect();
    state.hasSession = async () => { throw failure(1, `can't find session: ${SESSION}\n`); };
    end(0);
    await settle();
    expect(ws.close).toHaveBeenCalledWith(1000, 'Session exited');
  });
});

// later_runner_down_ui (#183 r1 (2)): the client counts a run of lost attaches from open to 4001 with no frame between,
// and the first frame ends the run. So an attach that no runner answers closes 4001 with the runner reason and sends no
// stdout frame before it, and an attach that holds sends none of its own before the pane writes.
describe('no answer at the attach (later_runner_down_ui, later_local_presence_unknown)', () => {
  it.each([
    ['runner', 'ETIMEDOUT', RUNNER_UNAVAILABLE_REASON],
    ['runner', 'ERUNNERLOST', RUNNER_UNAVAILABLE_REASON],
    ['local', 'ETIMEDOUT', TMUX_UNANSWERED_REASON],
    ['local', 'ENOENT', TMUX_MISSING_REASON],
  ] as const)('%s side, has-session fails %s: 4001 with its reason, no stdout frame, no attach', async (kind, code, reason) => {
    const ptys: IAgentPtyRequest[] = [];
    setAgentSide(runnerSide({ hasSession: async () => { throw failure(code); } }, kind, ptys).side);
    const ws = await connect();
    await settle();
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(ws.close).toHaveBeenCalledWith(REMOTE_ATTACH_LOST_CODE, reason);
    expect(stdoutFrames(ws)).toEqual([]);
    expect(ptys).toEqual([]);
  });

  it('an attach that holds, on a pane that writes nothing, sends no stdout frame of its own', async () => {
    setAgentSide(runnerSide({ hasSession: async () => {} }).side);
    const ws = await connect();
    await settle();
    expect(ws.close).not.toHaveBeenCalled();
    expect(stdoutFrames(ws)).toEqual([]);
  });
});

// S8a-4 ruling: through the runner, tmux is found by the runner's own environment (TMUX_TMPDIR unset). The attach used
// to add the SERVER's TMUX_TMPDIR, so an attach and an exec could name two sockets.
describe('the attach environment (S8a-4)', () => {
  it('through the runner, the attach adds nothing to the login-shell environment', async () => {
    expect(PRISTINE_ENV.TMUX_TMPDIR).toBeTruthy();
    const ptys: IAgentPtyRequest[] = [];
    setAgentSide(runnerSide({ hasSession: async () => {} }, 'runner', ptys).side);
    await connect();
    expect(ptys).toHaveLength(1);
    expect(ptys[0]).toMatchObject({ file: 'tmux', envBase: 'shell' });
    // toEqual, not toMatchObject: an object pattern matches any object that holds more keys.
    expect(ptys[0].env).toEqual({});
  });

  it('on the local side, the attach keeps the server\'s TMUX_TMPDIR, as before', async () => {
    const ptys: IAgentPtyRequest[] = [];
    setAgentSide(runnerSide({ hasSession: async () => {} }, 'local', ptys).side);
    await connect();
    expect(ptys[0]).toMatchObject({ envBase: 'shell' });
    expect(ptys[0].env).toEqual({ TMUX_TMPDIR: PRISTINE_ENV.TMUX_TMPDIR });
  });
});
