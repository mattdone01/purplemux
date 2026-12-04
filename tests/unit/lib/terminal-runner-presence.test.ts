import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import type { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentExecRequest, IAgentPty, IAgentSide } from '@/lib/agent-side/types';

// S5d review r1 F1: through the runner, a fault of the connection (ETIMEDOUT, EAGAIN) is no proof that a session is
// gone. The attach that ends then closes 4001 (the client retries), never 1000 (the client closes the tab, and the tab
// is reaped). The real sessionPresence and the real terminal server, on a runner side whose calls fail as told.

const SESSION = 'pt-ws-s5d-pane-p-tab-runner1';

vi.mock('@/lib/session-host', () => ({ sessionHostOf: async () => null }));
vi.mock('@/lib/layout-store', () => ({ reconcileTabCwd: vi.fn(async () => {}) }));
vi.mock('@/lib/agent-prompt-delivery', () => ({ sessionUsesTypedDelivery: async () => false }));
vi.mock('@/lib/terminal-input', () => ({ withRecordedTerminalInput: async (_s: string, _d: string, work: () => Promise<void>) => work() }));

/** A runner side: has-session answers by `presence`; the attach is a fake terminal whose exit the test fires. */
const runnerSide = (state: { hasSession: () => Promise<void> }) => {
  let exit: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  const term: IAgentPty = {
    pid: 7,
    onData: () => ({ dispose: () => {} }),
    onExit: (listener) => { exit = listener; return { dispose: () => {} }; },
    write: () => {}, resize: () => {}, pause: () => {}, resume: () => {}, kill: () => {}, destroy: () => {},
  };
  const side = {
    ...LOCAL_AGENT_SIDE,
    kind: 'runner',
    exec: async (request: IAgentExecRequest) => {
      if (request.args.includes('has-session')) await state.hasSession();
      return { stdout: '', stderr: '' };
    },
    pty: () => term,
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
const failure = (code: string | number, stderr = '') => Object.assign(new Error('failed'), { code, stderr, killed: false, signal: null });

afterEach(() => setAgentSide(LOCAL_AGENT_SIDE));

describe('an attach through the runner ends (S5d r1 F1)', () => {
  it.each([['ETIMEDOUT'], ['EAGAIN'], ['ERUNNERLOST']])('has-session fails %s: 4001, never 1000', async (code) => {
    const state = { hasSession: async () => {} };
    const { side, end } = runnerSide(state);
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
    const { side, end } = runnerSide(state);
    setAgentSide(side);
    const ws = await connect();
    state.hasSession = async () => { throw failure(1, `can't find session: ${SESSION}\n`); };
    end(0);
    await settle();
    expect(ws.close).toHaveBeenCalledWith(1000, 'Session exited');
  });
});
