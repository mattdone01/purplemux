import { EventEmitter } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles, IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';

// S5b2-2d part 7b: whether a starting session's transcript, its project folder, or a resumed session's transcript is
// there is asked of the agent side, never of the server's own fs. A check that fails is read-failed: never an empty
// init ('not written yet'), never a resume with no path that looks new.

const fx = vi.hoisted(() => ({
  home: '',
  cwd: null as string | null,
  /** The code a call of the agent side rejects with, by call name, while it is set. */
  fault: {} as Record<string, string | undefined>,
  /** A tail waits for this while it is set. */
  gate: null as Promise<void> | null,
  /** A tail of `target` waits for `held`, and rejects with the code it gives, if any. */
  hold: null as { target: string; held: Promise<string | undefined> } | null,
  holding: 0,
  /** The answer of the next stat alone, while it is set. */
  statOnce: null as Promise<never> | null,
}));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  // The server sees nothing under the agents' home: only the agent side reads it.
  const existsSync = (file: import('fs').PathLike) => !String(file).startsWith(fx.home) && actual.existsSync(file);
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/tmux')>(),
  getSessionPanePid: vi.fn(async () => 4242),
  getSessionCwd: vi.fn(async () => fx.cwd),
  getPaneTitle: vi.fn(async () => null),
  checkTerminalProcess: vi.fn(async () => ({ isSafe: true, processName: 'bash' })),
  sendKeys: vi.fn(async () => {}),
}));
vi.mock('@/lib/session-host', () => ({ sessionHostOf: async () => null }));
vi.mock('@/lib/agent-launch-policy', () => ({ resolveAgentLaunchPolicyForSession: async () => null }));
vi.mock('@/lib/orchestration-activity', () => ({ recordOrchestrationLaunch: async () => {} }));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/layout-store')>(),
  updateTabAgentSessionId: vi.fn(async () => {}),
  updateTabAgentState: vi.fn(async () => {}),
  updateTabAgentSummary: vi.fn(async () => {}),
  updateTabLastUserMessage: vi.fn(async () => {}),
}));
const sm = vi.hoisted(() => ({
  /** The session that a hook named for the tab, by provider (later_connect_hook_session). */
  hookSessions: {} as Record<string, { sessionId: string; jsonlPath: string | null }>,
  /** The tab's stored session. */
  stored: null as string | null,
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({
  notifyLastUserMessage: vi.fn(),
  markAgentLaunch: vi.fn(),
  hookSessionFor: (_tmuxSession: string, providerId: string) => sm.hookSessions[providerId] ?? null,
  agentSessionIdForTmuxSession: () => sm.stored,
}) }));

fx.home = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-timeline-checks-'));

const { agentSide, setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { LOCAL_AGENT_FILES } = await import('@/lib/agent-side/local-files');
const { getProviderByPanelType } = await import('@/lib/providers');
const { handleTimelineConnection } = await import('@/lib/timeline-server');
const { updateTabAgentSessionId } = await import('@/lib/layout-store');

interface IArmed { request: IAgentWatchRequest; handlers: IAgentWatchHandlers; closed: boolean }
let armed: IArmed[] = [];
let made: string[] = [];

const failing = async (call: string) => {
  const code = fx.fault[call];
  if (code) throw Object.assign(new Error(`${code}: ${call}`), { code });
};

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  ping() {}
  close() { this.readyState = 3; this.emit('close'); }
}

const line = (content: string) =>
  `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-04T06:00:00.000Z', sessionId: 's', message: { role: 'user', content } })}\n`;
const readFailed = (code: string) => ({ type: 'timeline:error', code: 'read-failed', readCode: code, message: 'The transcript could not be read' });
const inits = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:init');
const errors = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:error');
const served = (ws: FakeSocket, text: string) => inits(ws).filter((m) => JSON.stringify(m.entries).includes(text));
const pending = () => (globalThis as unknown as { __pmuxTimelinePendingJsonlWatchers: Map<string, unknown> }).__pmuxTimelinePendingJsonlWatchers;
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

let n = 0;
let session = '';
let sessionId = '';
let project = '';
let file = '';
const watchOf = (name: string) => armed.find((a) => a.request.kind === 'dir' && a.request.name === name);

const claude = () => {
  const provider = getProviderByPanelType('claude-code');
  if (!provider) throw new Error('no claude provider');
  return provider;
};

/**
 * The pane's session, as the connect's detect names it: running with no transcript, or not running. `runState` is the
 * answer of the check for an agent that starts before its session is known.
 */
const connect = async (
  status: 'running' | 'not-running',
  hint = '',
  onSocket: (ws: FakeSocket) => void = () => {},
  runState: 'running' | 'not-running' | 'unknown' = 'not-running',
) => {
  vi.spyOn(claude(), 'watchSessions').mockReturnValue({ stop: () => {} });
  vi.spyOn(claude(), 'agentRunState').mockResolvedValue(runState);
  const running = status === 'running';
  vi.spyOn(claude(), 'detectActiveSession').mockResolvedValue({
    status, sessionId: running ? sessionId : null, jsonlPath: null, pid: running ? 7 : null, startedAt: null, cwd: running ? `/srv/checks-${n}` : null,
  });
  const ws = new FakeSocket();
  onSocket(ws);
  await handleTimelineConnection(ws as never, { url: `/api/timeline?session=${session}&panelType=claude-code${hint}` } as never);
  return ws;
};

const message = async (ws: FakeSocket, body: Record<string, unknown>) => {
  const [handler] = ws.listeners('message') as Array<(raw: Buffer) => Promise<void>>;
  await handler(Buffer.from(JSON.stringify(body)));
};

const resume = async (ws: FakeSocket) => {
  ws.sent = [];
  await message(ws, { type: 'timeline:resume', sessionId, tmuxSession: session });
};

/** Holds each tail of `target` alone until the returned call, then rejects it with `code` or lets it go on. */
const hold = (target: string) => {
  let release = (_code?: string) => {};
  const held = new Promise<string | undefined>((resolve) => { release = resolve; });
  fx.hold = { target, held };
  return (code?: string) => release(code);
};

/** Another transcript of the same project, which the client subscribes to by itself. */
const subscribeToOther = async (ws: FakeSocket) => {
  const other = path.join(project, '0f9e2c4a-1111-4222-8333-999999999999.jsonl');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(other, line('the client chose this'));
  await message(ws, { type: 'timeline:subscribe', jsonlPath: other });
  expect(served(ws, 'the client chose this')).toHaveLength(1);
};

beforeEach(() => {
  n += 1;
  armed = [];
  made = [];
  session = `pt-ws-a-pane-b-tab-c${n}`;
  sessionId = `0f9e2c4a-1111-4222-8333-4444555588${String(n).padStart(2, '0')}`;
  // The tab's own Claude home (workspace ws-a).
  project = path.join(fx.home, '.purplemux', 'workspaces', 'ws-a', 'claude-home', 'projects', `-srv-checks-${n}`);
  file = path.join(project, `${sessionId}.jsonl`);
  fsSync.mkdirSync(path.dirname(path.dirname(project)), { recursive: true });
  const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
  files.tail = async (target, request) => {
    await fx.gate;
    if (fx.hold?.target === target) {
      fx.holding += 1;
      const code = await fx.hold.held;
      if (code) throw Object.assign(new Error(code), { code });
    }
    await failing('tail');
    return LOCAL_AGENT_FILES.tail(target, request);
  };
  files.stat = async (target, options) => { const once = fx.statOnce; fx.statOnce = null; await once; await failing('stat'); return LOCAL_AGENT_FILES.stat(target, options); };
  files.mkdir = async (dir, options) => { made.push(dir); await failing('mkdir'); return LOCAL_AGENT_FILES.mkdir(dir, options); };
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    files,
    watch: (request, handlers) => {
      const entry: IArmed = { request, handlers, closed: false };
      armed.push(entry);
      return { ready: Promise.resolve(), close: () => { entry.closed = true; } };
    },
  });
});
afterEach(() => {
  sm.hookSessions = {};
  sm.stored = null;
  fx.cwd = null;
  fx.fault = {};
  fx.gate = null;
  fx.statOnce = null;
  fx.hold = null;
  fx.holding = 0;
  setAgentSide(null);
  vi.restoreAllMocks();
});
afterAll(() => fsSync.rmSync(fx.home, { recursive: true, force: true }));

describe('the wait for a starting session\'s transcript asks the agent side', () => {
  it('a transcript only the agent side sees is served, and no folder is watched', async () => {
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('already there'));
    const ws = await connect('running');
    await vi.waitFor(() => expect(served(ws, 'already there')).toHaveLength(1));
    expect(watchOf(path.basename(file))).toBeUndefined();
    expect(pending().has(session)).toBe(false);
    ws.close();
  });

  it('a project folder only the agent side sees is watched itself; the file arrives and is served once', async () => {
    await fs.mkdir(project, { recursive: true });
    const ws = await connect('running');
    await vi.waitFor(() => expect(watchOf(path.basename(file))).toBeDefined());
    expect(watchOf(path.basename(project))).toBeUndefined();
    await settle();
    await fs.writeFile(file, line('arrived'));
    const watch = watchOf(path.basename(file)) as IArmed;
    watch.handlers.onChange();
    watch.handlers.onChange();
    await vi.waitFor(() => expect(served(ws, 'arrived')).toHaveLength(1));
    await settle();
    expect(served(ws, 'arrived')).toHaveLength(1);
    expect(watch.closed).toBe(true);
    expect(errors(ws)).toEqual([]);
    ws.close();
  });

  it('a check that fails is read-failed; the watch stays, and the next event serves the file', async () => {
    await fs.mkdir(project, { recursive: true });
    const ws = await connect('running');
    await vi.waitFor(() => expect(watchOf(path.basename(file))).toBeDefined());
    await settle();
    await fs.writeFile(file, line('after the failure'));
    fx.fault.tail = 'ERUNNERDOWN';
    const watch = watchOf(path.basename(file)) as IArmed;
    watch.handlers.onChange();
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]));
    expect(watch.closed).toBe(false);
    fx.fault = {};
    watch.handlers.onChange();
    await vi.waitFor(() => expect(served(ws, 'after the failure')).toHaveLength(1));
    ws.close();
  });

  it('a project folder that cannot be checked is read-failed, never a folder not made yet', async () => {
    await fs.mkdir(project, { recursive: true });
    fx.fault.stat = 'EACCES';
    const ws = await connect('running');
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('EACCES')]));
    expect(armed).toEqual([]);
    expect(pending().has(session)).toBe(false);
    ws.close();
  });

  it('a folder check that fails on an event is read-failed; the parent watch stays, and the next event goes on', async () => {
    const ws = await connect('running');
    await vi.waitFor(() => expect(watchOf(path.basename(project))).toBeDefined());
    await settle();
    await fs.mkdir(project, { recursive: true });
    fx.fault.stat = 'ETIMEDOUT';
    const parent = watchOf(path.basename(project)) as IArmed;
    parent.handlers.onChange();
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ETIMEDOUT')]));
    expect(parent.closed).toBe(false);
    fx.fault = {};
    parent.handlers.onChange();
    await vi.waitFor(() => expect(watchOf(path.basename(file))).toBeDefined());
    expect(parent.closed).toBe(true);
    ws.close();
  });

  it('a projects folder the agent side cannot make is read-failed: no watch can see the transcript', async () => {
    fx.fault.mkdir = 'ERUNNERLOST';
    const ws = await connect('running');
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ERUNNERLOST')]));
    expect(armed).toEqual([]);
    expect(pending().has(session)).toBe(false);
    ws.close();
  });

  it('a transcript that is a link out of its root is refused, and nothing is watched', async () => {
    const outside = path.join(fx.home, `outside-${n}.jsonl`);
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(outside, line('outside'));
    await fs.symlink(outside, file);
    const ws = await connect('running');
    await vi.waitFor(() => expect(errors(ws)).toEqual([expect.objectContaining({ code: 'forbidden-path' })]));
    expect(served(ws, 'outside')).toEqual([]);
    expect(armed).toEqual([]);
    ws.close();
  });

  it('a read-failed gives way to the empty init when the read works again and there is still no file', async () => {
    await fs.mkdir(project, { recursive: true });
    const ws = await connect('running');
    await vi.waitFor(() => expect(watchOf(path.basename(file))).toBeDefined());
    await settle();
    const before = inits(ws).length;
    const watch = watchOf(path.basename(file)) as IArmed;
    watch.handlers.onChange();
    await settle();
    expect(inits(ws)).toHaveLength(before);
    fx.fault.tail = 'ERUNNERDOWN';
    watch.handlers.onChange();
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]));
    fx.fault = {};
    watch.handlers.onChange();
    await vi.waitFor(() => expect(inits(ws)).toHaveLength(before + 1));
    expect(ws.sent.at(-1)).toMatchObject({ type: 'timeline:init', entries: [], sessionId });
    watch.handlers.onChange();
    await settle();
    expect(inits(ws)).toHaveLength(before + 1);
    ws.close();
  });

  it('a read-failed gives way to the empty init when the project folder can be checked again and is not there', async () => {
    const ws = await connect('running');
    await vi.waitFor(() => expect(watchOf(path.basename(project))).toBeDefined());
    await settle();
    const parent = watchOf(path.basename(project)) as IArmed;
    fx.fault.stat = 'ETIMEDOUT';
    parent.handlers.onChange();
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ETIMEDOUT')]));
    fx.fault = {};
    parent.handlers.onChange();
    await vi.waitFor(() => expect(ws.sent.at(-1)).toMatchObject({ type: 'timeline:init', entries: [], sessionId }));
    expect(parent.closed).toBe(false);
    ws.close();
  });

  it('a folder check that fails after its client left does not end the next client\'s wait', async () => {
    let fail = () => {};
    const first = new Promise<never>((_resolve, reject) => { fail = () => reject(Object.assign(new Error('late'), { code: 'EIO' })); });
    first.catch(() => {});
    fx.statOnce = first;
    const left = await connect('running');
    await vi.waitFor(() => expect(fx.statOnce).toBeNull());
    left.close();
    const ws = await connect('running');
    await vi.waitFor(() => expect(watchOf(path.basename(project))).toBeDefined());
    fail();
    await settle();
    expect(pending().has(session)).toBe(true);
    expect(errors(ws)).toEqual([]);
    ws.close();
  });

  it('a client that leaves while a check of a written file runs: the check that ends later binds nothing', async () => {
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('too late'));
    let open = () => {};
    fx.gate = new Promise<void>((resolve) => { open = resolve; });
    const ws = await connect('running');
    ws.close();
    vi.mocked(updateTabAgentSessionId).mockClear();
    open();
    await settle();
    expect(updateTabAgentSessionId).not.toHaveBeenCalled();
  });

  it('a client that leaves while the first check runs makes no folder and arms no watch', async () => {
    let open = () => {};
    fx.gate = new Promise<void>((resolve) => { open = resolve; });
    const ws = await connect('running');
    expect(pending().has(session)).toBe(true);
    ws.close();
    expect(pending().has(session)).toBe(false);
    open();
    await settle();
    expect(made).toEqual([]);
    expect(armed).toEqual([]);
  });
});

// #205: every other test here answers 'not-running' to the run-state check. These pin what each answer does.
describe('an agent that starts in the pane before its session is known', () => {
  const waiting = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:session-changed' && m.reason === 'session-waiting');

  it('not running: one empty init, and no wait for a starting agent', async () => {
    const ws = await connect('not-running');
    expect(waiting(ws)).toEqual([]);
    expect(inits(ws)).toEqual([expect.not.objectContaining({ isClaudeStarting: true })]);
    expect(inits(ws)).toHaveLength(1);
    expect(claude().detectActiveSession).toHaveBeenCalledTimes(1);
    expect(claude().watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.objectContaining({
      baseline: expect.objectContaining({ status: 'not-running' }), callerShowsRunning: false,
    }));
    ws.close();
  });

  it('running: the client waits for the agent, the session is detected again, and the init says it starts', async () => {
    const ws = await connect('not-running', '', () => {}, 'running');
    expect(waiting(ws)).toHaveLength(1);
    expect(claude().detectActiveSession).toHaveBeenCalledTimes(2);
    expect(inits(ws)).toEqual([expect.objectContaining({ sessionId: '', isClaudeStarting: true })]);
    // The baseline stays the connect's own detect; the agent the client was told starts is a separate option (#214 r2 (1)).
    expect(claude().watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.objectContaining({
      baseline: expect.objectContaining({ status: 'not-running', sessionId: null }), callerShowsRunning: true,
    }));
    ws.close();
  });

  it('unknown: read-failed, never an empty init', async () => {
    const ws = await connect('not-running', '', () => {}, 'unknown');
    expect(errors(ws)).toEqual([readFailed('unreadable')]);
    expect(inits(ws)).toEqual([]);
    expect(waiting(ws)).toEqual([]);
    ws.close();
  });

  it('a session that the client names is not checked for a starting agent', async () => {
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('named'));
    const ws = await connect('not-running', `&agentSessionId=${sessionId}`, () => {}, 'running');
    expect(claude().agentRunState).not.toHaveBeenCalled();
    expect(waiting(ws)).toEqual([]);
    ws.close();
  });
});

describe('a session named at connect', () => {
  const hint = () => `&agentSessionId=${sessionId}`;

  it('its transcript is found through the agent side', async () => {
    fx.cwd = `/srv/checks-${n}`;
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('stopped session'));
    const ws = await connect('not-running', hint());
    expect(served(ws, 'stopped session')).toHaveLength(1);
    ws.close();
  });

  it('a check that fails is read-failed, never an empty init', async () => {
    fx.cwd = `/srv/checks-${n}`;
    fx.fault.tail = 'ERUNNERDOWN';
    const ws = await connect('not-running', hint());
    expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]);
    expect(inits(ws)).toEqual([]);
    ws.close();
  });

  it.each([['fails', 'ERUNNERDOWN'], ['finds no file', undefined]])('a check that %s after the client left sends nothing and watches nothing', async (_what, code) => {
    fx.cwd = `/srv/checks-${n}`;
    const release = hold(file);
    let socket: FakeSocket | undefined;
    const connected = connect('not-running', hint(), (ws) => { socket = ws; });
    await vi.waitFor(() => expect(fx.holding).toBe(1));
    const ws = socket as FakeSocket;
    ws.emit('close');
    const before = ws.sent.length;
    release(code);
    await connected;
    expect(ws.sent).toHaveLength(before);
    expect(vi.mocked(claude().watchSessions)).not.toHaveBeenCalled();
  });

  it.each([['fails', 'ERUNNERDOWN'], ['finds no file', undefined]])('a check that %s sends nothing over a transcript the client subscribed to meanwhile', async (_what, code) => {
    fx.cwd = `/srv/checks-${n}`;
    const release = hold(file);
    let socket: FakeSocket | undefined;
    const connected = connect('not-running', hint(), (ws) => { socket = ws; });
    await vi.waitFor(() => expect(fx.holding).toBe(1));
    const ws = socket as FakeSocket;
    await subscribeToOther(ws);
    const before = ws.sent.length;
    release(code);
    await connected;
    expect(ws.sent.slice(before)).toEqual([]);
    ws.close();
  });

  it.each(['grok-cli', 'codex-cli'])('a %s session store that cannot be listed is read-failed, never an empty init', async (panelType) => {
    const provider = getProviderByPanelType(panelType);
    if (!provider) throw new Error(`no ${panelType} provider`);
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null });
    const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
    files.list = async () => { throw Object.assign(new Error('down'), { code: 'ERUNNERDOWN' }); };
    setAgentSide({ ...LOCAL_AGENT_SIDE, files });
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: `/api/timeline?session=${session}&panelType=${panelType}${hint()}` } as never);
    expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]);
    expect(inits(ws)).toEqual([]);
    ws.close();
  });
});

describe('a codex or grok tab, whose transcript is not in the Claude folder that the wait looks in', () => {
  /** A client of the provider, where a folder that `broken` names cannot be listed (by default none can). */
  const connectTo = async (panelType: 'codex-cli' | 'grok-cli', status: 'running' | 'not-running', broken: (dir: string) => boolean = () => true, unread?: string) => {
    const provider = getProviderByPanelType(panelType);
    if (!provider) throw new Error(`no ${panelType} provider`);
    const running = status === 'running';
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
    vi.spyOn(provider, 'agentRunState').mockResolvedValue('not-running');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({
      status, sessionId: running ? sessionId : null, jsonlPath: null, pid: running ? 7 : null, startedAt: null, cwd: running ? `/srv/checks-${n}` : null,
      ...(unread && { unread }),
    });
    vi.spyOn(provider, 'buildResumeCommand').mockResolvedValue('resume');
    const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
    files.list = async (dir, ...rest) => {
      if (broken(dir)) throw Object.assign(new Error('down'), { code: 'ERUNNERDOWN' });
      return LOCAL_AGENT_FILES.list(dir, ...rest);
    };
    setAgentSide({ ...agentSide(), files });
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: `/api/timeline?session=${session}&panelType=${panelType}` } as never);
    return ws;
  };

  /** The wait's checks of the Claude folder all answer absent, and none takes the error off the screen. */
  const expectErrorStays = async (ws: FakeSocket) => {
    await vi.waitFor(() => expect(watchOf(path.basename(project))).toBeDefined());
    watchOf(path.basename(project))?.handlers.onChange();
    await settle();
    expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]);
    expect(inits(ws)).toEqual([]);
    ws.close();
  };

  it('a running codex with no path and a store that cannot be listed: read-failed stays', async () => {
    await expectErrorStays(await connectTo('codex-cli', 'running'));
  });

  it('the same when the detection already said unread (#197)', async () => {
    await expectErrorStays(await connectTo('codex-cli', 'running', () => true, 'EIO'));
  });

  it('a running codex whose transcript is absent is the empty init, also when the detection said unread a moment before', async () => {
    for (const unread of [undefined, 'EIO']) {
      const ws = await connectTo('codex-cli', 'running', () => false, unread);
      expect(inits(ws)).toEqual([expect.objectContaining({ entries: [], sessionId })]);
      expect(errors(ws)).toEqual([]);
      ws.close();
    }
  });

  it('a grok session that can be read is served at connect while another grok home cannot be listed (#198 r1 (1))', async () => {
    // ~/.grok is looked in first, so its failure comes before the session is found.
    const other = path.join(fx.home, '.grok');
    const group = path.join(fx.home, '.purplemux', 'workspaces', 'ws-a', 'grok-home', 'sessions', `%2Fsrv%2Fchecks-${n}`, sessionId);
    await fs.mkdir(group, { recursive: true });
    await fs.mkdir(path.join(other, 'sessions'), { recursive: true });
    await fs.writeFile(path.join(group, 'updates.jsonl'), `${JSON.stringify({ timestamp: 1_796_000_000, method: 'session/update', params: { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'readable' } } } })}\n`);
    const failed: string[] = [];
    const ws = await connectTo('grok-cli', 'running', (dir) => dir.startsWith(other) && failed.push(dir) > 0);
    await vi.waitFor(() => expect(served(ws, 'readable')).toHaveLength(1));
    expect(failed).not.toEqual([]);
    expect(errors(ws)).toEqual([]);
    ws.close();
  });

  it('a grok resume with a store that cannot be listed: read-failed stays', async () => {
    const ws = await connectTo('grok-cli', 'not-running');
    fx.cwd = `/srv/checks-${n}`;
    await resume(ws);
    await expectErrorStays(ws);
  });
});

describe('a codex or grok connect starts from the session that a hook named (later_connect_hook_session)', () => {
  const B = '0f9e2c4a-bbbb-4222-8333-0000000000bb';
  const codexRollout = async (id: string, text: string) => {
    const rollout = path.join(fx.home, '.codex', 'sessions', '2026', '12', '04', `rollout-2026-12-04T06-00-00-${id}.jsonl`);
    await fs.mkdir(path.dirname(rollout), { recursive: true });
    await fs.writeFile(rollout, [
      JSON.stringify({ timestamp: '2026-12-04T06:00:00.000Z', type: 'session_meta', payload: { id, cwd: `/srv/checks-${n}`, timestamp: '2026-12-04T06:00:00.000Z' } }),
      JSON.stringify({ timestamp: '2026-12-04T06:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: text } }),
    ].join('\n') + '\n');
    return rollout;
  };
  /** A connect whose detect names `detected` (the session of the arguments, or none). */
  const connectWith = async (
    panelType: 'codex-cli' | 'grok-cli' | 'claude-code',
    status: 'running' | 'not-running' | 'unknown',
    detected: string | null,
  ) => {
    const provider = getProviderByPanelType(panelType);
    if (!provider) throw new Error(`no ${panelType} provider`);
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
    vi.spyOn(provider, 'agentRunState').mockResolvedValue('not-running');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({
      status, sessionId: detected, jsonlPath: null, pid: status === 'running' ? 7 : null, startedAt: null, cwd: status === 'running' ? `/srv/checks-${n}` : null,
    });
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: `/api/timeline?session=${session}&panelType=${panelType}` } as never);
    return { ws, provider };
  };
  const changed = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:session-changed').map((m) => m.newSessionId);

  describe('a hook that lands during the connect\'s awaits (#221 r1 (3))', () => {
    const A = '0f9e2c4a-aaaa-4222-8333-0000000000aa';
    /** A codex resumed with A: the connect's store lookup of A is where the hook naming `hook` lands. */
    const connectWhileHook = async (hook: () => void) => {
      await codexRollout(A, 'the arguments session');
      const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
      let landed = false;
      files.list = async (...args) => {
        if (!landed) { landed = true; hook(); }
        return LOCAL_AGENT_FILES.list(...args);
      };
      setAgentSide({ ...agentSide(), files });
      return connectWith('codex-cli', 'running', A);
    };

    it('the connect shows the hook\'s session once its watch starts', async () => {
      const rollout = await codexRollout(B, 'named during the connect');
      const { ws, provider } = await connectWhileHook(() => { sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout }; });
      await vi.waitFor(() => expect(served(ws, 'named during the connect')).toHaveLength(1));
      expect(changed(ws).at(-1)).toBe(B);
      expect(provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.objectContaining({ hookSession: { sessionId: B, jsonlPath: rollout } }));
      ws.close();
    });

    it('a hook session with no path yet: the client is told the session, and the watch looks it up at its next poll', async () => {
      const lookAgain = vi.fn();
      const provider = getProviderByPanelType('codex-cli')!;
      const { ws } = await connectWhileHook(() => {
        sm.hookSessions.codex = { sessionId: B, jsonlPath: null };
        vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {}, lookAgain });
      });
      expect(changed(ws).at(-1)).toBe(B);
      expect(lookAgain).toHaveBeenCalledWith(B, 'unresolved');
      ws.close();
    });

    it('a hook that names the same session with a transcript, while the connect\'s own lookup fails, serves it', async () => {
      const rollout = await codexRollout(A, 'its transcript, from the hook');
      const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
      files.list = async () => {
        sm.hookSessions.codex = { sessionId: A, jsonlPath: rollout };
        throw Object.assign(new Error('down'), { code: 'ERUNNERDOWN' });
      };
      setAgentSide({ ...agentSide(), files });
      const { ws } = await connectWith('codex-cli', 'running', A);
      await vi.waitFor(() => expect(served(ws, 'its transcript, from the hook')).toHaveLength(1));
      ws.close();
    });

    const pending = () => (globalThis as unknown as { __pmuxTimelinePendingJsonlWatchers: Map<string, unknown> }).__pmuxTimelinePendingJsonlWatchers;

    it('a connect that joins a shared watch does not re-read: that watch heard the hook live (#221 r2 (1))', async () => {
      const first = await connectWhileHook(() => {});
      await vi.waitFor(() => expect(served(first.ws, 'the arguments session')).toHaveLength(1));
      first.ws.sent = [];
      const rollout = await codexRollout(B, 'named during the second connect');
      const second = await connectWhileHook(() => { sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout }; });
      await settle();
      expect(first.ws.sent).toEqual([]);
      expect(changed(second.ws)).toEqual([A]);
      expect(served(second.ws, 'named during the second connect')).toEqual([]);
      first.ws.close();
      second.ws.close();
    });

    it('a report of the session a client follows, with no path, keeps its transcript: the provider names the rollout\'s session', async () => {
      let report: ((info: import('@/types/timeline').ISessionInfo) => void) | null = null;
      const provider = getProviderByPanelType('codex-cli')!;
      const { ws } = await connectWhileHook(() => {
        vi.spyOn(provider, 'watchSessions').mockImplementation((_pid, onChange) => { report = onChange; return { stop: () => {} }; });
      });
      await vi.waitFor(() => expect(served(ws, 'the arguments session')).toHaveLength(1));
      ws.sent = [];
      report!({ status: 'running', sessionId: A, jsonlPath: null, pid: 7, startedAt: null, cwd: null });
      await settle();
      expect(ws.sent.filter((m) => m.type === 'timeline:session-changed')).toEqual([]);
      // Still followed: the client stays on the watch of A's rollout.
      const rollout = path.join(fx.home, '.codex', 'sessions', '2026', '12', '04', `rollout-2026-12-04T06-00-00-${A}.jsonl`);
      const fileWatchers = (globalThis as unknown as { __pmuxTimelineFileWatchers: Map<string, { connections: Set<unknown> }> }).__pmuxTimelineFileWatchers;
      expect(fileWatchers.get(rollout)?.connections.has(ws)).toBe(true);
      ws.close();
    });

    it('a re-read that moved the client starts no wait for the old session\'s file (#221 r2 (3))', async () => {
      const rollout = await codexRollout(B, 'moved by the re-read');
      const { ws } = await connectWhileHook(() => { sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout }; });
      await vi.waitFor(() => expect(served(ws, 'moved by the re-read')).toHaveLength(1));
      expect(pending().has(session)).toBe(false);
      ws.close();
    });

    it('with no re-read, the connect still waits for the file of the session it shows (the control)', async () => {
      const { ws } = await connectWhileHook(() => {});
      expect(pending().has(session)).toBe(true);
      ws.close();
    });

    it('no hook during the connect: the change path does not run', async () => {
      const { ws } = await connectWhileHook(() => {});
      await vi.waitFor(() => expect(served(ws, 'the arguments session')).toHaveLength(1));
      expect(changed(ws)).toEqual([A]);
      ws.close();
    });
  });

  it('gap 2: a codex with no session in its arguments, whose SessionStart came before the connect, shows that session', async () => {
    const rollout = await codexRollout(B, 'named by the hook');
    sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout };
    const { ws, provider } = await connectWith('codex-cli', 'running', null);
    await vi.waitFor(() => expect(served(ws, 'named by the hook')).toHaveLength(1));
    expect(changed(ws)).toEqual([B]);
    expect(inits(ws)).toEqual([expect.objectContaining({ sessionId: B, jsonlPath: rollout })]);
    expect(provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.objectContaining({
      hookSession: { sessionId: B, jsonlPath: rollout },
      // The baseline stays the connect's own detect (#214 r2 (1)).
      baseline: expect.objectContaining({ status: 'running', sessionId: null }),
    }));
    ws.close();
  });

  it('gap 1: a codex resumed with A, after /new gave B, shows B and never reads A', async () => {
    const A = sessionId;
    await codexRollout(A, 'the old session');
    const rollout = await codexRollout(B, 'after /new');
    sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout };
    sm.stored = B;
    const { ws, provider } = await connectWith('codex-cli', 'running', A);
    await vi.waitFor(() => expect(served(ws, 'after /new')).toHaveLength(1));
    expect(served(ws, 'the old session')).toEqual([]);
    expect(changed(ws)).toEqual([B]);
    expect(provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.objectContaining({
      hookSession: { sessionId: B, jsonlPath: rollout },
    }));
    // The tab already stores B (the hook stored it): no write per connect.
    expect(updateTabAgentSessionId).not.toHaveBeenCalledWith(session, expect.anything(), A);
    expect(updateTabAgentSessionId).not.toHaveBeenCalledWith(session, expect.anything(), B);
    ws.close();
  });

  it('writes the tab\'s session when the stored one differs', async () => {
    const rollout = await codexRollout(B, 'after /new');
    sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout };
    sm.stored = sessionId;
    const { ws } = await connectWith('codex-cli', 'running', sessionId);
    await vi.waitFor(() => expect(served(ws, 'after /new')).toHaveLength(1));
    expect(updateTabAgentSessionId).toHaveBeenCalledWith(session, expect.objectContaining({ id: 'codex' }), B);
    expect(updateTabAgentSessionId).not.toHaveBeenCalledWith(session, expect.anything(), sessionId);
    ws.close();
  });

  it('a grok after /new: the hook session with no path is found in the grok store', async () => {
    const group = path.join(fx.home, '.purplemux', 'workspaces', 'ws-a', 'grok-home', 'sessions', `%2Fsrv%2Fchecks-${n}`, B);
    await fs.mkdir(group, { recursive: true });
    await fs.writeFile(path.join(group, 'updates.jsonl'), `${JSON.stringify({ timestamp: 1_796_000_000, method: 'session/update', params: { sessionId: B, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'grok after /new' } } } })}\n`);
    sm.hookSessions.grok = { sessionId: B, jsonlPath: null };
    const { ws, provider } = await connectWith('grok-cli', 'running', sessionId);
    await vi.waitFor(() => expect(served(ws, 'grok after /new')).toHaveLength(1));
    expect(changed(ws)).toEqual([B]);
    expect(provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.objectContaining({
      hookSession: { sessionId: B, jsonlPath: null },
    }));
    ws.close();
  });

  it('with no hook session, or one of another provider, the connect reads the detect as before', async () => {
    const A = sessionId;
    await codexRollout(A, 'the arguments\' session');
    sm.hookSessions.grok = { sessionId: B, jsonlPath: null };
    const { ws, provider } = await connectWith('codex-cli', 'running', A);
    await vi.waitFor(() => expect(served(ws, 'the arguments\' session')).toHaveLength(1));
    expect(changed(ws)).toEqual([A]);
    expect(provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.not.objectContaining({ hookSession: expect.anything() }));
    ws.close();
  });

  it('a hook session never stands for an agent the detect does not find running', async () => {
    sm.hookSessions.codex = { sessionId: B, jsonlPath: await codexRollout(B, 'gone agent') };
    const stopped = await connectWith('codex-cli', 'not-running', null);
    expect(served(stopped.ws, 'gone agent')).toEqual([]);
    expect(inits(stopped.ws)).toEqual([expect.objectContaining({ sessionId: '', entries: [] })]);
    expect(stopped.provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.not.objectContaining({ hookSession: expect.anything() }));
    stopped.ws.close();
    const unknown = await connectWith('codex-cli', 'unknown', null);
    expect(errors(unknown.ws)).toEqual([readFailed('unreadable')]);
    expect(served(unknown.ws, 'gone agent')).toEqual([]);
    unknown.ws.close();
  });

  /** A codex that starts during the connect: the first detect sees none, the recheck names `recheckId`. */
  const connectStarting = async (recheckId: string | null) => {
    const provider = getProviderByPanelType('codex-cli')!;
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
    vi.spyOn(provider, 'agentRunState').mockResolvedValue('running');
    vi.spyOn(provider, 'detectActiveSession')
      .mockResolvedValueOnce({ status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null })
      .mockResolvedValue({ status: 'running', sessionId: recheckId, jsonlPath: null, pid: 7, startedAt: null, cwd: `/srv/checks-${n}` });
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: `/api/timeline?session=${session}&panelType=codex-cli` } as never);
    return { ws, provider };
  };

  it('the recheck of a codex that starts during the connect and names no session reads the hook session (gap 2)', async () => {
    const rollout = await codexRollout(B, 'started with a hook');
    sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout };
    const { ws, provider } = await connectStarting(null);
    await vi.waitFor(() => expect(served(ws, 'started with a hook')).toHaveLength(1));
    expect(changed(ws)).toEqual(['', B]);
    // The connect saw no running codex: its watch is not seeded, and the codex's own hooks reach it live.
    expect(provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.not.objectContaining({ hookSession: expect.anything() }));
    ws.close();
  });

  it('the recheck of a codex that starts and names its own session keeps it: the record may be the last agent\'s (#221 r1 (6))', async () => {
    const rollout = await codexRollout(B, 'the last agent');
    sm.hookSessions.codex = { sessionId: B, jsonlPath: rollout };
    const { ws } = await connectStarting(sessionId);
    await vi.waitFor(() => expect(changed(ws)).toEqual(['', sessionId]));
    await settle();
    expect(served(ws, 'the last agent')).toEqual([]);
    ws.close();
  });

  it('claude reads its own detect: a hook session is not asked for', async () => {
    sm.hookSessions.claude = { sessionId: B, jsonlPath: null };
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('claude detect'));
    const { ws, provider } = await connectWith('claude-code', 'running', sessionId);
    await vi.waitFor(() => expect(served(ws, 'claude detect')).toHaveLength(1));
    expect(changed(ws)).toEqual([sessionId]);
    expect(provider.watchSessions).toHaveBeenCalledWith(4242, expect.any(Function), expect.not.objectContaining({ hookSession: expect.anything() }));
    ws.close();
  });
});

describe('a connect whose transcript lookup failed asks the session watch to look again (#197 r2 ruling 2)', () => {
  /** The session watch of the pane: its report callback and its requests to look again. */
  const watch = { onChange: null as ((info: import('@/types/timeline').ISessionInfo) => void) | null, lookAgain: vi.fn() };
  /** Listings fail with ERUNNERDOWN while `fault.down`. */
  const fault = { down: true };
  const connectIn = async (panelType: 'codex-cli' | 'grok-cli', options: { lookAgain?: boolean } = {}) => {
    const provider = getProviderByPanelType(panelType)!;
    vi.spyOn(provider, 'watchSessions').mockImplementation((_pid, onChange) => {
      watch.onChange = onChange;
      return options.lookAgain === false ? { stop: () => {} } : { stop: () => {}, lookAgain: watch.lookAgain };
    });
    vi.spyOn(provider, 'agentRunState').mockResolvedValue('not-running');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({
      status: 'running', sessionId, jsonlPath: null, pid: 7, startedAt: null, cwd: `/srv/checks-${n}`,
    });
    const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
    files.list = async (dir, ...rest) => {
      if (fault.down) throw Object.assign(new Error('down'), { code: 'ERUNNERDOWN' });
      return LOCAL_AGENT_FILES.list(dir, ...rest);
    };
    setAgentSide({ ...agentSide(), files });
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: `/api/timeline?session=${session}&panelType=${panelType}` } as never);
    return ws;
  };
  beforeEach(() => { fault.down = true; watch.onChange = null; watch.lookAgain = vi.fn(); });

  it.each(['codex-cli', 'grok-cli'] as const)('%s: the connect sends read-failed and asks the watch to look again', async (panelType) => {
    const ws = await connectIn(panelType);
    expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]);
    expect(watch.lookAgain).toHaveBeenCalledTimes(1);
    expect(watch.lookAgain).toHaveBeenCalledWith(sessionId, 'ERUNNERDOWN');
    ws.close();
  });

  it('a second client that connects in the fault, while the watch exists, asks it again', async () => {
    const first = await connectIn('codex-cli');
    const second = await connectIn('codex-cli');
    expect(errors(second)).toEqual([readFailed('ERUNNERDOWN')]);
    expect(watch.lookAgain).toHaveBeenCalledTimes(2);
    first.close();
    second.close();
  });

  it('a connect whose lookup reads asks nothing', async () => {
    fault.down = false;
    const ws = await connectIn('codex-cli');
    expect(errors(ws)).toEqual([]);
    expect(watch.lookAgain).not.toHaveBeenCalled();
    ws.close();
  });

  it('a watch that does not offer it (claude\'s) is not asked, and the connect still sends read-failed', async () => {
    const ws = await connectIn('codex-cli', { lookAgain: false });
    expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]);
    expect(watch.lookAgain).not.toHaveBeenCalled();
    ws.close();
  });

  it('the fault ends and the watch reports the transcript: the client gets it in place of the read-failed', async () => {
    const ws = await connectIn('codex-cli');
    fault.down = false;
    const rollout = path.join(fx.home, '.codex', 'sessions', '2026', '12', '04', `rollout-2026-12-04T06-00-00-${sessionId}.jsonl`);
    await fs.mkdir(path.dirname(rollout), { recursive: true });
    await fs.writeFile(rollout, [
      JSON.stringify({ timestamp: '2026-12-04T06:00:00.000Z', type: 'session_meta', payload: { id: sessionId, cwd: `/srv/checks-${n}`, timestamp: '2026-12-04T06:00:00.000Z' } }),
      JSON.stringify({ timestamp: '2026-12-04T06:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'after the fault' } }),
    ].join('\n') + '\n');
    ws.sent = [];
    watch.onChange!({ status: 'running', sessionId, jsonlPath: rollout, pid: 7, startedAt: null, cwd: `/srv/checks-${n}` });
    await vi.waitFor(() => expect(inits(ws)).toEqual([expect.objectContaining({ sessionId })]));
    expect(JSON.stringify(inits(ws)[0])).toContain('after the fault');
    ws.close();
  });

  /** The watch's report of the session, running with `jsonlPath`. */
  const running = (jsonlPath: string | null) =>
    ({ status: 'running' as const, sessionId, jsonlPath, pid: 7, startedAt: null, cwd: `/srv/checks-${n}` });

  it.each(['codex-cli', 'grok-cli'] as const)('%s: the lookup then reads and finds no transcript: the empty init replaces the read-failed, once', async (panelType) => {
    const ws = await connectIn(panelType);
    fault.down = false;
    ws.sent = [];
    watch.onChange!(running(null));
    await settle();
    // Only the init: the cleared client is in the state that a connect which read gives, with no wait message on top.
    expect(ws.sent).toEqual([expect.objectContaining({ type: 'timeline:init', sessionId, entries: [] })]);
    ws.sent = [];
    watch.onChange!(running(null));
    await settle();
    expect(inits(ws)).toEqual([]);
    ws.close();
  });

  it('a second client that connected in the fault is cleared with the first', async () => {
    const first = await connectIn('codex-cli');
    const second = await connectIn('codex-cli');
    fault.down = false;
    first.sent = [];
    second.sent = [];
    watch.onChange!(running(null));
    await settle();
    expect(inits(first)).toEqual([expect.objectContaining({ sessionId, entries: [] })]);
    expect(inits(second)).toEqual([expect.objectContaining({ sessionId, entries: [] })]);
    first.close();
    second.close();
  });

  it('a client that shows no read-failed gets no init and no error, as before', async () => {
    fault.down = false;
    const ws = await connectIn('codex-cli');
    ws.sent = [];
    watch.onChange!(running(null));
    await settle();
    expect(inits(ws)).toEqual([]);
    expect(errors(ws)).toEqual([]);
    ws.close();
  });

  it('a lookup that still fails sends nothing new: the client keeps its read-failed', async () => {
    const ws = await connectIn('codex-cli');
    ws.sent = [];
    watch.onChange!({ ...running(null), unread: 'ERUNNERDOWN' });
    await settle();
    expect(inits(ws)).toEqual([]);
    expect(errors(ws)).toEqual([]);
    // The fault then ends: the read-failed it kept is cleared.
    fault.down = false;
    watch.onChange!(running(null));
    await settle();
    expect(inits(ws)).toEqual([expect.objectContaining({ sessionId, entries: [] })]);
    ws.close();
  });

  it('a client cleared once and told read-failed again by a later poll is cleared again', async () => {
    const ws = await connectIn('codex-cli');
    fault.down = false;
    watch.onChange!(running(null));
    await settle();
    // A client that follows no transcript and shows no error is told.
    ws.sent = [];
    watch.onChange!({ ...running(null), unread: 'EIO' });
    await settle();
    expect(errors(ws)).toEqual([readFailed('EIO')]);
    ws.sent = [];
    watch.onChange!(running(null));
    await settle();
    expect(inits(ws)).toEqual([expect.objectContaining({ sessionId, entries: [] })]);
    ws.close();
  });

  it('a readable report of another session with no transcript moves the client to it, with an empty init', async () => {
    const other = '0f9e2c4a-dddd-4222-8333-0000000000dd';
    const ws = await connectIn('codex-cli');
    fault.down = false;
    ws.sent = [];
    watch.onChange!({ ...running(null), sessionId: other });
    await settle();
    expect(inits(ws)).toEqual([expect.objectContaining({ sessionId: other, entries: [] })]);
    ws.close();
  });
});

describe('a resume', () => {
  it('its transcript is found through the agent side and served', async () => {
    const ws = await connect('not-running');
    fx.cwd = `/srv/checks-${n}`;
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('resumed'));
    await resume(ws);
    expect(ws.sent[0]).toEqual({ type: 'timeline:resume-started', sessionId, jsonlPath: file });
    expect(served(ws, 'resumed')).toHaveLength(1);
    ws.close();
  });

  it.each([['fails', 'ERUNNERDOWN'], ['finds no file', undefined]])('a check that %s after the client left sends nothing and starts no wait', async (_what, code) => {
    const ws = await connect('not-running');
    fx.cwd = `/srv/checks-${n}`;
    const release = hold(file);
    const resumed = resume(ws);
    await vi.waitFor(() => expect(fx.holding).toBe(1));
    ws.emit('close');
    release(code);
    await resumed;
    await settle();
    expect(ws.sent).toEqual([]);
    expect(pending().has(session)).toBe(false);
    expect(armed).toEqual([]);
  });

  it('a client that leaves before the wait starts leaves no wait behind', async () => {
    const ws = await connect('not-running');
    fx.cwd = `/srv/checks-${n}`;
    const send = ws.send.bind(ws);
    ws.send = (data) => { send(data); if (JSON.parse(data).type === 'timeline:init') ws.emit('close'); };
    await resume(ws);
    await settle();
    expect(pending().has(session)).toBe(false);
    expect(armed).toEqual([]);
  });

  it.each([['fails', 'ERUNNERDOWN'], ['finds no file', undefined]])('a check that %s sends no error and no empty init over a transcript the client subscribed to meanwhile', async (_what, code) => {
    const ws = await connect('not-running');
    fx.cwd = `/srv/checks-${n}`;
    const release = hold(file);
    const resumed = resume(ws);
    await vi.waitFor(() => expect(fx.holding).toBe(1));
    await subscribeToOther(ws);
    const before = ws.sent.length;
    release(code);
    await resumed;
    expect(ws.sent.slice(before).map((m) => m.type)).toEqual(['timeline:resume-started']);
    ws.close();
  });

  it('a transcript that cannot be checked is read-failed after resume-started, never an empty init', async () => {
    const ws = await connect('not-running');
    fx.cwd = `/srv/checks-${n}`;
    await fs.mkdir(project, { recursive: true });
    fx.fault.tail = 'ERUNNERDOWN';
    await resume(ws);
    expect(ws.sent.slice(0, 2)).toEqual([{ type: 'timeline:resume-started', sessionId, jsonlPath: null }, readFailed('ERUNNERDOWN')]);
    await settle();
    expect(inits(ws)).toEqual([]);
    ws.close();
  });

  it('a transcript not written yet is an empty init, and its folder is watched', async () => {
    const ws = await connect('not-running');
    fx.cwd = `/srv/checks-${n}`;
    await fs.mkdir(project, { recursive: true });
    await resume(ws);
    expect(inits(ws)).toEqual([expect.objectContaining({ entries: [], sessionId })]);
    await vi.waitFor(() => expect(watchOf(path.basename(file))).toBeDefined());
    expect(errors(ws)).toEqual([]);
    ws.close();
  });
});
