import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';

// S5b2-2d part 4 (codex): the codex session detection and the resume boundary read the agents' home through the agent
// side. An absent folder or rollout is none; a read the side cannot make is unknown: never "not installed", never
// "not running", and never an older session standing in for one that could not be read.

const mockHome = vi.hoisted(() => ({ value: '' }));
const proc = vi.hoisted(() => ({
  children: [] as number[],
  grandchildren: new Map<number, number[]>(),
  /** The processes whose children could not be listed. */
  unlisted: new Set<number>(),
  /** Set: the answer of every `ps -p`; else a child of the pane runs and no other process does. */
  state: null as 'running' | 'gone' | 'unknown' | null,
  args: new Map<number, string | null>(),
  cwd: null as string | null,
  startedAt: null as number | null,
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
  readChildPids: vi.fn(async (pid: number) => (proc.unlisted.has(pid) ? null : pid === 100 ? proc.children : proc.grandchildren.get(pid) ?? [])),
  getProcessArgs: vi.fn(async (pid: number) => (proc.args.has(pid) ? proc.args.get(pid) : null)),
  getProcessCwd: vi.fn(async () => proc.cwd),
  getProcessStartTimeMs: vi.fn(async () => proc.startedAt),
  processState: vi.fn(async (pid: number) => proc.state ?? (proc.children.includes(pid) ? 'running' : 'gone')),
}));
// `codex --version` never answers here: with no ~/.codex the agent is not installed.
vi.mock('@/lib/child-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/child-process')>()),
  execFile: (_file: string, _args: string[], _options: unknown, callback: (error: Error) => void) => {
    callback(Object.assign(new Error('no codex'), { code: 'ENOENT' }));
  },
}));

const OLD = '11111111-1111-4111-8111-111111111111';
const NEW = '22222222-2222-4222-8222-222222222222';
const CWD = '/srv/project';
const NOW = new Date('2026-05-02T12:00:00.000Z');

const codexDir = () => path.join(mockHome.value, '.codex');
const sessionsRoot = () => path.join(codexDir(), 'sessions');
const dayDir = (day = '02') => path.join(sessionsRoot(), '2026', '05', day);
const rollout = (id: string, day = '02') => path.join(dayDir(day), `rollout-2026-05-${day}T01-00-00-${id}.jsonl`);

const writeRollout = async (id: string, mtime: string, day = '02', cwd = CWD) => {
  const file = rollout(id, day);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify({ type: 'session_meta', payload: { id, cwd, timestamp: mtime } })}\n`);
  await fs.utimes(file, new Date(mtime), new Date(mtime));
  return file;
};

const sideFiles = async (): Promise<IAgentFiles> => (await import('@/lib/agent-side')).agentSide().files;
const refused = (code: string) => Object.assign(new Error(code), { code });

/** The agent side's `op` fails with `code` for the paths `match` picks; every other call is the real one. */
const failOn = async <K extends 'list' | 'stat' | 'tail'>(op: K, match: (file: string) => boolean, code = 'EACCES') => {
  const files = await sideFiles();
  const real = (files[op] as (...args: unknown[]) => Promise<unknown>).bind(files);
  return vi.spyOn(files, op).mockImplementation((async (file: string, ...rest: unknown[]) => {
    if (match(file)) throw refused(code);
    return real(file, ...rest);
  }) as never);
};

const detection = () => import('@/lib/providers/codex/session-detection');
const scan = { sessionsRoot: '', daysBack: 2, now: NOW };
const options = () => ({ ...scan, sessionsRoot: sessionsRoot() });

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-codex-sessions-'));
  proc.children = [];
  proc.grandchildren.clear();
  proc.unlisted.clear();
  proc.state = null;
  proc.args.clear();
  proc.cwd = null;
  proc.startedAt = null;
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('the codex session lookups (providers/codex/session-detection)', () => {
  it('list the day folders and stat the rollouts through the agent side', async () => {
    await writeRollout(OLD, '2026-05-02T01:00:00.000Z');
    await writeRollout(NEW, '2026-05-02T02:00:00.000Z');
    const files = await sideFiles();
    const list = vi.spyOn(files, 'list');
    const stat = vi.spyOn(files, 'stat');
    const { findCodexSessionByIdOrFail } = await detection();
    expect((await findCodexSessionByIdOrFail(OLD, options()))?.jsonlPath).toBe(rollout(OLD));
    expect(list.mock.calls.map(([dir]) => dir)).toContain(dayDir());
    expect(stat.mock.calls.map(([file]) => file)).toContain(rollout(OLD));
  });

  it('an absent sessions root, day folder or rollout is no session', async () => {
    const { findCodexSessionByIdOrFail } = await detection();
    expect(await findCodexSessionByIdOrFail(OLD, options())).toBeNull();
  });

  it('the id lookup finds its session past a folder it cannot list, and is unknown only when nothing found it', async () => {
    await writeRollout(OLD, '2026-05-01T01:00:00.000Z', '01');
    const { findCodexSessionByIdOrFail, findCodexSessionById } = await detection();
    await failOn('list', (dir) => dir === dayDir('02'));
    expect((await findCodexSessionByIdOrFail(OLD, options()))?.jsonlPath).toBe(rollout(OLD, '01'));
    await expect(findCodexSessionByIdOrFail(NEW, options())).rejects.toMatchObject({ code: 'EACCES' });
    expect(await findCodexSessionById(NEW, options())).toBeNull();
  });

  it('a rollout of the id the side cannot read is unknown, never not found', async () => {
    await writeRollout(OLD, '2026-05-02T01:00:00.000Z');
    await failOn('tail', (file) => file === rollout(OLD), 'EIO');
    const { findCodexSessionByIdOrFail } = await detection();
    await expect(findCodexSessionByIdOrFail(OLD, options())).rejects.toMatchObject({ code: 'EIO' });
  });

  it('a rollout the rule refuses (a link out of the sessions root) is skipped, not unknown (S10)', async () => {
    await writeRollout(OLD, '2026-05-02T01:00:00.000Z');
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-codex-outside-'));
    try {
      const target = path.join(outside, 'rollout.jsonl');
      await fs.writeFile(target, `${JSON.stringify({ type: 'session_meta', payload: { id: NEW, cwd: CWD } })}\n`);
      await fs.symlink(target, rollout(NEW));
      await fs.utimes(target, new Date('2026-05-02T03:00:00.000Z'), new Date('2026-05-02T03:00:00.000Z'));
      const { findCodexSessionByIdOrFail } = await detection();
      expect((await findCodexSessionByIdOrFail(OLD, options()))?.sessionId).toBe(OLD);
      expect(await findCodexSessionByIdOrFail(NEW, options())).toBeNull();
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});

describe('the codex session detection (detectActiveSession)', () => {
  const detect = async () => (await detection()).detectActiveSession(100);

  it('with no ~/.codex and no codex binary the agent is not installed', async () => {
    expect((await detect()).status).toBe('not-installed');
  });

  it('a ~/.codex the side cannot stat is unknown when no codex runs, never not installed', async () => {
    await failOn('stat', (file) => file === codexDir());
    expect((await detect()).status).toBe('unknown');
  });

  it('a ~/.codex the side cannot stat still finds a codex that runs', async () => {
    await failOn('stat', (file) => file === codexDir());
    proc.children = [101];
    proc.args.set(101, 'codex');
    proc.cwd = CWD;
    expect(await detect()).toMatchObject({ status: 'running', pid: 101, sessionId: null, jsonlPath: null });
  });

  it('a ~/.codex with no codex in the pane is not running', async () => {
    await fs.mkdir(codexDir());
    expect((await detect()).status).toBe('not-running');
  });

  it('children, or grandchildren, that could not be listed are unknown, never not running', async () => {
    await fs.mkdir(codexDir());
    proc.unlisted.add(100);
    expect((await detect()).status).toBe('unknown');
    proc.unlisted.clear();
    proc.children = [90];
    proc.args.set(90, 'bash');
    proc.unlisted.add(90);
    expect((await detect()).status).toBe('unknown');
    proc.unlisted.clear();
    expect((await detect()).status).toBe('not-running');
  });

  it('a codex that was found decides, whatever else could not be listed', async () => {
    await fs.mkdir(codexDir());
    proc.children = [90, 101];
    proc.args.set(90, 'bash');
    proc.args.set(101, 'codex');
    proc.unlisted.add(90);
    expect(await detect()).toMatchObject({ status: 'running', pid: 101 });
  });

  it('a resumed codex whose rollout is not there runs with its id, and is not unread', async () => {
    await fs.mkdir(codexDir());
    proc.children = [101];
    proc.args.set(101, `codex resume ${NEW}`);
    const info = await detect();
    expect(info).toMatchObject({ status: 'running', sessionId: NEW, jsonlPath: null });
    expect(info.unread).toBeUndefined();
  });

  it('a resumed codex whose rollout the side cannot read runs with its id, unread with the code, never another session', async () => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    await writeRollout(NEW, '2026-05-02T02:00:00.000Z');
    proc.children = [101];
    proc.args.set(101, `codex resume ${NEW}`);
    proc.cwd = CWD;
    await failOn('tail', (file) => file === rollout(NEW), 'EIO');
    const { detectActiveSession } = await detection();
    const info = await detectActiveSession(100).finally(() => vi.useRealTimers());
    expect(info).toMatchObject({ status: 'running', sessionId: NEW, jsonlPath: null, unread: 'EIO' });
  });
});

describe('the codex session watch (watchSessionsDir) over an unreadable store', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** Runs one poll and waits for the detection it starts. */
  const poll = async (settled: () => void) => {
    vi.advanceTimersToNextTimer();
    await vi.waitFor(settled);
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  it('reports the end of a codex that exited while ~/.codex was unreadable, once the store reads again (#191 r1 (5))', async () => {
    await fs.mkdir(sessionsRoot(), { recursive: true });
    proc.children = [200];
    proc.args.set(200, 'codex');
    const { watchSessionsDir } = await detection();
    const seen: string[] = [];
    const watcher = watchSessionsDir(100, (info) => { seen.push(info.status); });
    await vi.waitFor(() => expect(seen).toEqual(['running']));

    proc.children = [];
    const stat = await failOn('stat', (file) => file === codexDir());
    await poll(() => expect(seen).toEqual(['running', 'unknown']));
    const before = stat.mock.calls.length;
    await poll(() => expect(stat.mock.calls.length).toBeGreaterThan(before));
    // That poll's detection ends first: a poll that meets a running one starts no other (#197 r2 (1)).
    await settle();
    expect(seen).toEqual(['running', 'unknown']);

    stat.mockRestore();
    await poll(() => expect(seen).toEqual(['running', 'unknown', 'not-running']));
    // The end is reported once.
    const again = vi.spyOn(await sideFiles(), 'stat');
    await poll(() => expect(again).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toEqual(['running', 'unknown', 'not-running']);
    watcher.stop();
  });

  const watchRunning = async (options?: { tmuxSession: string }) => {
    await fs.mkdir(sessionsRoot(), { recursive: true });
    proc.children = [200];
    proc.args.set(200, 'codex');
    const { watchSessionsDir } = await detection();
    const seen: string[] = [];
    const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, options);
    await vi.waitFor(() => expect(seen).toEqual(['running']));
    return { watcher, seen };
  };
  /** The next poll's detection of the pane waits for the release. */
  const holdDetection = async () => {
    const { readChildPids } = await import('@/lib/process-utils');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(readChildPids).mockImplementationOnce(async () => { await held; return []; });
    return release;
  };

  /** A resumed codex whose day folders could not be listed at the watch's first poll. */
  const watchUnread = async () => {
    vi.setSystemTime(NOW);
    const file = await writeRollout(OLD, '2026-05-02T01:00:00.000Z');
    proc.children = [200];
    proc.args.set(200, `codex resume ${OLD}`);
    const list = await failOn('list', () => true, 'EIO');
    const { watchSessionsDir } = await detection();
    const seen: { sessionId: string | null; jsonlPath: string | null; unread?: string }[] = [];
    const watcher = watchSessionsDir(100, (info) => { seen.push(info); }, { skipInitial: true, tmuxSession: 'pt-x' });
    await poll(() => expect(seen).toEqual([expect.objectContaining({ sessionId: OLD, jsonlPath: null, unread: 'EIO' })]));
    return { file, list, seen, watcher };
  };

  it('a rollout that could not be read is looked up again at each poll, and reported once it reads (#197 r1 (2))', async () => {
    const { file, list, seen, watcher } = await watchUnread();
    const before = list.mock.calls.length;
    await poll(() => expect(list.mock.calls.length).toBeGreaterThan(before));
    await settle();
    expect(seen).toHaveLength(1);
    list.mockRestore();
    await poll(() => expect(seen).toHaveLength(2));
    expect(seen[1]).toMatchObject({ status: 'running', sessionId: OLD, jsonlPath: file, pid: 200 });
    expect(seen[1].unread).toBeUndefined();
    const after = vi.spyOn(await sideFiles(), 'list');
    vi.advanceTimersToNextTimer();
    await settle();
    expect(after).not.toHaveBeenCalled();
    expect(seen).toHaveLength(2);
    watcher.stop();
  });

  it('a lookup that never answers is asked once: no poll starts another while it runs (#197 r2 (1))', async () => {
    const { list, watcher } = await watchUnread();
    list.mockRestore();
    const hung = vi.spyOn(await sideFiles(), 'list').mockImplementation(() => new Promise(() => {}));
    await poll(() => expect(hung).toHaveBeenCalled());
    const calls = hung.mock.calls.length;
    for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
    expect(hung.mock.calls.length).toBe(calls);
    watcher.stop();
  });

  it('a first detection that never answers is asked once too', async () => {
    vi.setSystemTime(NOW);
    await writeRollout(OLD, '2026-05-02T01:00:00.000Z');
    proc.children = [200];
    proc.args.set(200, `codex resume ${OLD}`);
    const hung = vi.spyOn(await sideFiles(), 'list').mockImplementation(() => new Promise(() => {}));
    const { watchSessionsDir } = await detection();
    const watcher = watchSessionsDir(100, () => {}, { skipInitial: true });
    await poll(() => expect(hung).toHaveBeenCalled());
    const calls = hung.mock.calls.length;
    for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
    expect(hung.mock.calls.length).toBe(calls);
    watcher.stop();
  });

  it('a late lookup of an unread rollout never follows the session a hook reported meanwhile', async () => {
    const { list, seen, watcher } = await watchUnread();
    list.mockRestore();
    const files = await sideFiles();
    const real = files.list.bind(files);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const slow = vi.spyOn(files, 'list').mockImplementation(async (...args) => { await held; return real(...args); });
    await poll(() => expect(slow).toHaveBeenCalled());
    const { codexHookEvents } = await import('@/lib/providers/codex/hook-events');
    codexHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId: NEW, jsonlPath: rollout(NEW), pid: null, startedAt: null, cwd: CWD });
    release();
    await settle();
    expect(seen.map((info) => info.sessionId)).toEqual([OLD, NEW]);
    watcher.stop();
  });

  it('a process state that could not be read is no end; the end is reported once the state is known', async () => {
    const { watcher, seen } = await watchRunning();
    proc.state = 'unknown';
    proc.children = [];
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['running']);
    proc.state = 'gone';
    await poll(() => expect(seen).toEqual(['running', 'not-running']));
    watcher.stop();
  });

  it('an end whose detection is slow is reported once, although a later poll ran meanwhile (#191 r2 LOW 2)', async () => {
    const { watcher, seen } = await watchRunning();
    const release = await holdDetection();
    proc.children = [];
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['running']);
    await poll(() => expect(seen).toEqual(['running', 'not-running']));
    release();
    await settle();
    expect(seen).toEqual(['running', 'not-running']);
    watcher.stop();
  });

  it('a late "not running" never follows the session a hook reported meanwhile', async () => {
    const { watcher, seen } = await watchRunning({ tmuxSession: 'pt-x' });
    const release = await holdDetection();
    proc.children = [];
    vi.advanceTimersToNextTimer();
    await settle();
    const { codexHookEvents } = await import('@/lib/providers/codex/hook-events');
    codexHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId: NEW, jsonlPath: rollout(NEW), pid: null, startedAt: null, cwd: CWD });
    release();
    await settle();
    expect(seen).toEqual(['running', NEW]);
    watcher.stop();
  });

  const hook = async (sessionId: string) => {
    const { codexHookEvents } = await import('@/lib/providers/codex/hook-events');
    codexHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId, jsonlPath: rollout(sessionId), pid: null, startedAt: null, cwd: CWD });
  };

  // later_watch_end_report: a hook never takes the end away; only a later end detection or a later session does.
  it('an end that a hook met during its detection is reported at the next poll', async () => {
    const { watcher, seen } = await watchRunning({ tmuxSession: 'pt-x' });
    const release = await holdDetection();
    proc.children = [];
    vi.advanceTimersToNextTimer();
    await settle();
    await hook(NEW);
    release();
    await settle();
    expect(seen).toEqual(['running', NEW]);
    await poll(() => expect(seen).toEqual(['running', NEW, 'not-running']));
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['running', NEW, 'not-running']);
    watcher.stop();
  });

  it('an end that a late hook follows is reported again at the next poll', async () => {
    const { watcher, seen } = await watchRunning({ tmuxSession: 'pt-x' });
    proc.children = [];
    await poll(() => expect(seen).toEqual(['running', 'not-running']));
    await hook(NEW);
    expect(seen).toEqual(['running', 'not-running', NEW]);
    await poll(() => expect(seen).toEqual(['running', 'not-running', NEW, 'not-running']));
    watcher.stop();
  });

  it('the end of a codex that the client was told starts is reported, though no hook came (#214 r2 (1))', async () => {
    await fs.mkdir(sessionsRoot(), { recursive: true });
    const { watchSessionsDir } = await detection();
    const seen: string[] = [];
    const baseline = { status: 'not-running' as const, sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null };
    const watcher = watchSessionsDir(100, (info) => { seen.push(info.status); }, { skipInitial: true, tmuxSession: 'pt-x', baseline, callerShowsRunning: true });
    await poll(() => expect(seen).toEqual(['not-running']));
    watcher.stop();
  });

  it('the end of the session that the caller shows is reported, though the watch never saw that codex', async () => {
    await fs.mkdir(sessionsRoot(), { recursive: true });
    const { watchSessionsDir } = await detection();
    const seen: string[] = [];
    const baseline = { status: 'running' as const, sessionId: OLD, jsonlPath: rollout(OLD), pid: 200, startedAt: null, cwd: CWD };
    const watcher = watchSessionsDir(100, (info) => { seen.push(info.status); }, { skipInitial: true, tmuxSession: 'pt-x', baseline });
    await poll(() => expect(seen).toEqual(['not-running']));
    vi.advanceTimersToNextTimer();
    await settle();
    expect(seen).toEqual(['not-running']);
    watcher.stop();
  });

  describe('a caller whose own lookup failed asks the watch to look again (lookAgain, #197 r2 ruling 2)', () => {
    const MISSING = '33333333-3333-4333-8333-333333333333';
    /** A codex resumed with OLD, whose connect found it running after a hook named `id` with no path. */
    const seededWith = async (id: string) => {
      vi.setSystemTime(NOW);
      await writeRollout(OLD, '2026-05-02T01:00:00.000Z');
      await writeRollout(NEW, '2026-05-02T02:00:00.000Z');
      proc.children = [200];
      proc.args.set(200, `codex resume ${OLD}`);
      const { watchSessionsDir } = await detection();
      const seen: { status: string; sessionId: string | null; jsonlPath: string | null; unread?: string }[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info); }, {
        skipInitial: true, tmuxSession: 'pt-x',
        baseline: { status: 'running', sessionId: OLD, jsonlPath: rollout(OLD), pid: 200, startedAt: null, cwd: CWD },
        hookSession: { sessionId: id, jsonlPath: null },
      });
      return { watcher, seen };
    };
    const polls = async (count: number) => { for (let i = 0; i < count; i += 1) { vi.advanceTimersToNextTimer(); await settle(); } };

    it("a seeded watch looks the hook's session up and reports it with its rollout", async () => {
      const { watcher, seen } = await seededWith(NEW);
      watcher.lookAgain!(NEW, 'ERUNNERDOWN');
      await polls(3);
      expect(seen).toEqual([expect.objectContaining({ status: 'running', sessionId: NEW, jsonlPath: rollout(NEW), pid: 200 })]);
      expect(seen[0].unread).toBeUndefined();
      watcher.stop();
    });

    it('a session with no rollout yet is reported with none, and not unread', async () => {
      const { watcher, seen } = await seededWith(MISSING);
      watcher.lookAgain!(MISSING, 'ERUNNERDOWN');
      await polls(3);
      expect(seen).toEqual([expect.objectContaining({ status: 'running', sessionId: MISSING, jsonlPath: null })]);
      expect(seen[0].unread).toBeUndefined();
      watcher.stop();
    });

    it('a lookup that still fails reports nothing, and the next poll looks again', async () => {
      const { watcher, seen } = await seededWith(NEW);
      watcher.lookAgain!(NEW, 'ERUNNERDOWN');
      const list = await failOn('list', () => true, 'EIO');
      await polls(3);
      expect(seen).toEqual([]);
      list.mockRestore();
      await polls(1);
      expect(seen).toEqual([expect.objectContaining({ sessionId: NEW, jsonlPath: rollout(NEW) })]);
      watcher.stop();
    });

    it('another session than the one the watch shows is not looked up', async () => {
      const { watcher, seen } = await seededWith(NEW);
      watcher.lookAgain!(OLD, 'ERUNNERDOWN');
      // The first poll finds the process (its detection lists the store); the later ones look nothing up.
      await polls(1);
      const list = vi.spyOn(await sideFiles(), 'list');
      await polls(3);
      expect(seen).toEqual([]);
      expect(list).not.toHaveBeenCalled();
      watcher.stop();
    });

    it('a hook that names another session meanwhile wins: the asked lookup is dropped', async () => {
      const { watcher, seen } = await seededWith(NEW);
      watcher.lookAgain!(NEW, 'ERUNNERDOWN');
      await hook(OLD);
      await polls(3);
      expect(seen.map((info) => info.sessionId)).toEqual([OLD]);
      watcher.stop();
    });

    it('an ask during a running lookup of the same session keeps that lookup: its answer is reported', async () => {
      const { list, seen, watcher } = await watchUnread();
      list.mockRestore();
      const files = await sideFiles();
      const real = files.list.bind(files);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const slow = vi.spyOn(files, 'list').mockImplementation(async (...args) => { await held; return real(...args); });
      await poll(() => expect(slow).toHaveBeenCalled());
      watcher.lookAgain!(OLD, 'ERUNNERDOWN');
      release();
      await settle();
      expect(seen.map((info) => info.jsonlPath)).toEqual([null, rollout(OLD)]);
      watcher.stop();
    });
  });

  describe('a codex resumed with one session, that a hook later names another (/new)', () => {
    const resumed = async () => {
      vi.setSystemTime(NOW);
      await writeRollout(OLD, '2026-05-02T01:00:00.000Z');
      await writeRollout(NEW, '2026-05-02T02:00:00.000Z');
      proc.children = [200];
      proc.args.set(200, `codex resume ${OLD}`);
      return detection();
    };

    /** The options of a connect that found the codex of OLD running, after a hook named NEW (later_connect_hook_session). */
    const seeded = () => ({
      skipInitial: true, tmuxSession: 'pt-x',
      baseline: { status: 'running' as const, sessionId: OLD, jsonlPath: rollout(OLD), pid: 200, startedAt: null, cwd: CWD },
      hookSession: { sessionId: NEW, jsonlPath: rollout(NEW) },
    });

    it("a watch seeded with the hook's session at connect keeps it: no poll reports the arguments' session (later_connect_hook_session)", async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, seeded());
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([]);
      // The first poll found the process; the later ones read only its state, and detect nothing again.
      const { readChildPids } = await import('@/lib/process-utils');
      vi.mocked(readChildPids).mockClear();
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(readChildPids).not.toHaveBeenCalled();
      watcher.stop();
    });

    it('after the seeded codex ends, the next codex shows its own session again', async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, seeded());
      proc.children = [];
      await poll(() => expect(seen).toEqual(['not-running']));
      proc.children = [201];
      proc.args.set(201, `codex resume ${OLD}`);
      await poll(() => expect(seen).toEqual(['not-running', OLD]));
      watcher.stop();
    });

    it('a later hook still names the session over the seed', async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, seeded());
      await hook(OLD);
      for (let i = 0; i < 2; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([OLD]);
      watcher.stop();
    });

    it("keeps the hook's session at each later poll: the arguments name the older one", async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId); }, { skipInitial: true, tmuxSession: 'pt-x' });
      await hook(NEW);
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEW]);
      watcher.stop();
    });

    it("keeps the hook's session over a first detection that answers after it", async () => {
      const { watchSessionsDir } = await resumed();
      const { readChildPids } = await import('@/lib/process-utils');
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      vi.mocked(readChildPids).mockImplementationOnce(async () => { await held; return [200]; });
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId); }, { tmuxSession: 'pt-x' });
      await vi.waitFor(() => expect(readChildPids).toHaveBeenCalled());
      await hook(NEW);
      release();
      await settle();
      vi.advanceTimersToNextTimer();
      await settle();
      expect(seen).toEqual([NEW]);
      watcher.stop();
    });

    it("an unknown detection after the hook never lets the arguments' session back, nor detects at every poll (#214 r1 (1))", async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, { skipInitial: true, tmuxSession: 'pt-x' });
      await hook(NEW);
      proc.unlisted.add(100);
      vi.advanceTimersToNextTimer(); await settle();
      proc.unlisted.delete(100);
      const { readChildPids } = await import('@/lib/process-utils');
      // The next poll that reads finds the codex: its process is all the news.
      vi.advanceTimersToNextTimer(); await settle();
      vi.mocked(readChildPids).mockClear();
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEW]);
      expect(readChildPids).not.toHaveBeenCalled();
      watcher.stop();
    });

    it("a hook with no session after a named hook never lets the arguments' session back (#214 r2 (2))", async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, { skipInitial: true, tmuxSession: 'pt-x' });
      await hook(NEW);
      vi.advanceTimersToNextTimer(); await settle();
      const { codexHookEvents } = await import('@/lib/providers/codex/hook-events');
      codexHookEvents.emit('session-info', 'pt-x', { status: 'running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: CWD });
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEW, 'running']);
      watcher.stop();
    });

    it('every answer unknown after the hook: the watch keeps the hook session, then one end', async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, { skipInitial: true, tmuxSession: 'pt-x' });
      await hook(NEW);
      proc.unlisted.add(100);
      for (let i = 0; i < 5; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEW]);
      proc.unlisted.delete(100);
      proc.children = [];
      for (let i = 0; i < 3; i += 1) { vi.advanceTimersToNextTimer(); await settle(); }
      expect(seen).toEqual([NEW, 'not-running']);
      watcher.stop();
    });

    it('names the arguments\' session for a codex that already runs at the poll that finds the hook\'s codex gone', async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, { skipInitial: true, tmuxSession: 'pt-x' });
      await hook(NEW);
      vi.advanceTimersToNextTimer();
      await settle();
      proc.children = [201];
      proc.args.set(201, `codex resume ${OLD}`);
      await poll(() => expect(seen).toEqual([NEW, OLD]));
      watcher.stop();
    });

    it('names the arguments\' session again after an end that the watch saw with no process of its own', async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, { skipInitial: true, tmuxSession: 'pt-x' });
      await hook(NEW);
      proc.children = [];
      await poll(() => expect(seen).toEqual([NEW, 'not-running']));
      proc.children = [201];
      proc.args.set(201, `codex resume ${OLD}`);
      await poll(() => expect(seen).toEqual([NEW, 'not-running', OLD]));
      watcher.stop();
    });

    it('names the arguments\' session again for the next codex, once the hook\'s codex has ended', async () => {
      const { watchSessionsDir } = await resumed();
      const seen: (string | null)[] = [];
      const watcher = watchSessionsDir(100, (info) => { seen.push(info.sessionId ?? info.status); }, { skipInitial: true, tmuxSession: 'pt-x' });
      await hook(NEW);
      vi.advanceTimersToNextTimer();
      await settle();
      proc.children = [];
      await poll(() => expect(seen).toEqual([NEW, 'not-running']));
      proc.children = [201];
      proc.args.set(201, `codex resume ${OLD}`);
      await poll(() => expect(seen).toEqual([NEW, 'not-running', OLD]));
      watcher.stop();
    });
  });

  it('reports no end for a pane where it knew no codex: the saved session of a stopped tab stays', async () => {
    const stat = await failOn('stat', (file) => file === codexDir());
    const { watchSessionsDir } = await detection();
    const onChange = vi.fn();
    const watcher = watchSessionsDir(100, onChange, { skipInitial: true });
    await poll(() => expect(stat).toHaveBeenCalled());
    stat.mockRestore();
    await fs.mkdir(sessionsRoot(), { recursive: true });
    const read = vi.spyOn(await sideFiles(), 'stat');
    await poll(() => expect(read).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onChange).not.toHaveBeenCalled();
    watcher.stop();
  });
});
