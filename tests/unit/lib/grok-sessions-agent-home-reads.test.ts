import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';
import type { ISessionInfo } from '@/types/timeline';

// S5b2-2d part 4b (grok): a process list or a store the server could not read is unknown. It is never "not running",
// never a session without a transcript, and never the end of a grok that runs.

const mockHome = vi.hoisted(() => ({ value: '' }));
const proc = vi.hoisted(() => ({
  children: new Map<number, number[] | null>(),
  args: new Map<number, string>(),
  state: 'running' as 'running' | 'gone' | 'unknown',
}));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/process-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/process-utils')>()),
  readChildPids: vi.fn(async (pid: number) => (proc.children.has(pid) ? proc.children.get(pid) : [])),
  getProcessArgs: vi.fn(async (pid: number) => proc.args.get(pid) ?? null),
  getProcessCwd: vi.fn(async () => '/srv/project'),
  processState: vi.fn(async () => proc.state),
}));
vi.mock('@/lib/providers/grok/preflight', () => ({
  runGrokPreflight: vi.fn(async () => ({ installed: true, version: null, binaryPath: null, loggedIn: true })),
}));

const PANE = 100;
const GROK = 101;
const SESSION = '01a00000-0000-7000-8000-00000000000a';

const unscopedHome = () => path.join(mockHome.value, '.grok');
const workspacesDir = () => path.join(mockHome.value, '.purplemux', 'workspaces');
const workspaceHome = () => path.join(workspacesDir(), 'ws-a', 'grok-home');
const sessionsRoot = (home: string) => path.join(home, 'sessions');
const transcript = (home: string) => path.join(sessionsRoot(home), encodeURIComponent('/srv/project'), SESSION, 'updates.jsonl');

const seedSession = async (home: string) => {
  await fs.mkdir(path.dirname(transcript(home)), { recursive: true });
  await fs.writeFile(transcript(home), '');
};
const seedActive = async (home: string) => {
  await fs.mkdir(home, { recursive: true });
  await fs.writeFile(path.join(home, 'active_sessions.json'), JSON.stringify([{ session_id: SESSION, pid: GROK, cwd: '/srv/project' }]));
};

/** The agent side's `op` fails with `code` for the paths `match` picks; every other call is the real one. */
const failOn = async <K extends 'list' | 'stat' | 'tail' | 'read'>(op: K, match: (file: string) => boolean, code = 'EACCES') => {
  const files: IAgentFiles = (await import('@/lib/agent-side')).agentSide().files;
  const real = (files[op] as (...args: unknown[]) => Promise<unknown>).bind(files);
  return vi.spyOn(files, op).mockImplementation((async (file: string, ...rest: unknown[]) => {
    if (match(file)) throw Object.assign(new Error(code), { code });
    return real(file, ...rest);
  }) as never);
};
const failActive = async (home: string, code: string) => {
  const match = (file: string) => file === path.join(home, 'active_sessions.json');
  await failOn('tail', match, code);
  await failOn('read', match, code);
};

const detect = async (tmuxSession?: string): Promise<ISessionInfo> =>
  (await import('@/lib/providers/grok/session-detection')).detectActiveSession(PANE, undefined, { tmuxSession });
const runGrok = (args: string) => {
  proc.children.set(PANE, [GROK]);
  proc.args.set(GROK, args);
};

beforeEach(async () => {
  vi.resetModules();
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-grok-sessions-'));
  proc.children.clear();
  proc.args.clear();
  proc.state = 'running';
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('the grok session detection over processes it cannot list', () => {
  it('children, or grandchildren, that could not be listed are unknown', async () => {
    proc.children.set(PANE, null);
    expect((await detect()).status).toBe('unknown');
    proc.children.set(PANE, [90]);
    proc.args.set(90, 'bash');
    proc.children.set(90, null);
    expect((await detect()).status).toBe('unknown');
    proc.children.set(90, []);
    expect((await detect()).status).toBe('not-running');
  });

  it('a grok that was found decides, whatever else could not be listed', async () => {
    runGrok('grok');
    proc.children.set(GROK, null);
    expect(await detect()).toMatchObject({ status: 'running', pid: GROK });
  });
});

describe('the grok session detection over a store it cannot read', () => {
  it('by id: a transcript folder the side cannot list is unread with its code, and the id from the arguments stands', async () => {
    runGrok(`grok --resume ${SESSION}`);
    await seedSession(unscopedHome());
    const list = await failOn('list', (dir) => dir === sessionsRoot(unscopedHome()), 'EIO');
    expect(await detect()).toMatchObject({ status: 'running', sessionId: SESSION, unread: 'EIO' });
    list.mockRestore();
    const info = await detect();
    expect(info).toMatchObject({ sessionId: SESSION, jsonlPath: transcript(unscopedHome()) });
    expect(info.unread).toBeUndefined();
  });

  it('by id: a session found in another home decides past the home that cannot be listed', async () => {
    runGrok(`grok --resume ${SESSION}`);
    await seedSession(workspaceHome());
    await failOn('list', (dir) => dir === sessionsRoot(unscopedHome()));
    const info = await detect();
    expect(info).toMatchObject({ sessionId: SESSION, jsonlPath: transcript(workspaceHome()) });
    expect(info.unread).toBeUndefined();
  });

  it.each(['stat', 'list'] as const)('by id: a workspace home whose %s fails hides no session of another home (#197 r1 (1))', async (op) => {
    runGrok(`grok --resume ${SESSION}`);
    const other = path.join(workspacesDir(), 'ws-b', 'grok-home');
    await fs.mkdir(other, { recursive: true });
    await failOn(op, (file) => (op === 'stat' ? file === other : file === workspacesDir()));
    // No home that can be listed has it: the one that could not be read may.
    expect(await detect()).toMatchObject({ status: 'running', sessionId: SESSION, unread: 'EACCES' });
    const held = op === 'stat' ? workspaceHome() : unscopedHome();
    await seedSession(held);
    const info = await detect();
    expect(info).toMatchObject({ sessionId: SESSION, jsonlPath: transcript(held) });
    expect(info.unread).toBeUndefined();
  });

  it('by id: a session no home holds yet is a new one, never unread', async () => {
    runGrok(`grok --session-id ${SESSION}`);
    const info = await detect();
    expect(info).toMatchObject({ status: 'running', sessionId: SESSION });
    expect(info.unread).toBeUndefined();
  });

  it('by pid: active sessions that cannot be read leave the session unread, never none', async () => {
    runGrok('grok');
    await seedActive(workspaceHome());
    await seedSession(workspaceHome());
    await failActive(workspaceHome(), 'EIO');
    expect(await detect('pt-ws-a-pane-1')).toMatchObject({ status: 'running', sessionId: null, unread: 'EIO' });
  });

  it('by pid: a named session whose folder cannot be listed keeps its id and is unread', async () => {
    runGrok('grok');
    await seedActive(workspaceHome());
    await seedSession(workspaceHome());
    await failOn('list', (dir) => dir === sessionsRoot(workspaceHome()), 'EIO');
    expect(await detect('pt-ws-a-pane-1')).toMatchObject({ status: 'running', sessionId: SESSION, unread: 'EIO' });
  });

  it('by pid, for a pane of no workspace: the home that names the pid decides; workspaces that cannot be listed are unread', async () => {
    runGrok('grok');
    const list = await failOn('list', (dir) => dir === workspacesDir());
    expect(await detect()).toMatchObject({ status: 'running', sessionId: null, unread: 'EACCES' });
    await seedActive(unscopedHome());
    await seedSession(unscopedHome());
    const info = await detect();
    expect(info).toMatchObject({ sessionId: SESSION, jsonlPath: transcript(unscopedHome()) });
    expect(info.unread).toBeUndefined();
    list.mockRestore();
  });
});

describe('the grok session watch', () => {
  it('a transcript that could not be read is looked up again at each poll, and reported once it reads (#197 r1 (2))', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    runGrok(`grok --resume ${SESSION}`);
    await seedSession(unscopedHome());
    const list = await failOn('list', (dir) => dir === sessionsRoot(unscopedHome()), 'EIO');
    const { watchSessions } = await import('@/lib/providers/grok/session-detection');
    const seen: ISessionInfo[] = [];
    const watcher = watchSessions(PANE, (info) => { seen.push(info); }, { skipInitial: true, tmuxSession: 'pt-x' });
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(seen).toEqual([expect.objectContaining({ sessionId: SESSION, unread: 'EIO' })]));
    const before = list.mock.calls.length;
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    await settle();
    expect(seen).toHaveLength(1);
    list.mockRestore();
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toMatchObject({ status: 'running', sessionId: SESSION, jsonlPath: transcript(unscopedHome()), pid: GROK });
    expect(seen[1].unread).toBeUndefined();
    // Settled: no more lookups, no more reports.
    const after = await failOn('list', () => false);
    vi.advanceTimersToNextTimer();
    await settle();
    expect(after).not.toHaveBeenCalled();
    expect(seen).toHaveLength(2);
    watcher.stop();
  });

  const NEXT = '01a00000-0000-7000-8000-00000000000b';
  const emitHook = async (sessionId: string, jsonlPath: string | null) => {
    const { grokHookEvents } = await import('@/lib/providers/grok/hook-events');
    grokHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId, jsonlPath, pid: null, startedAt: null, cwd: null });
  };
  /** Every listing of the agent side waits for the release, or only the next one. */
  const holdLists = async (only?: 'next') => {
    const files: IAgentFiles = (await import('@/lib/agent-side')).agentSide().files;
    const real = files.list.bind(files);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const list = vi.spyOn(files, 'list');
    const hold: typeof real = async (...args) => { await held; return real(...args); };
    if (only) list.mockImplementationOnce(hold);
    else list.mockImplementation(hold);
    return { list, release };
  };

  it('a lookup that never answers is asked once: no poll and no hook starts another while it runs (#197 r2 (1))', async () => {
    const { watcher, infos } = await watch();
    const { list } = await holdLists();
    await emitHook(SESSION, null);
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    const calls = list.mock.calls.length;
    for (let i = 0; i < 3; i += 1) {
      await emitHook(SESSION, null);
      vi.advanceTimersToNextTimer();
      await settle();
    }
    expect(list.mock.calls.length).toBe(calls);
    expect(infos).toHaveLength(1);
    watcher.stop();
  });

  it('a first detection that never answers is asked once too, and a hook meanwhile is answered after it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    runGrok(`grok --resume ${SESSION}`);
    await seedSession(unscopedHome());
    const { list, release } = await holdLists();
    const { watchSessions } = await import('@/lib/providers/grok/session-detection');
    const infos: ISessionInfo[] = [];
    const watcher = watchSessions(PANE, (info) => { infos.push(info); }, { skipInitial: true, tmuxSession: 'pt-x' });
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    const calls = list.mock.calls.length;
    for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
    await emitHook(SESSION, null);
    await settle();
    expect(list.mock.calls.length).toBe(calls);
    release();
    await vi.waitFor(() => expect(infos).toHaveLength(2));
    expect(infos[1]).toMatchObject({ sessionId: SESSION, jsonlPath: transcript(unscopedHome()) });
    watcher.stop();
  });

  it.each([['with its transcript', '/srv/next/updates.jsonl'], ['without one', null]])(
    "a late hook lookup never puts its session back over a later hook's, %s (#197 r2 (4))",
    async (_what, jsonlPath) => {
      const { watcher, infos } = await watch();
      const { list, release } = await holdLists();
      await emitHook(SESSION, null);
      await vi.waitFor(() => expect(list).toHaveBeenCalled());
      await emitHook(NEXT, jsonlPath);
      release();
      await vi.waitFor(() => expect(infos.at(-1)?.sessionId).toBe(NEXT));
      await settle();
      expect(infos.map((info) => info.sessionId)).toEqual([SESSION, NEXT]);
      expect(infos[1].jsonlPath).toBe(jsonlPath);
      watcher.stop();
    },
  );

  it('a plain grok that a poll finds without a session never drops the hook that waits for its transcript (#197 r3 (1))', async () => {
    const { processState } = await import('@/lib/process-utils');
    const { watcher, infos } = await watch();
    const { list, release } = await holdLists('next');
    // A new grok took the pane: its hook names the session, and its transcript's lookup is slow.
    await emitHook(NEXT, null);
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    proc.children.set(PANE, [GROK + 1]);
    proc.args.set(GROK + 1, 'grok');
    vi.mocked(processState).mockResolvedValueOnce('gone');
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(infos.at(-1)).toMatchObject({ status: 'running', sessionId: null, pid: GROK + 1 }));
    release();
    await vi.waitFor(() => expect(infos.at(-1)?.sessionId).toBe(NEXT));
    watcher.stop();
  });

  it('a late hook lookup is dropped once a poll has reported the end (#197 r2 (4))', async () => {
    const { watcher, infos } = await watch();
    const { list, release } = await holdLists();
    await emitHook(SESSION, null);
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    proc.children.clear();
    proc.state = 'gone';
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(infos.at(-1)?.status).toBe('not-running'));
    const reported = infos.length;
    release();
    await settle();
    expect(infos).toHaveLength(reported);
    watcher.stop();
  });

  it.each([['the first detection', false], ['a poll for a session the grok had not yet', true]])(
    "%s that answers late never puts its session over a hook's (#197 r2 (4))",
    async (_what, polled) => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      runGrok('grok');
      const { watchSessions } = await import('@/lib/providers/grok/session-detection');
      const { readChildPids } = await import('@/lib/process-utils');
      const seen: (string | null)[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const holdNext = () => {
        vi.mocked(readChildPids).mockClear();
        vi.mocked(readChildPids).mockImplementationOnce(async () => { await held; return [GROK]; });
      };
      if (!polled) holdNext();
      const watcher = watchSessions(PANE, (info) => { seen.push(info.sessionId); }, { tmuxSession: 'pt-x' });
      if (polled) {
        await vi.waitFor(() => expect(seen).toEqual([null]));
        holdNext();
        vi.advanceTimersToNextTimer();
      }
      await vi.waitFor(() => expect(readChildPids).toHaveBeenCalled());
      await seedSession(unscopedHome());
      await seedActive(unscopedHome());
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      release();
      await settle();
      expect(seen).toEqual(polled ? [null, NEXT] : [NEXT]);
      watcher.stop();
    },
  );

  it("a late poll never puts the arguments' session back over a hook's, now or at the next poll (#197 r2 (4))", async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    runGrok(`grok --resume ${SESSION}`);
    await seedSession(unscopedHome());
    const { list, release } = await holdLists();
    const { watchSessions } = await import('@/lib/providers/grok/session-detection');
    const seen: (string | null)[] = [];
    const watcher = watchSessions(PANE, (info) => { seen.push(info.sessionId); }, { skipInitial: true, tmuxSession: 'pt-x' });
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(list).toHaveBeenCalled());
    await emitHook(NEXT, '/srv/next/updates.jsonl');
    release();
    await settle();
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual([NEXT]);
    watcher.stop();
  });

  it('a late lookup of an unread transcript never follows the session a hook reported meanwhile', async () => {
    const next = '01a00000-0000-7000-8000-00000000000b';
    const { watcher, infos } = await watch();
    const { grokHookEvents } = await import('@/lib/providers/grok/hook-events');
    const hook = (sessionId: string, jsonlPath: string | null) =>
      grokHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId, jsonlPath, pid: null, startedAt: null, cwd: null });
    const list = await failOn('list', (dir) => dir === sessionsRoot(unscopedHome()), 'EIO');
    hook(SESSION, null);
    await vi.waitFor(() => expect(infos).toHaveLength(2));
    list.mockRestore();
    const files: IAgentFiles = (await import('@/lib/agent-side')).agentSide().files;
    const real = files.list.bind(files);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slow = vi.spyOn(files, 'list').mockImplementation(async (...args) => { await held; return real(...args); });
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    hook(next, '/srv/next/updates.jsonl');
    await vi.waitFor(() => expect(infos).toHaveLength(3));
    release();
    await settle();
    expect(infos.map((info) => info.sessionId)).toEqual([SESSION, SESSION, next]);
    watcher.stop();
  });

  it("a hook's session whose transcript could not be read is unread, and the next poll reports it", async () => {
    const { watcher, infos } = await watch();
    const list = await failOn('list', (dir) => dir === sessionsRoot(unscopedHome()), 'EIO');
    const { grokHookEvents } = await import('@/lib/providers/grok/hook-events');
    grokHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId: SESSION, jsonlPath: null, pid: null, startedAt: null, cwd: null });
    await vi.waitFor(() => expect(infos).toHaveLength(2));
    expect(infos[1]).toMatchObject({ sessionId: SESSION, jsonlPath: null, unread: 'EIO' });
    list.mockRestore();
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(infos).toHaveLength(3));
    expect(infos[2]).toMatchObject({ sessionId: SESSION, jsonlPath: transcript(unscopedHome()) });
    watcher.stop();
  });

  const watch = async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    runGrok(`grok --resume ${SESSION}`);
    await seedSession(unscopedHome());
    const { watchSessions } = await import('@/lib/providers/grok/session-detection');
    const seen: string[] = [];
    const infos: ISessionInfo[] = [];
    const watcher = watchSessions(PANE, (info) => { seen.push(info.status); infos.push(info); }, { tmuxSession: 'pt-x' });
    await vi.waitFor(() => expect(seen).toEqual(['running']));
    return { watcher, seen, infos };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  // later_watch_end_report: a hook never takes the end away; only a later end detection or a later session does.
  it('an end that a hook met during its detection is reported at the next poll', async () => {
    const { watcher, infos } = await watch();
    const { readChildPids } = await import('@/lib/process-utils');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(readChildPids).mockImplementationOnce(async () => { await held; return []; });
    proc.state = 'gone';
    proc.children.set(PANE, []);
    vi.advanceTimersToNextTimer();
    await settle();
    await emitHook(NEXT, '/srv/next/updates.jsonl');
    release();
    await settle();
    expect(infos.map((info) => info.sessionId ?? info.status)).toEqual([SESSION, NEXT]);
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(infos.map((info) => info.sessionId ?? info.status)).toEqual([SESSION, NEXT, 'not-running']));
    vi.advanceTimersToNextTimer();
    await settle();
    expect(infos).toHaveLength(3);
    watcher.stop();
  });

  it('an end that a late hook follows is reported again at the next poll', async () => {
    const { watcher, infos } = await watch();
    proc.state = 'gone';
    proc.children.set(PANE, []);
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(infos.at(-1)?.status).toBe('not-running'));
    await emitHook(NEXT, '/srv/next/updates.jsonl');
    expect(infos.at(-1)?.sessionId).toBe(NEXT);
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(infos.map((info) => info.sessionId ?? info.status)).toEqual([SESSION, 'not-running', NEXT, 'not-running']));
    watcher.stop();
  });

  it('reports no end of a grok that it never named to the caller: the saved session of a stopped tab stays', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    runGrok('grok');
    const { watchSessions } = await import('@/lib/providers/grok/session-detection');
    const { readChildPids } = await import('@/lib/process-utils');
    const onChange = vi.fn();
    const baseline = { status: 'not-running' as const, sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
    const watcher = watchSessions(PANE, onChange, { skipInitial: true, tmuxSession: 'pt-x', baseline });
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(readChildPids).toHaveBeenCalled());
    await settle();
    proc.state = 'gone';
    proc.children.set(PANE, []);
    vi.mocked(readChildPids).mockClear();
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(readChildPids).toHaveBeenCalled());
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    watcher.stop();
  });

  it('the end of a grok that the client was told starts is reported, though no hook came (#214 r2 (1))', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { watchSessions } = await import('@/lib/providers/grok/session-detection');
    const seen: string[] = [];
    const baseline = { status: 'not-running' as const, sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
    const watcher = watchSessions(PANE, (info) => { seen.push(info.status); }, { skipInitial: true, tmuxSession: 'pt-x', baseline, callerShowsRunning: true });
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(seen).toEqual(['not-running']));
    watcher.stop();
  });

  it('the end of the session that the caller shows is reported, though the watch never saw that grok', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { watchSessions } = await import('@/lib/providers/grok/session-detection');
    const seen: string[] = [];
    const baseline = { status: 'running' as const, sessionId: SESSION, jsonlPath: null, pid: GROK, startedAt: null, cwd: null };
    const watcher = watchSessions(PANE, (info) => { seen.push(info.status); }, { skipInitial: true, tmuxSession: 'pt-x', baseline });
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(seen).toEqual(['not-running']));
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['not-running']);
    watcher.stop();
  });

  describe('a grok resumed with one session, that a hook later names another (/new)', () => {
    const resumed = async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      runGrok(`grok --resume ${SESSION}`);
      await seedSession(unscopedHome());
      const { watchSessions } = await import('@/lib/providers/grok/session-detection');
      const seen: (string | null)[] = [];
      const watcher = watchSessions(PANE, (info) => { seen.push(info.sessionId ?? info.status); }, { skipInitial: true, tmuxSession: 'pt-x' });
      return { watcher, seen };
    };

    /** A watch that a connect seeded: it found the grok of SESSION running after a hook named NEXT (later_connect_hook_session). */
    const seeded = async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      runGrok(`grok --resume ${SESSION}`);
      await seedSession(unscopedHome());
      const { watchSessions } = await import('@/lib/providers/grok/session-detection');
      const seen: (string | null)[] = [];
      const watcher = watchSessions(PANE, (info) => { seen.push(info.sessionId ?? info.status); }, {
        skipInitial: true, tmuxSession: 'pt-x',
        baseline: { status: 'running', sessionId: SESSION, jsonlPath: null, pid: GROK, startedAt: null, cwd: null },
        hookSession: { sessionId: NEXT, jsonlPath: '/srv/next/updates.jsonl' },
      });
      return { watcher, seen };
    };

    describe('a caller whose own lookup failed asks the watch to look again (lookAgain, #197 r2 ruling 2)', () => {
      /** A connect that found the grok of SESSION running after a hook named `id`, with no path. */
      const seededWith = async (id: string) => {
        vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        runGrok(`grok --resume ${SESSION}`);
        await seedSession(unscopedHome());
        const { watchSessions } = await import('@/lib/providers/grok/session-detection');
        const infos: ISessionInfo[] = [];
        const watcher = watchSessions(PANE, (info) => { infos.push(info); }, {
          skipInitial: true, tmuxSession: 'pt-x',
          baseline: { status: 'running', sessionId: SESSION, jsonlPath: null, pid: GROK, startedAt: null, cwd: null },
          hookSession: { sessionId: id, jsonlPath: null },
        });
        return { watcher, infos };
      };
      const polls = async (count: number) => { for (let i = 0; i < count; i += 1) { vi.advanceTimersToNextTimer(); await settle(); } };

      it("a seeded watch looks the hook's session up and reports it with its transcript", async () => {
        const { watcher, infos } = await seededWith(SESSION);
        watcher.lookAgain!(SESSION, 'ERUNNERDOWN');
        await polls(3);
        expect(infos).toEqual([expect.objectContaining({ status: 'running', sessionId: SESSION, jsonlPath: transcript(unscopedHome()), pid: GROK })]);
        expect(infos[0].unread).toBeUndefined();
        watcher.stop();
      });

      it('a session with no transcript yet is reported with none, and not unread', async () => {
        const { watcher, infos } = await seededWith(NEXT);
        watcher.lookAgain!(NEXT, 'ERUNNERDOWN');
        await polls(3);
        expect(infos).toEqual([expect.objectContaining({ status: 'running', sessionId: NEXT, jsonlPath: null, pid: GROK })]);
        expect(infos[0].unread).toBeUndefined();
        watcher.stop();
      });

      it('an ask during a running lookup of the same session keeps that lookup: its answer is reported', async () => {
        const { watcher, infos } = await seededWith(SESSION);
        watcher.lookAgain!(SESSION, 'ERUNNERDOWN');
        // The first poll finds the process; the store reads of the next one wait for the release.
        await polls(1);
        const files: IAgentFiles = (await import('@/lib/agent-side')).agentSide().files;
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        const holds = (['list', 'stat', 'read'] as const).map((op) => {
          const real = (files[op] as (...args: unknown[]) => Promise<unknown>).bind(files);
          return vi.spyOn(files, op).mockImplementation((async (...args: unknown[]) => { await held; return real(...args); }) as never);
        });
        vi.advanceTimersToNextTimer();
        await vi.waitFor(() => expect(holds.some((spy) => spy.mock.calls.length > 0)).toBe(true));
        watcher.lookAgain!(SESSION, 'ERUNNERDOWN');
        release();
        await settle();
        expect(infos).toEqual([expect.objectContaining({ sessionId: SESSION, jsonlPath: transcript(unscopedHome()) })]);
        watcher.stop();
      });

      it('another session than the one the watch shows is not looked up', async () => {
        const { watcher, infos } = await seededWith(NEXT);
        watcher.lookAgain!(SESSION, 'ERUNNERDOWN');
        await polls(4);
        expect(infos).toEqual([]);
        watcher.stop();
      });

      it('a hook that names another session meanwhile wins: the asked lookup is dropped', async () => {
        const { watcher, infos } = await seededWith(NEXT);
        watcher.lookAgain!(NEXT, 'ERUNNERDOWN');
        await emitHook(SESSION, transcript(unscopedHome()));
        await polls(3);
        expect(infos.map((info) => info.sessionId)).toEqual([SESSION]);
        watcher.stop();
      });
    });

    it("a watch seeded with the hook's session at connect keeps it: no poll reports the arguments' session (later_connect_hook_session)", async () => {
      const { watcher, seen } = await seeded();
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([]);
      // The first poll found the process; the later ones read only its state, and detect nothing again.
      const { readChildPids } = await import('@/lib/process-utils');
      vi.mocked(readChildPids).mockClear();
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(readChildPids).not.toHaveBeenCalled();
      watcher.stop();
    });

    it('after the seeded grok ends, the next grok shows its own session again', async () => {
      const { watcher, seen } = await seeded();
      const { processState } = await import('@/lib/process-utils');
      vi.advanceTimersToNextTimer(); await settle();
      vi.mocked(processState).mockResolvedValueOnce('gone');
      proc.children.set(PANE, []);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual(['not-running']));
      proc.children.set(PANE, [GROK + 1]);
      proc.args.set(GROK + 1, `grok --resume ${SESSION}`);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual(['not-running', SESSION]));
      watcher.stop();
    });

    it('a later hook still names the session over the seed', async () => {
      const { watcher, seen } = await seeded();
      await emitHook(SESSION, null);
      for (let i = 0; i < 2; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen[0]).toBe(SESSION);
      expect(seen).not.toContain(NEXT);
      watcher.stop();
    });

    it("keeps the hook's session at each later poll: the arguments name the older one", async () => {
      const { watcher, seen } = await resumed();
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEXT]);
      watcher.stop();
    });

    it("an unknown detection after the hook never lets the arguments' session back (#214 r1 (1))", async () => {
      const { watcher, seen } = await resumed();
      const { readChildPids } = await import('@/lib/process-utils');
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      vi.mocked(readChildPids).mockResolvedValueOnce(null);
      vi.advanceTimersToNextTimer();
      await settle();
      // The next poll that reads finds the grok: its process is all the news, and no later poll detects again.
      vi.advanceTimersToNextTimer();
      await settle();
      vi.mocked(readChildPids).mockClear();
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEXT]);
      expect(readChildPids).not.toHaveBeenCalled();
      watcher.stop();
    });

    it("a hook with no session after a named hook never lets the arguments' session back (#214 r2 (2))", async () => {
      const { watcher, seen } = await resumed();
      const { grokHookEvents } = await import('@/lib/providers/grok/hook-events');
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      vi.advanceTimersToNextTimer(); await settle();
      grokHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null });
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEXT, 'running']);
      watcher.stop();
    });

    it('every answer unknown after the hook: the watch keeps the hook session and reports nothing, then one end', async () => {
      const { watcher, seen } = await resumed();
      const { readChildPids } = await import('@/lib/process-utils');
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      vi.mocked(readChildPids).mockResolvedValue(null);
      for (let i = 0; i < 5; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEXT]);
      vi.mocked(readChildPids).mockReset();
      vi.mocked(readChildPids).mockImplementation(async (pid: number) => (proc.children.has(pid) ? proc.children.get(pid) ?? null : []));
      proc.children.set(PANE, []);
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEXT, 'not-running']);
      watcher.stop();
    });

    it("names the arguments' session for a grok that already runs at the poll that finds the hook's grok gone", async () => {
      const { watcher, seen } = await resumed();
      const { processState } = await import('@/lib/process-utils');
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      vi.advanceTimersToNextTimer();
      await settle();
      vi.mocked(processState).mockResolvedValueOnce('gone');
      proc.children.set(PANE, [GROK + 1]);
      proc.args.set(GROK + 1, `grok --resume ${SESSION}`);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual([NEXT, SESSION]));
      watcher.stop();
    });

    it("names the arguments' session for the next grok when the end's own detection could not be read", async () => {
      const { watcher, seen } = await resumed();
      const { processState, readChildPids } = await import('@/lib/process-utils');
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      vi.advanceTimersToNextTimer();
      await settle();
      vi.mocked(processState).mockResolvedValueOnce('gone');
      vi.mocked(readChildPids).mockClear();
      vi.mocked(readChildPids).mockResolvedValueOnce(null);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual([NEXT, 'unknown']));
      proc.children.set(PANE, [GROK + 1]);
      proc.args.set(GROK + 1, `grok --resume ${SESSION}`);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual([NEXT, 'unknown', SESSION]));
      watcher.stop();
    });

    it("names the arguments' session again after an end that the watch saw with no process of its own", async () => {
      const { watcher, seen } = await resumed();
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      proc.children.set(PANE, []);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual([NEXT, 'not-running']));
      runGrok(`grok --resume ${SESSION}`);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual([NEXT, 'not-running', SESSION]));
      watcher.stop();
    });

    it("names the arguments' session again for the next grok, once the hook's grok has ended", async () => {
      const { watcher, seen } = await resumed();
      await emitHook(NEXT, '/srv/next/updates.jsonl');
      vi.advanceTimersToNextTimer();
      await settle();
      proc.state = 'gone';
      proc.children.set(PANE, []);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual([NEXT, 'not-running']));
      proc.state = 'running';
      runGrok(`grok --resume ${SESSION}`);
      vi.advanceTimersToNextTimer();
      await vi.waitFor(() => expect(seen).toEqual([NEXT, 'not-running', SESSION]));
      watcher.stop();
    });
  });

  it('an end whose own detection could not be read is reported once, at the next poll that reads (#214 r1 (2))', async () => {
    const { watcher, seen } = await watch();
    const { readChildPids } = await import('@/lib/process-utils');
    proc.state = 'gone';
    vi.mocked(readChildPids).mockResolvedValueOnce(null);
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(seen).toEqual(['running', 'unknown']));
    proc.children.set(PANE, []);
    vi.advanceTimersToNextTimer();
    await settle();
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['running', 'unknown', 'not-running']);
    watcher.stop();
  });

  it('a process state that could not be read is no end; the end is reported once the state is known', async () => {
    const { watcher, seen } = await watch();
    proc.state = 'unknown';
    proc.children.set(PANE, []);
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['running']);
    proc.state = 'gone';
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(seen).toEqual(['running', 'not-running']));
    watcher.stop();
  });

  it('an end whose detection is slow is reported once, although a later poll ran meanwhile', async () => {
    const { watcher, seen } = await watch();
    const { readChildPids } = await import('@/lib/process-utils');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(readChildPids).mockImplementationOnce(async () => { await held; return []; });
    proc.state = 'gone';
    proc.children.set(PANE, []);
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['running']);
    vi.advanceTimersToNextTimer();
    await vi.waitFor(() => expect(seen).toEqual(['running', 'not-running']));
    release();
    await settle();
    expect(seen).toEqual(['running', 'not-running']);
    watcher.stop();
  });
});
