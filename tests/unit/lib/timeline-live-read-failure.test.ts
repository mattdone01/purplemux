import { EventEmitter } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles, IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';
import type { ISessionInfo } from '@/types/timeline';

// later_timeline_empty_on_error (GATES, from #172 r1 Q3), PR2: the live timeline. A transcript read that fails for a
// reason other than a refusal or a file not written yet is an unknown read. The client gets `timeline:error` with code
// 'read-failed' and the read's code, never an empty init and never 'forbidden-path'; a client that holds entries keeps
// them. A re-read after a rewrite that fails is run again, first, at the next change (reinitPending).

type TTailRequest = Parameters<IAgentFiles['tail']>[1];

interface IHold {
  when: (request: unknown) => boolean;
  taken: boolean;
  onTaken: () => void;
  /** The code the held tail then rejects with, or null: it reads. */
  released: Promise<string | null>;
}

const fx = vi.hoisted(() => ({
  home: '',
  host: null as string | null,
  /** The code the tails that `failWhen` names reject with, while it is set. */
  fault: null as string | null,
  failWhen: (_request: unknown): boolean => true,
  /** The next tail that this names waits until the test releases it. */
  hold: null as IHold | null,
  /** The tails of no pin (a client's check, the server's probe) that settled. */
  unpinnedSettled: 0,
  /** Paths the server's own existsSync does not see: only the agent side reads them. */
  hidden: new Set<string>(),
  /** Runs once, after the next tail settles. */
  afterTail: null as (() => Promise<void>) | null,
}));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const existsSync = (file: import('fs').PathLike) => !fx.hidden.has(String(file)) && actual.existsSync(file);
  return { ...actual, default: { ...actual, existsSync }, existsSync };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/tmux')>(),
  getSessionPanePid: vi.fn(async () => 4242),
  getSessionCwd: vi.fn(async () => null),
  getPaneTitle: vi.fn(async () => null),
}));
// The pane (4242) runs no agent: a test that needs a running session names it through detectActiveSession.
vi.mock('@/lib/process-utils', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/process-utils')>(),
  readChildPids: vi.fn(async () => []),
  getProcessArgs: vi.fn(async () => null),
  getProcessCwd: vi.fn(async () => null),
}));
vi.mock('@/lib/session-host', () => ({ sessionHostOf: async () => fx.host }));
vi.mock('@/lib/remote-transcript', () => ({
  remoteTranscriptCopy: vi.fn(async () => null),
  syncRemoteTranscript: vi.fn(async () => false),
}));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/layout-store')>(),
  updateTabAgentSessionId: vi.fn(async () => {}),
  updateTabAgentState: vi.fn(async () => {}),
  updateTabAgentSummary: vi.fn(async () => {}),
  updateTabLastUserMessage: vi.fn(async () => {}),
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({
  notifyLastUserMessage: vi.fn(),
  markAgentLaunch: vi.fn(),
  // No hook named a session: the connect reads the detect (later_connect_hook_session).
  hookSessionFor: () => null,
  agentSessionIdForTmuxSession: () => null,
}) }));

fx.home = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-timeline-read-failed-'));

const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { LOCAL_AGENT_FILES } = await import('@/lib/agent-side/local-files');
const { getProviderByPanelType } = await import('@/lib/providers');
const { handleTimelineConnection } = await import('@/lib/timeline-server');

interface IArmed {
  request: IAgentWatchRequest;
  handlers: IAgentWatchHandlers;
  closed: boolean;
}

let armed: IArmed[] = [];

const readError = (code: string) => Object.assign(new Error(`${code}: the read failed`), { code });

/**
 * The local side, except that a tail `fx.failWhen` names rejects with `fx.fault` while it is set, and the tail that
 * `fx.hold` names waits for its release; a watch arms at once.
 */
const useFaultySide = () => {
  armed = [];
  fx.unpinnedSettled = 0;
  const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
  files.tail = async (file: string, request: TTailRequest) => {
    const hold = fx.hold;
    if (hold && !hold.taken && hold.when(request)) {
      hold.taken = true;
      hold.onTaken();
      const code = await hold.released;
      if (code) throw readError(code);
    }
    if (fx.fault && fx.failWhen(request)) throw readError(fx.fault);
    try {
      return await LOCAL_AGENT_FILES.tail(file, request);
    } finally {
      if (!pinnedRead(request)) fx.unpinnedSettled += 1;
      const after = fx.afterTail;
      fx.afterTail = null;
      if (after) await after();
    }
  };
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    files,
    watch: (request, handlers) => {
      const entry: IArmed = { request, handlers, closed: false };
      armed.push(entry);
      return { ready: Promise.resolve(), close: () => { entry.closed = true; } };
    },
  });
};

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  ping() {}
  close() { this.readyState = 3; this.emit('close'); }
}

const line = (uuid: string, content: string) =>
  `${JSON.stringify({ type: 'user', uuid, timestamp: '2026-12-04T06:00:00.000Z', sessionId: 's', message: { role: 'user', content } })}\n`;

let n = 0;
const sid = () => `0f9e2c4a-1111-2222-3333-4444555577${String(n).padStart(2, '0')}`;

const inits = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:init');
const appends = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:append');
const errors = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:error');
const fileWatches = (file: string) => armed.filter((a) => a.request.path === file && a.request.kind === 'file');
/** The server's registry of transcript watches, by path (timeline-server.ts keeps it on globalThis). */
const registeredWatchers = () => (globalThis as unknown as { __pmuxTimelineFileWatchers: Map<string, unknown> }).__pmuxTimelineFileWatchers;
const readFailed = (code: string) => ({ type: 'timeline:error', code: 'read-failed', readCode: code, message: 'The transcript could not be read' });

/** A tail of no bytes, the size probe that every tail reader (readTailEntries, a parser's parseTail) starts with. */
const sizeProbe = (request: unknown) => (request as TTailRequest).maxBytes === 0;
/** A tail of the file a check pinned: every read after the client's check, never the check itself. */
const pinnedRead = (request: unknown) => (request as TTailRequest).expect !== undefined;

/** Holds the next tail that `when` names: `taken` settles when it waits; `release` lets it read, or fail with a code. */
const holdNext = (when: (request: unknown) => boolean) => {
  let release: (code: string | null) => void = () => {};
  let onTaken: () => void = () => {};
  const taken = new Promise<void>((resolve) => { onTaken = resolve; });
  const released = new Promise<string | null>((resolve) => { release = resolve; });
  fx.hold = { when, taken: false, onTaken: () => onTaken(), released };
  return { taken, release: (code: string | null) => { fx.hold = null; release(code); } };
};

/** A client that subscribes while a watch's first read waits has run its check and the server's probe: it now waits. */
const untilChecked = async (ws: FakeSocket, from: number) => {
  await vi.waitFor(() => expect(inits(ws).length > 0 || fx.unpinnedSettled - from >= 2).toBe(true));
  await new Promise((resolve) => setImmediate(resolve));
};

const openWatches = (file: string) => fileWatches(file).filter((a) => !a.closed);
const hasEntry = (ws: FakeSocket, text: string) => inits(ws).some((m) => JSON.stringify(m).includes(text));
const appendReaches = async (ws: FakeSocket, file: string, text: string) => {
  await fs.appendFile(file, line(`u-${text.length}`, text));
  const [watch] = openWatches(file);
  watch.handlers.onChange();
  await vi.waitFor(() => expect(appends(ws).some((m) => JSON.stringify(m).includes(text))).toBe(true), { timeout: 3000 });
};

const newFile = async (content = line('u1', 'first')) => {
  n += 1;
  const project = path.join(fx.home, '.claude', 'projects', `-repo-${n}`);
  const file = path.join(project, `${sid()}.jsonl`);
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(file, content);
  return file;
};

/**
 * A tab connects. With `settle`, its pane runs no agent: the connect's own empty init is awaited and dropped, so a test
 * sees only what its subscribe sends.
 */
const connect = async (settle = true) => {
  // The tab's own session watcher stays still: these tests drive the transcript watch alone.
  const provider = getProviderByPanelType('claude-code');
  if (!provider) throw new Error('no claude provider');
  vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
  const ws = new FakeSocket();
  await handleTimelineConnection(ws as never, { url: `/api/timeline?session=pt-ws-a-pane-b-tab-f${n}&panelType=claude-code` } as never);
  if (settle && fx.host === null) {
    await vi.waitFor(() => expect(inits(ws)).toEqual([expect.objectContaining({ entries: [], hasMore: false })]));
    ws.sent = [];
  }
  return ws;
};

const subscribe = (ws: FakeSocket, file: string) => ws.emit('message', Buffer.from(JSON.stringify({ type: 'timeline:subscribe', jsonlPath: file })));
/** A subscribe whose promise settles when the server's message handler has finished with it. */
const subscribeDone = (ws: FakeSocket, file: string) => {
  const [handler] = ws.listeners('message') as Array<(raw: Buffer) => Promise<void>>;
  return handler(Buffer.from(JSON.stringify({ type: 'timeline:subscribe', jsonlPath: file })));
};

afterEach(() => {
  fx.fault = null;
  fx.failWhen = () => true;
  fx.hold = null;
  fx.hidden.clear();
  fx.afterTail = null;
  fx.host = null;
  setAgentSide(null);
  vi.restoreAllMocks();
});
afterAll(() => fsSync.rmSync(fx.home, { recursive: true, force: true }));

describe('the check of a transcript a client names', () => {
  it.each([['a local tab', null], ['a remote tab (ADR-0022)', 'host-b']])('%s: a failed read is read-failed with its code, never forbidden-path', async (_tab, host) => {
    useFaultySide();
    fx.host = host;
    const file = await newFile();
    const ws = await connect();
    for (const code of ['ERUNNERDOWN', 'ETIMEDOUT']) {
      fx.fault = code;
      ws.sent = [];
      subscribe(ws, file);
      await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed(code)]));
      expect(inits(ws)).toEqual([]);
    }
    // a path outside the transcript roots stays a refusal
    fx.fault = null;
    ws.sent = [];
    subscribe(ws, path.join(fx.home, 'outside.jsonl'));
    await vi.waitFor(() => expect(errors(ws).map((m) => m.code)).toEqual(['forbidden-path']));
    // the read works again: the same subscribe is served
    ws.sent = [];
    subscribe(ws, file);
    await vi.waitFor(() => expect(inits(ws).some((m) => JSON.stringify(m).includes('"first"'))).toBe(true));
    expect(errors(ws)).toEqual([]);
    ws.close();
  });
});

describe('the subscribe read', () => {
  it('a new watch whose first read fails sends read-failed and no init, and is removed: a later subscribe reads again', async () => {
    useFaultySide();
    const file = await newFile();
    const ws = await connect();
    fx.failWhen = pinnedRead;
    fx.fault = 'ERUNNERLOST';
    subscribe(ws, file);
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ERUNNERLOST')]));
    expect(inits(ws)).toEqual([]);
    expect(fileWatches(file)).toEqual([]);
    // the watch that could not read is not kept: a client that comes next starts a new one, armed on the file
    expect(registeredWatchers().has(file)).toBe(false);
    fx.fault = null;
    const next = await connect();
    subscribe(next, file);
    await vi.waitFor(() => expect(inits(next).some((m) => JSON.stringify(m).includes('"first"'))).toBe(true));
    expect(fileWatches(file)).toHaveLength(1);
    expect(errors(next)).toEqual([]);
    ws.close();
    next.close();
  });

  it('a client that joins a running watch and cannot read gets read-failed; the watch and its first client go on', async () => {
    useFaultySide();
    const file = await newFile();
    const first = await connect();
    subscribe(first, file);
    await vi.waitFor(() => expect(inits(first)).toHaveLength(1));
    const second = await connect();
    fx.failWhen = pinnedRead;
    fx.fault = 'EAGAIN';
    subscribe(second, file);
    await vi.waitFor(() => expect(errors(second)).toEqual([readFailed('EAGAIN')]));
    expect(inits(second)).toEqual([]);
    fx.fault = null;
    await fs.appendFile(file, line('u2', 'second line'));
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(appends(first).some((m) => JSON.stringify(m).includes('second line'))).toBe(true), { timeout: 3000 });
    expect(errors(first)).toEqual([]);
    // the client that could not read was never added to the watch
    expect(appends(second)).toEqual([]);
    first.close();
    second.close();
  });
});

describe('clients that join a watch while its first read runs (#179 r1 (1))', () => {
  it("the reviewer's probe: B subscribes while A's first read runs and A's read fails; B is served by a live watch", async () => {
    useFaultySide();
    const file = await newFile();
    const a = await connect();
    const b = await connect();
    const hold = holdNext(pinnedRead);
    subscribe(a, file);
    await hold.taken;
    const failed = registeredWatchers().get(file) as { source: { fork: () => unknown } };
    const fork = vi.spyOn(failed.source, 'fork');
    const from = fx.unpinnedSettled;
    subscribe(b, file);
    await untilChecked(b, from);
    hold.release('ERUNNERLOST');
    await vi.waitFor(() => expect(errors(a)).toEqual([readFailed('ERUNNERLOST')]));
    await vi.waitFor(() => expect(hasEntry(b, '"first"')).toBe(true));
    expect(inits(b)).toHaveLength(1);
    expect(errors(b)).toEqual([]);
    // B is held by a registered watch that is armed on the file, so the file's growth reaches it
    expect(registeredWatchers().has(file)).toBe(true);
    expect(openWatches(file)).toHaveLength(1);
    // B never read through the watch that failed: it waited, then started a watch of its own
    expect(fork).not.toHaveBeenCalled();
    await appendReaches(b, file, 'after the failed read');
    a.close();
    b.close();
  });

  it('a socket the watch does not hold (a failed subscribe, a client that waits to join) closes and removes nothing', async () => {
    useFaultySide();
    const file = await newFile();
    // C's subscribe failed: C names the file, and the watch holds no C
    const c = await connect();
    fx.failWhen = pinnedRead;
    fx.fault = 'EIO';
    subscribe(c, file);
    await vi.waitFor(() => expect(errors(c)).toEqual([readFailed('EIO')]));
    fx.fault = null;
    const a = await connect();
    const w = await connect();
    const hold = holdNext(pinnedRead);
    subscribe(a, file);
    await hold.taken;
    const watch = registeredWatchers().get(file) as { source: { fork: () => unknown } };
    const fork = vi.spyOn(watch.source, 'fork');
    const from = fx.unpinnedSettled;
    subscribe(w, file);
    await untilChecked(w, from);
    c.close();
    w.close();
    expect(registeredWatchers().get(file)).toBe(watch);
    hold.release(null);
    await vi.waitFor(() => expect(hasEntry(a, '"first"')).toBe(true));
    expect(registeredWatchers().get(file)).toBe(watch);
    await appendReaches(a, file, 'a still reads');
    // the client that closed while it waited read nothing
    expect(fork).not.toHaveBeenCalled();
    expect(errors(a)).toEqual([]);
    a.close();
  });

  it('a first client that closes while its read runs joins nothing: the watch is removed, none stays armed', async () => {
    useFaultySide();
    const file = await newFile();
    const a = await connect();
    const hold = holdNext(pinnedRead);
    const done = subscribeDone(a, file);
    await hold.taken;
    a.close();
    hold.release(null);
    await done;
    expect(registeredWatchers().has(file)).toBe(false);
    expect(openWatches(file)).toEqual([]);
  });

  it('a client whose watch every other client left while it read joins again: it is served by a new, live watch', async () => {
    useFaultySide();
    const file = await newFile();
    const a = await connect();
    subscribe(a, file);
    await vi.waitFor(() => expect(inits(a)).toHaveLength(1));
    const b = await connect();
    const hold = holdNext(pinnedRead);
    subscribe(b, file);
    await hold.taken;
    const old = registeredWatchers().get(file);
    a.close();
    expect(registeredWatchers().has(file)).toBe(false);
    hold.release(null);
    await vi.waitFor(() => expect(hasEntry(b, '"first"')).toBe(true));
    expect(inits(b)).toHaveLength(1);
    expect(errors(b)).toEqual([]);
    expect(registeredWatchers().get(file)).toBeDefined();
    expect(registeredWatchers().get(file)).not.toBe(old);
    await appendReaches(b, file, 'the new watch reads');
    b.close();
  });
});

describe('whether the transcript exists is read through the agent side (#179 r1 (2))', () => {
  const runningOn = (file: string) => {
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'running', sessionId: sid(), jsonlPath: file, pid: 7, startedAt: null, cwd: `/srv/probe-${n}` });
  };

  it('a transcript the server cannot see but the agent side reads is served, never an empty init', async () => {
    useFaultySide();
    const file = await newFile();
    fx.hidden.add(file);
    const ws = await connect();
    subscribe(ws, file);
    await vi.waitFor(() => expect(inits(ws)).toHaveLength(1));
    expect(hasEntry(ws, '"first"')).toBe(true);
    expect(errors(ws)).toEqual([]);
    ws.close();
  });

  it('a file absent at the client\'s check is not written yet, even when it is there at the subscribe: never read unchecked', async () => {
    useFaultySide();
    const file = await newFile();
    await fs.rm(file);
    const ws = await connect();
    // the check's read finds no file; the file is written before the subscribe goes on
    fx.afterTail = () => fs.writeFile(file, line('u1', 'written after the check'));
    await subscribeDone(ws, file);
    expect(fsSync.existsSync(file)).toBe(true);
    expect(inits(ws)).toEqual([expect.objectContaining({ entries: [], totalEntries: 0, jsonlPath: file })]);
    expect(errors(ws)).toEqual([]);
    expect(registeredWatchers().has(file)).toBe(false);
    ws.close();
  });

  it("the server's own watch: an agent side that cannot read is read-failed, never an empty init", async () => {
    useFaultySide();
    const file = await newFile();
    fx.hidden.add(file);
    fx.fault = 'ERUNNERDOWN';
    runningOn(file);
    const ws = await connect(false);
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ERUNNERDOWN')]), { timeout: 3000 });
    expect(inits(ws)).toEqual([]);
    expect(registeredWatchers().has(file)).toBe(false);
    ws.close();
  });

  it('a session the agent side cannot detect (unknown) is read-failed, never an empty init (S5b2-2d)', async () => {
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'unknown', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null });
    const ws = await connect(false);
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('unreadable')]), { timeout: 3000 });
    expect(inits(ws)).toEqual([]);
    ws.close();
  });

  it("a running session whose transcript could not be looked up is read-failed with the lookup's code, never an empty init (#197 r1 (2))", async () => {
    const provider = getProviderByPanelType('codex-cli');
    if (!provider) throw new Error('no codex provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'running', sessionId: sid(), jsonlPath: null, pid: 1, startedAt: null, cwd: null, unread: 'EIO' });
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
    // The connect looks again (#198), and that lookup is the one it shows: the store still cannot be listed.
    const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
    files.list = async () => { throw readError('EIO'); };
    setAgentSide({ ...LOCAL_AGENT_SIDE, files });
    n += 1;
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: `/api/timeline?session=pt-ws-a-pane-b-tab-u${n}&panelType=codex-cli` } as never);
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('EIO')]));
    expect(inits(ws)).toEqual([]);
    ws.close();
  });

  it.each(['codex-cli', 'grok-cli'])('%s: a session the watch reports unread keeps its subscription, and a new line arrives (#197 r1 (2))', async (panelType) => {
    const provider = getProviderByPanelType(panelType);
    if (!provider) throw new Error('no provider');
    n += 1;
    const sessionId = sid();
    const file = panelType === 'codex-cli'
      ? path.join(fx.home, '.codex', 'sessions', '2026', '12', '04', `rollout-2026-12-04T06-00-00-${sessionId}.jsonl`)
      : path.join(fx.home, '.grok', 'sessions', `%2Frepo-${n}`, sessionId, 'updates.jsonl');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '');
    const info = { status: 'running' as const, sessionId, jsonlPath: file, pid: 1, startedAt: null, cwd: '/repo' };
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue(info);
    let report: (next: ISessionInfo) => unknown = () => {};
    vi.spyOn(provider, 'watchSessions').mockImplementation((_pid, onChange) => { report = onChange; return { stop: () => {} }; });
    useFaultySide();
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: `/api/timeline?session=pt-ws-a-pane-b-tab-k${n}&panelType=${panelType}` } as never);
    await vi.waitFor(() => expect(openWatches(file)).toHaveLength(1));
    ws.sent = [];

    await report({ ...info, jsonlPath: null, unread: 'EIO' });
    expect(openWatches(file)).toHaveLength(1);
    expect(ws.sent).toEqual([]);

    await fs.appendFile(file, panelType === 'codex-cli'
      ? `${JSON.stringify({ timestamp: '2026-12-04T06:00:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'after the fault' } })}\n`
      : `${JSON.stringify({ timestamp: 1_796_000_000, method: 'session/update', params: { sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'after the fault' } } } })}\n`);
    openWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(JSON.stringify(appends(ws))).toContain('after the fault'), { timeout: 3000 });

    // Another session is unread: its client never keeps the old session's transcript (#197 r2 (3)).
    ws.sent = [];
    await report({ ...info, sessionId: '0f9e2c4a-1111-2222-3333-444455558888', jsonlPath: null, unread: 'EIO' });
    expect(openWatches(file)).toHaveLength(0);
    expect(ws.sent).toEqual([readFailed('EIO')]);
    await report(info);
    await vi.waitFor(() => expect(openWatches(file)).toHaveLength(1));

    // A report of the same session with no path keeps the subscription: the provider names the session of the file that
    // the client follows, which is not named after its session alone (#221 r2 (1)).
    await report({ ...info, jsonlPath: null });
    expect(openWatches(file)).toHaveLength(1);
    // A settled answer for another session with no transcript ends it.
    const other = '0f9e2c4a-1111-2222-3333-444455559999';
    await report({ ...info, sessionId: other, jsonlPath: null });
    expect(openWatches(file)).toHaveLength(0);

    // A client that follows no transcript is told that this one could not be read, never that the session waits.
    ws.sent = [];
    await report({ ...info, sessionId: other, jsonlPath: null, unread: 'EIO' });
    expect(ws.sent).toEqual([readFailed('EIO')]);
    ws.close();
  });

  it('a pane whose run state is unknown is read-failed, never an empty init (S5b2-2d 4c)', async () => {
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null });
    vi.spyOn(provider, 'agentRunState').mockResolvedValue('unknown');
    const ws = await connect(false);
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('unreadable')]), { timeout: 3000 });
    expect(inits(ws)).toEqual([]);
    ws.close();
  });

  it('a starting agent whose recheck is unknown is read-failed, never an empty init (#188 r1 (4))', async () => {
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    const none = { sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
    vi.spyOn(provider, 'agentRunState').mockResolvedValue('running');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValueOnce({ status: 'not-running', ...none }).mockResolvedValue({ status: 'unknown', ...none });
    const ws = await connect(false);
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('unreadable')]), { timeout: 3000 });
    expect(inits(ws)).toEqual([]);
    ws.close();
  });

  it("the server's own watch: a file not written yet is an empty init, never read-failed or forbidden-path", async () => {
    useFaultySide();
    const file = await newFile();
    await fs.rm(file);
    runningOn(file);
    const ws = await connect(false);
    await vi.waitFor(() => expect(inits(ws)).toEqual([expect.objectContaining({ entries: [], totalEntries: 0, jsonlPath: file })]), { timeout: 3000 });
    expect(errors(ws)).toEqual([]);
    // no watch of a file not written yet: the session's own watch sees it appear
    expect(registeredWatchers().has(file)).toBe(false);
    expect(fileWatches(file)).toEqual([]);
    ws.close();
  });
});

describe('the re-read after a rewrite (reinitWatcher)', () => {
  it('a failed re-read sends read-failed and no init; the next change re-reads first, never an append from the old offset', async () => {
    useFaultySide();
    const file = await newFile(line('u1', 'old one') + line('u2', 'old two'));
    const ws = await connect();
    subscribe(ws, file);
    await vi.waitFor(() => expect(inits(ws)).toHaveLength(1));
    await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(1));
    // the file is truncated and written again under the same inode, longer than the offset read so far
    const { ino } = await fs.stat(file);
    await fs.writeFile(file, Array.from({ length: 20 }, (_, i) => line(`B-${i}`, `rewritten ${i}`)).join(''));
    expect((await fs.stat(file)).ino).toBe(ino);
    fx.failWhen = sizeProbe;
    fx.fault = 'ETIMEDOUT';
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(errors(ws)).toEqual([readFailed('ETIMEDOUT')]), { timeout: 3000 });
    expect(inits(ws)).toHaveLength(1);
    // the read works again: the next change sends the rewritten file whole, as an init
    fx.fault = null;
    await fs.appendFile(file, line('B-20', 'rewritten 20'));
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(inits(ws)).toHaveLength(2), { timeout: 3000 });
    const last = JSON.stringify(inits(ws)[1]);
    expect(last).toContain('"B-0"');
    expect(last).toContain('"B-20"');
    expect(last).not.toContain('old one');
    expect(appends(ws).filter((m) => JSON.stringify(m).includes('rewritten'))).toEqual([]);
    // and after that re-read, growth is an append again
    await fs.appendFile(file, line('B-21', 'grows after'));
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(appends(ws).some((m) => JSON.stringify(m).includes('grows after'))).toBe(true), { timeout: 3000 });
    expect(errors(ws)).toHaveLength(1);
    ws.close();
  });

  it('the server watch that follows a file put in place and cannot read it: read-failed, and the watch is armed on the new file', async () => {
    useFaultySide();
    const file = await newFile(line('u1', 'old file'));
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'running', sessionId: sid(), jsonlPath: file, pid: 7, startedAt: null, cwd: `/srv/moved-${n}` });
    const ws = await connect(false);
    await vi.waitFor(() => expect(inits(ws).some((m) => JSON.stringify(m).includes('old file'))).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(1));
    await fs.writeFile(`${file}.new`, line('n1', 'new file'));
    await fs.rename(`${file}.new`, file);
    fx.failWhen = sizeProbe;
    fx.fault = 'ERUNNERDOWN';
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(errors(ws)[0]).toEqual(readFailed('ERUNNERDOWN')), { timeout: 3000 });
    // the watch on the old file is closed and a watch is armed on the path, so a write to the new file is seen
    await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(2), { timeout: 3000 });
    expect(fileWatches(file)[0].closed).toBe(true);
    expect(inits(ws).some((m) => JSON.stringify(m).includes('new file'))).toBe(false);
    fx.fault = null;
    fileWatches(file)[1].handlers.onChange();
    await vi.waitFor(() => expect(inits(ws).some((m) => JSON.stringify(m).includes('new file'))).toBe(true), { timeout: 3000 });
    expect(appends(ws).filter((m) => JSON.stringify(m).includes('new file'))).toEqual([]);
    ws.close();
  });
});
