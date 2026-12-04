import { EventEmitter } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { IAgentWatchHandlers, IAgentWatchRequest } from '@/lib/agent-side/types';

// S5b2: the timeline's three watches go through the agent side with content-free events: the transcript watch (a lost
// watch retries up to 3 times, only while the transcript is still watched), and the wait for a transcript that is not
// written yet (the project folder, then the file; a file made while a watch arms is found when it is armed).

const fx = vi.hoisted(() => ({ home: '', children: [] as number[] }));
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
vi.mock('@/lib/session-host', () => ({ sessionHostOf: async () => null }));
// The pane's children (pane 4242): none unless a test names them; a named child runs claude.
vi.mock('@/lib/process-utils', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/process-utils')>(),
  readChildPids: vi.fn(async (pid: number) => (pid === 4242 ? fx.children : [])),
  getProcessArgs: vi.fn(async (pid: number) => (fx.children.includes(pid) ? 'claude' : null)),
  getProcessCwd: vi.fn(async () => null),
}));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/layout-store')>(),
  updateTabAgentSessionId: vi.fn(async () => {}),
  updateTabAgentState: vi.fn(async () => {}),
  updateTabAgentSummary: vi.fn(async () => {}),
  updateTabLastUserMessage: vi.fn(async () => {}),
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ notifyLastUserMessage: vi.fn(), markAgentLaunch: vi.fn() }) }));

fx.home = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-timeline-watch-'));

const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { getProviderByPanelType } = await import('@/lib/providers');
const { handleTimelineConnection } = await import('@/lib/timeline-server');

interface IArmed {
  request: IAgentWatchRequest;
  handlers: IAgentWatchHandlers;
  closed: boolean;
  arm: () => void;
  refuse: (error: Error) => void;
}

let armed: IArmed[] = [];
/** A side whose watch is armed (`arm`) or refused (`refuse`) by hand, or armed at once; every other call is the local side's. */
const useFakeSide = (manual = false) => {
  armed = [];
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    watch: (request, handlers) => {
      let arm = () => {};
      let refuse: (error: Error) => void = () => {};
      const ready = manual ? new Promise<void>((resolve, reject) => { arm = resolve; refuse = reject; }) : Promise.resolve();
      ready.catch(() => {});
      const entry: IArmed = { request, handlers, closed: false, arm, refuse };
      armed.push(entry);
      return { ready, close: () => { entry.closed = true; } };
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
const sid = () => `0f9e2c4a-1111-2222-3333-4444555566${String(n).padStart(2, '0')}`;

const connect = async (session: string) => {
  const ws = new FakeSocket();
  await handleTimelineConnection(ws as never, { url: `/api/timeline?session=${session}&panelType=claude-code` } as never);
  return ws;
};

const subscribe = async () => {
  // The tab's own session watcher stays still: these tests drive the transcript watch alone (its first sync re-detects,
  // r2 B, and with no running session that would move the connection off the file).
  const provider = getProviderByPanelType('claude-code');
  if (!provider) throw new Error('no claude provider');
  vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
  n += 1;
  const project = path.join(fx.home, '.claude', 'projects', `-repo-${n}`);
  const file = path.join(project, `${sid()}.jsonl`);
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(file, line('u1', 'first'));
  const ws = await connect(`pt-ws-a-pane-b-tab-w${n}`);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'timeline:subscribe', jsonlPath: file })));
  await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:init' && (m.entries as unknown[]).length > 0)).toBe(true));
  return { ws, file };
};

const fileWatches = (file: string) => armed.filter((a) => a.request.path === file);

afterEach(() => {
  fx.children = [];
  setAgentSide(null);
  vi.restoreAllMocks();
});
afterAll(() => fsSync.rmSync(fx.home, { recursive: true, force: true }));

describe('the transcript watch on the agent side', () => {
  it('watches the transcript as a file, and a change event serves the new lines', async () => {
    useFakeSide();
    const { ws, file } = await subscribe();
    expect(fileWatches(file).map((a) => a.request)).toEqual([{ path: file, kind: 'file' }]);
    await fs.appendFile(file, line('u2', 'second'));
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:append')).toBe(true), { timeout: 3000 });
    ws.close();
  });

  it('a lost watch re-arms after 1 s, at most 3 times, then reports watcher-failed', async () => {
    useFakeSide();
    const { ws, file } = await subscribe();
    for (let i = 1; i <= 3; i += 1) {
      fileWatches(file)[i - 1].handlers.onLost?.();
      await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(i + 1), { timeout: 3000 });
    }
    fileWatches(file)[3].handlers.onLost?.();
    await vi.waitFor(() => expect(ws.sent.some((m) => m.code === 'watcher-failed')).toBe(true));
    ws.close();
  });

  it('a re-armed watch reads the file once it is armed: a write in the gap is served with no event (review r1 (6))', async () => {
    useFakeSide(true);
    const { ws, file } = await subscribe();
    fileWatches(file)[0].arm();
    fileWatches(file)[0].handlers.onLost?.();
    await fs.appendFile(file, line('u2', 'in the gap'));
    await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(2), { timeout: 3000 });
    expect(ws.sent.some((m) => m.type === 'timeline:append')).toBe(false);
    fileWatches(file)[1].arm();
    await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:append')).toBe(true), { timeout: 3000 });
    ws.close();
  });

  it('the first arm reads once too: a write before arming is served with no event (r2 B)', async () => {
    useFakeSide(true);
    const { ws, file } = await subscribe();
    await fs.appendFile(file, line('u2', 'before the arm'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ws.sent.some((m) => m.type === 'timeline:append')).toBe(false);
    fileWatches(file)[0].arm();
    await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:append')).toBe(true), { timeout: 3000 });
    ws.close();
  });

  it('a transcript no longer watched is not re-armed after a lost event', async () => {
    useFakeSide();
    const { ws, file } = await subscribe();
    fileWatches(file)[0].handlers.onLost?.();
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'timeline:unsubscribe' })));
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(fileWatches(file)).toHaveLength(1);
    ws.close();
  });
});

describe('the wait for a transcript not written yet', () => {
  const runningWithoutFile = (cwd: string, sessionId: string) => {
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'running', sessionId, jsonlPath: null, pid: 7, startedAt: null, cwd });
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
  };

  const waitFor = async (predicate: (a: IArmed) => boolean) => {
    await vi.waitFor(() => expect(armed.some(predicate)).toBe(true), { timeout: 3000 });
    return armed.find(predicate) as IArmed;
  };

  it('a missing project folder: the parent watch names the folder; the folder and file arrive, the file is watched', async () => {
    useFakeSide();
    n += 1;
    const cwd = `/srv/wait-${n}`;
    const sessionId = sid();
    runningWithoutFile(cwd, sessionId);
    const ws = await connect(`pt-ws-a-pane-b-tab-p${n}`);
    const parent = await waitFor((a) => a.request.name === `-srv-wait-${n}`);
    expect(parent.request.kind).toBe('dir');
    const project = path.join(parent.request.path, `-srv-wait-${n}`);
    await fs.mkdir(project, { recursive: true });
    parent.handlers.onChange();
    const dirWatch = await waitFor((a) => a.request.name === `${sessionId}.jsonl`);
    expect(parent.closed).toBe(true);
    expect(dirWatch.request).toEqual({ path: project, kind: 'dir', name: `${sessionId}.jsonl` });
    const file = path.join(project, `${sessionId}.jsonl`);
    await fs.writeFile(file, line('u1', 'first'));
    dirWatch.handlers.onChange();
    await waitFor((a) => a.request.path === file && a.request.kind === 'file');
    expect(dirWatch.closed).toBe(true);
    ws.close();
  });

  it('a file written while the folder watch arms is found when it is armed, with no event', async () => {
    useFakeSide(true);
    n += 1;
    const cwd = `/srv/arm-${n}`;
    const sessionId = sid();
    runningWithoutFile(cwd, sessionId);
    const ws = await connect(`pt-ws-a-pane-b-tab-a${n}`);
    const parent = await waitFor((a) => a.request.name === `-srv-arm-${n}`);
    const project = path.join(parent.request.path, `-srv-arm-${n}`);
    const file = path.join(project, `${sessionId}.jsonl`);
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('u1', 'first'));
    parent.arm();
    const transcript = await waitFor((a) => a.request.path === file && a.request.kind === 'file');
    transcript.arm();
    expect(parent.closed).toBe(true);
    ws.close();
  });

  it('a refused folder watch still checks the file once (review r1 (5))', async () => {
    useFakeSide(true);
    n += 1;
    const cwd = `/srv/refused-${n}`;
    const sessionId = sid();
    // The tab's own Claude home (workspace ws-a): the folder exists, so the wait watches it at once.
    const project = path.join(fx.home, '.purplemux', 'workspaces', 'ws-a', 'claude-home', 'projects', `-srv-refused-${n}`);
    await fs.mkdir(project, { recursive: true });
    runningWithoutFile(cwd, sessionId);
    const ws = await connect(`pt-ws-a-pane-b-tab-r${n}`);
    const dirWatch = await waitFor((a) => a.request.name === `${sessionId}.jsonl`);
    const file = path.join(project, `${sessionId}.jsonl`);
    await fs.writeFile(file, line('u1', 'first'));
    dirWatch.refuse(Object.assign(new Error('EACCES: refused'), { code: 'EACCES' }));
    await waitFor((a) => a.request.path === file && a.request.kind === 'file');
    ws.close();
  });

  it('a refused parent watch still checks for the folder once', async () => {
    useFakeSide(true);
    n += 1;
    const cwd = `/srv/refused-parent-${n}`;
    const sessionId = sid();
    runningWithoutFile(cwd, sessionId);
    const ws = await connect(`pt-ws-a-pane-b-tab-q${n}`);
    const parent = await waitFor((a) => a.request.name === `-srv-refused-parent-${n}`);
    await fs.mkdir(path.join(parent.request.path, `-srv-refused-parent-${n}`), { recursive: true });
    parent.refuse(Object.assign(new Error('EACCES: refused'), { code: 'EACCES' }));
    await waitFor((a) => a.request.name === `${sessionId}.jsonl`);
    ws.close();
  });
});

describe('the tab session watcher at connect (r3 1)', () => {
  it('a connect for a stopped session, with its session id given, gets no session-ended and writes no null session', async () => {
    useFakeSide();
    const layout = await import('@/lib/layout-store');
    vi.mocked(layout.updateTabAgentSessionId).mockClear();
    vi.mocked(layout.updateTabAgentSummary).mockClear();
    n += 1;
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, {
      url: `/api/timeline?session=pt-ws-a-pane-b-tab-h${n}&panelType=claude-code&agentSessionId=${sid()}`,
    } as never);
    await vi.waitFor(() => expect(armed.filter((a) => a.request.path.endsWith('sessions')).length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(ws.sent.filter((m) => m.type === 'timeline:session-changed')).toEqual([]);
    expect(vi.mocked(layout.updateTabAgentSessionId).mock.calls.filter((call) => call[2] === null)).toEqual([]);
    expect(vi.mocked(layout.updateTabAgentSummary).mock.calls.filter((call) => call[2] === null)).toEqual([]);
    ws.close();
  });
});

describe('a session that starts during connect (r4, probe B)', () => {
  it('is reported once the tab watcher arms: the connect detect is its baseline', async () => {
    useFakeSide();
    n += 1;
    const sessionId = sid();
    const cwd = `/srv/started-${n}`;
    const childPid = 5_000 + n;
    // The session starts between the connect's detect and the watch: the child runs claude, its PID file and its
    // transcript exist before the watch arms, and the connect's own detect still said not running.
    const claudeDir = path.join(fx.home, '.claude');
    await fs.mkdir(path.join(claudeDir, 'sessions'), { recursive: true });
    const project = path.join(claudeDir, 'projects', `-srv-started-${n}`);
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, `${sessionId}.jsonl`), line('u1', 'first'));
    await fs.writeFile(path.join(claudeDir, 'sessions', `${childPid}.json`), JSON.stringify({ pid: childPid, sessionId, cwd, startedAt: 1 }));
    fx.children = [childPid];
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null });
    const ws = await connect(`pt-ws-a-pane-b-tab-s${n}`);
    await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:session-changed'
      && m.reason === 'new-session-started' && m.newSessionId === sessionId)).toBe(true), { timeout: 3000 });
    ws.close();
  });
});

describe('the rewrite check beside other readers of the watched file (#147 review r1)', () => {
  const inits = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:init');
  const appends = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:append');

  it('(1) a client that joins while appends wait does not hide a same-inode rewrite from the watch', async () => {
    useFakeSide();
    const { ws: first, file } = await subscribe();
    await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(1));
    // appends wait: the file grows, and no change event has reached the watch yet
    await fs.appendFile(file, line('u2', 'waiting append'));
    // a second client joins now: its init reads the file to its end
    const second = new FakeSocket();
    await handleTimelineConnection(second as never, { url: `/api/timeline?session=pt-ws-a-pane-b-tab-j${n}&panelType=claude-code` } as never);
    second.emit('message', Buffer.from(JSON.stringify({ type: 'timeline:subscribe', jsonlPath: file })));
    await vi.waitFor(() => expect(inits(second).some((m) => JSON.stringify(m).includes('waiting append'))).toBe(true));
    // the file is truncated and written again under the same inode, longer than every offset read so far
    const { ino } = await fs.stat(file);
    const regrown = Array.from({ length: 20 }, (_, i) => line(`B-${i}`, `rewritten ${i}`)).join('');
    await fs.writeFile(file, regrown);
    expect((await fs.stat(file)).ino).toBe(ino);
    const before = inits(first).length;
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(inits(first).length).toBeGreaterThan(before), { timeout: 3000 });
    const last = JSON.stringify(inits(first).at(-1));
    expect(last).toContain('"B-0"');
    expect(last).toContain('"B-19"');
    // no client gets a part of the new file read from an old offset
    for (const ws of [first, second]) {
      expect(appends(ws).filter((m) => JSON.stringify(m).includes('rewritten'))).toEqual([]);
    }
    first.close();
    second.close();
  });

  it('(5) the server watch follows a file put in place by a rename: it is sent again, and the watch is armed again', async () => {
    useFakeSide();
    n += 1;
    const sessionId = sid();
    const project = path.join(fx.home, '.claude', 'projects', `-srv-moved-${n}`);
    const file = path.join(project, `${sessionId}.jsonl`);
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(file, line('u1', 'old file'));
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'running', sessionId, jsonlPath: file, pid: 7, startedAt: null, cwd: `/srv/moved-${n}` });
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
    const ws = await connect(`pt-ws-a-pane-b-tab-m${n}`);
    await vi.waitFor(() => expect(inits(ws).some((m) => JSON.stringify(m).includes('old file'))).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(1));
    // a new file is put in place of the watched one (the old inode keeps the old watch)
    await fs.writeFile(`${file}.new`, line('n1', 'new file'));
    await fs.rename(`${file}.new`, file);
    fileWatches(file)[0].handlers.onChange();
    await vi.waitFor(() => expect(inits(ws).some((m) => JSON.stringify(m).includes('new file'))).toBe(true), { timeout: 3000 });
    await vi.waitFor(() => expect(fileWatches(file)).toHaveLength(2), { timeout: 3000 });
    expect(fileWatches(file)[0].closed).toBe(true);
    expect(fileWatches(file)[1].request).toEqual({ path: file, kind: 'file' });
    // the new watch serves the new file's growth
    await fs.appendFile(file, line('n2', 'new file grows'));
    fileWatches(file)[1].handlers.onChange();
    await vi.waitFor(() => expect(appends(ws).some((m) => JSON.stringify(m).includes('new file grows'))).toBe(true), { timeout: 3000 });
    expect(ws.sent.filter((m) => m.type === 'timeline:error')).toEqual([]);
    ws.close();
  });
});
