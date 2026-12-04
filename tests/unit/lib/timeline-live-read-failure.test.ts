import { EventEmitter } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles, IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';

// later_timeline_empty_on_error (GATES, from #172 r1 Q3), PR2: the live timeline. A transcript read that fails for a
// reason other than a refusal or a file not written yet is an unknown read. The client gets `timeline:error` with code
// 'read-failed' and the read's code, never an empty init and never 'forbidden-path'; a client that holds entries keeps
// them. A re-read after a rewrite that fails is run again, first, at the next change (reinitPending).

type TTailRequest = Parameters<IAgentFiles['tail']>[1];

const fx = vi.hoisted(() => ({
  home: '',
  host: null as string | null,
  /** The code the tails that `failWhen` names reject with, while it is set. */
  fault: null as string | null,
  failWhen: (_request: unknown): boolean => true,
}));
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
  getChildPids: vi.fn(async () => []),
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
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ notifyLastUserMessage: vi.fn(), markAgentLaunch: vi.fn() }) }));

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

/** The local side, except that a tail `fx.failWhen` names rejects with `fx.fault` while it is set; a watch arms at once. */
const useFaultySide = () => {
  armed = [];
  const files: IAgentFiles = Object.create(LOCAL_AGENT_FILES);
  files.tail = (file: string, request: TTailRequest) => (fx.fault && fx.failWhen(request)
    ? Promise.reject(Object.assign(new Error(`${fx.fault}: the read failed`), { code: fx.fault }))
    : LOCAL_AGENT_FILES.tail(file, request));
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

afterEach(() => {
  fx.fault = null;
  fx.failWhen = () => true;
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
