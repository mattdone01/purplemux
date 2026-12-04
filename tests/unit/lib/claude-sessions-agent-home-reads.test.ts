import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAgentFiles } from '@/lib/agent-side/types';
import type { ISessionInfo } from '@/types/timeline';

// S5b2-2d (claude sessions): the claude session detection, the session-key resolver and the session list read the
// agents' home through the agent side. An absent file is no session; a read the side cannot make is unknown, never
// "not running", "not found" or a short list.

const mockHome = vi.hoisted(() => ({ value: '' }));
const proc = vi.hoisted(() => ({
  children: [] as number[],
  args: new Map<number, string | null>(),
  cwd: null as string | null,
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
  readChildPids: vi.fn(async (pid: number) => (pid === 100 ? proc.children : [])),
  getProcessArgs: vi.fn(async (pid: number) => (proc.args.has(pid) ? proc.args.get(pid) : null)),
  getProcessCwd: vi.fn(async () => proc.cwd),
  processState: vi.fn(async () => proc.state),
}));
// `claude --version` never answers here: the install check falls to the known paths.
vi.mock('@/lib/child-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/child-process')>()),
  execFile: (_file: string, _args: string[], _options: unknown, callback: (error: Error) => void) => {
    callback(Object.assign(new Error('no claude'), { code: 'ENOENT' }));
  },
}));

const SESSION = '3f0c2b1e-7a44-4c1d-9e0f-1a2b3c4d5e6f';
const RESUMED = '7a1d2c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const CWD = '/srv/project';

const claudeDir = () => path.join(mockHome.value, '.claude');
const sessionsDir = () => path.join(claudeDir(), 'sessions');
const pidFile = () => path.join(sessionsDir(), '101.json');
const projectDir = () => path.join(claudeDir(), 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'));
const transcript = (id = SESSION) => path.join(projectDir(), `${id}.jsonl`);

const writeFile = async (file: string, content: string) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};
const exists = (file: string) => fs.access(file).then(() => true, () => false);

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

const detect = async () => (await import('@/lib/providers/claude/session-detection')).detectActiveSession(100);

/** A claude process (pid 101) in the pane, with its pid file and transcript. */
const runningSession = async () => {
  proc.children = [101];
  proc.args.set(101, 'claude --dangerously-skip-permissions');
  await writeFile(pidFile(), JSON.stringify({ pid: 101, sessionId: SESSION, cwd: CWD, startedAt: 5 }));
  await writeFile(transcript(), '{}\n');
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-claude-sessions-'));
  proc.children = [];
  proc.args.clear();
  proc.cwd = null;
  proc.state = 'running';
  vi.resetModules();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('the claude session detection (providers/claude/session-detection)', () => {
  it('a pane whose process arguments cannot be read is unknown with no pid file, and not running when that process is gone', async () => {
    await fs.mkdir(sessionsDir(), { recursive: true });
    proc.children = [101, 102];
    proc.args.set(101, 'claude');
    proc.args.set(102, null);
    expect((await detect()).status).toBe('unknown');
    proc.state = 'gone';
    expect((await detect()).status).toBe('not-running');
  });

  it('finds the running session through the agent side: its pid file, and its transcript', async () => {
    await runningSession();
    const files = await sideFiles();
    const list = vi.spyOn(files, 'list');
    const tail = vi.spyOn(files, 'tail');
    expect(await detect()).toEqual({ status: 'running', sessionId: SESSION, jsonlPath: transcript(), pid: 101, startedAt: 5, cwd: CWD });
    expect(list.mock.calls.map(([dir]) => dir)).toContain(sessionsDir());
    expect(tail.mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining([pidFile(), transcript()]));
  });

  it('with no ~/.claude and no claude binary the agent is not installed; a known path there means not initialized', async () => {
    expect((await detect()).status).toBe('not-installed');
    await writeFile(path.join(mockHome.value, '.local', 'bin', 'claude'), '');
    expect((await detect()).status).toBe('not-initialized');
  });

  it('a ~/.claude, or a known binary path, the side cannot stat is unknown, never not installed', async () => {
    const stat = await failOn('stat', (file) => file === path.join(mockHome.value, '.local', 'bin', 'claude'));
    expect((await detect()).status).toBe('unknown');
    stat.mockRestore();
    await fs.mkdir(claudeDir(), { recursive: true });
    await failOn('stat', (file) => file === claudeDir());
    expect((await detect()).status).toBe('unknown');
  });

  it('a pid file with no session id, or one that does not parse, is no pid file', async () => {
    await runningSession();
    await writeFile(pidFile(), JSON.stringify({ pid: 101, cwd: CWD, startedAt: 5 }));
    expect((await detect()).status).toBe('not-running');
    await writeFile(pidFile(), '{ not json');
    expect((await detect()).status).toBe('not-running');
  });

  it('no pid files and no claude args: not running', async () => {
    await fs.mkdir(claudeDir(), { recursive: true });
    proc.children = [101];
    proc.args.set(101, 'vim notes');
    expect((await detect()).status).toBe('not-running');
  });

  it('a sessions folder the side cannot list is unknown, never not running', async () => {
    await runningSession();
    await failOn('list', (dir) => dir === sessionsDir());
    expect((await detect()).status).toBe('unknown');
  });

  it('a pid file the side cannot read is unknown', async () => {
    await runningSession();
    await failOn('tail', (file) => file === pidFile());
    expect((await detect()).status).toBe('unknown');
  });

  it('the agent side down is unknown', async () => {
    await runningSession();
    await failOn('tail', (file) => file === pidFile(), 'ENOAGENTSIDE');
    expect((await detect()).status).toBe('unknown');
  });

  it.each(['running', 'unknown'] as const)('a pid file whose process args cannot be read stays while the process is %s, and the session is unknown', async (state) => {
    await runningSession();
    proc.args.set(101, null);
    proc.state = state;
    const rm = vi.spyOn(await sideFiles(), 'rm');
    expect((await detect()).status).toBe('unknown');
    expect(rm).not.toHaveBeenCalled();
    expect(await exists(pidFile())).toBe(true);
  });

  it('a pid file with no args to read whose process is known to be gone is stale: removed, and not running (#188 r1 (5))', async () => {
    await runningSession();
    proc.args.set(101, null);
    proc.state = 'gone';
    expect((await detect()).status).toBe('not-running');
    expect(await exists(pidFile())).toBe(false);
  });

  it('workspace homes the side cannot list, or one it cannot stat: ~/.claude is still scanned, else unknown (#188 r1 (2))', async () => {
    const workspaces = path.join(mockHome.value, '.purplemux', 'workspaces');
    const wsHome = path.join(workspaces, 'ws-1', 'claude-home');
    await fs.mkdir(wsHome, { recursive: true });
    await runningSession();
    const list = await failOn('list', (dir) => dir === workspaces);
    expect(await detect()).toMatchObject({ status: 'running', sessionId: SESSION });
    await fs.rm(pidFile());
    expect((await detect()).status).toBe('unknown');
    list.mockRestore();
    expect((await detect()).status).toBe('not-running');
    await failOn('stat', (file) => file === wsHome);
    expect((await detect()).status).toBe('unknown');
  });

  it('a pid file whose process is no claude is stale: removed through the agent side, and the pane is not running', async () => {
    await runningSession();
    proc.args.set(101, 'vim notes.txt');
    const rm = vi.spyOn(await sideFiles(), 'rm');
    expect((await detect()).status).toBe('not-running');
    expect(rm.mock.calls.map(([file]) => file)).toEqual([pidFile()]);
    expect(await exists(pidFile())).toBe(false);
  });

  it('a transcript the side cannot stat is unknown, never a running session with no transcript', async () => {
    await runningSession();
    await failOn('tail', (file) => file === transcript());
    expect((await detect()).status).toBe('unknown');
  });

  it('an absent transcript is a running session with none yet; a resumed one is found by its --resume id', async () => {
    await runningSession();
    await fs.rm(transcript());
    expect(await detect()).toMatchObject({ status: 'running', sessionId: SESSION, jsonlPath: null });
    proc.args.set(101, `claude --resume ${RESUMED}`);
    await writeFile(transcript(RESUMED), '{}\n');
    expect(await detect()).toMatchObject({ status: 'running', sessionId: RESUMED, jsonlPath: transcript(RESUMED) });
    await failOn('tail', (file) => file === transcript(RESUMED));
    expect((await detect()).status).toBe('unknown');
  });

  it('the process args name the session when no pid file does, even with a folder the side cannot list', async () => {
    await fs.mkdir(claudeDir(), { recursive: true });
    await writeFile(transcript(RESUMED), '{}\n');
    proc.children = [101];
    proc.args.set(101, `claude --resume ${RESUMED}`);
    proc.cwd = CWD;
    await failOn('list', (dir) => dir === sessionsDir());
    expect(await detect()).toMatchObject({ status: 'running', sessionId: RESUMED, jsonlPath: transcript(RESUMED), pid: 101 });
  });

  it('the args\' transcript the side cannot stat is unknown', async () => {
    await fs.mkdir(claudeDir(), { recursive: true });
    proc.children = [101];
    proc.args.set(101, `claude --resume ${RESUMED}`);
    proc.cwd = CWD;
    await failOn('tail', (file) => file === transcript(RESUMED));
    expect((await detect()).status).toBe('unknown');
  });
});

describe('the sessions-folder watches (watchSessionsDir)', () => {
  it('a folder the side cannot stat keeps its watch; only a folder that is not there loses it', async () => {
    await fs.mkdir(sessionsDir(), { recursive: true });
    const side = (await import('@/lib/agent-side')).agentSide();
    const closed: string[] = [];
    const watch = vi.spyOn(side, 'watch').mockImplementation((request) => ({ ready: Promise.resolve(), close: () => { closed.push(request.path); } }));
    vi.useFakeTimers();
    try {
      const { watchSessionsDir } = await import('@/lib/providers/claude/session-detection');
      const watcher = watchSessionsDir(100, () => {}, { skipInitial: true, baseline: { status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null } });
      await vi.waitFor(() => expect(watch.mock.calls.map(([request]) => request.path)).toEqual([sessionsDir()]));
      const stat = await failOn('stat', (file) => file === sessionsDir());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(closed).toEqual([]);
      stat.mockRestore();
      await fs.rm(sessionsDir(), { recursive: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(closed).toEqual([sessionsDir()]));
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the workspace homes\' watches (#188 r1 (2))', () => {
  it('a listing of the workspace homes that fails keeps their watches; a home that is gone loses its watch', async () => {
    const wsHome = path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-1', 'claude-home');
    const wsSessions = path.join(wsHome, 'sessions');
    await fs.mkdir(sessionsDir(), { recursive: true });
    await fs.mkdir(wsSessions, { recursive: true });
    const side = (await import('@/lib/agent-side')).agentSide();
    const closed: string[] = [];
    const watch = vi.spyOn(side, 'watch').mockImplementation((request) => ({ ready: Promise.resolve(), close: () => { closed.push(request.path); } }));
    vi.useFakeTimers();
    try {
      const { watchSessionsDir } = await import('@/lib/providers/claude/session-detection');
      const watcher = watchSessionsDir(100, () => {}, { skipInitial: true, baseline: { status: 'not-running', sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null } });
      await vi.waitFor(() => expect(watch.mock.calls.map(([request]) => request.path)).toEqual([sessionsDir(), wsSessions]));
      const refusedHome = await failOn('stat', (file) => file === wsHome);
      await vi.advanceTimersByTimeAsync(60_000);
      // the sync's reads are real: it has decided once it asked for the sessions folder of the home it could not list
      await vi.waitFor(() => expect(refusedHome.mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining([wsHome, wsSessions])));
      await Promise.all(refusedHome.mock.results.map((result) => Promise.resolve(result.value).catch(() => {})));
      expect(closed).toEqual([]);
      refusedHome.mockRestore();
      await fs.rm(wsHome, { recursive: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(closed).toEqual([wsSessions]));
      watcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the session scan (providers/session-scan)', () => {
  it('a provider that is unknown leaves the pane unknown, never not running; a running one still wins', async () => {
    const info = (status: ISessionInfo['status']): ISessionInfo => ({ status, sessionId: null, jsonlPath: null, pid: null, startedAt: null, cwd: null });
    const providers = [{ detectActiveSession: vi.fn(async () => info('unknown')) }, { detectActiveSession: vi.fn(async () => info('not-running')) }];
    vi.doMock('@/lib/providers/registry', () => ({ listProviders: () => providers }));
    const { detectAnyActiveSession } = await import('@/lib/providers/session-scan');
    expect((await detectAnyActiveSession(100)).info.status).toBe('unknown');
    providers[1].detectActiveSession.mockResolvedValue({ ...info('running'), sessionId: SESSION });
    expect(await detectAnyActiveSession(100)).toMatchObject({ provider: providers[1], info: { status: 'running' } });
    providers[0].detectActiveSession.mockResolvedValue(info('not-installed'));
    providers[1].detectActiveSession.mockResolvedValue(info('not-installed'));
    expect((await detectAnyActiveSession(100)).info.status).toBe('not-installed');
    vi.doUnmock('@/lib/providers/registry');
  });
});

describe('the session-key resolver and the history route', () => {
  const claudeKey = `claude:global:${SESSION}`;
  const resolve = async (key = claudeKey) => (await import('@/lib/session-resolver')).resolveSessionKey(key);
  const history = async (sessionKey: string) => {
    const { default: handler } = await import('@/pages/api/timeline/history');
    const sent: { code: number; body: unknown } = { code: 0, body: null };
    const res = {
      status: (code: number) => { sent.code = code; return res; },
      json: (body: unknown) => { sent.body = body; return res; },
      setHeader: () => res,
    } as unknown as NextApiResponse;
    await handler({ method: 'GET', query: { sessionKey } } as unknown as NextApiRequest, res);
    return sent;
  };

  it('finds a claude transcript through the agent side; an absent store or session is not found', async () => {
    expect(await resolve()).toEqual({ ok: false, error: 'session-not-found' });
    await writeFile(transcript(), '{}\n');
    const stat = vi.spyOn(await sideFiles(), 'stat');
    expect(await resolve()).toMatchObject({ ok: true, session: { jsonlPath: transcript() } });
    expect(stat.mock.calls.map(([file]) => file)).toContain(transcript());
  });

  it('a folder named like the transcript is not the transcript', async () => {
    await fs.mkdir(transcript(), { recursive: true });
    expect(await resolve()).toEqual({ ok: false, error: 'session-not-found' });
  });

  it('a store listing or a stat the side cannot make is unreadable, never not found', async () => {
    await writeFile(transcript(), '{}\n');
    const list = await failOn('list', (dir) => dir === path.join(claudeDir(), 'projects'));
    expect(await resolve()).toEqual({ ok: false, error: 'session-unreadable', code: 'EACCES' });
    list.mockRestore();
    await failOn('stat', (file) => file === transcript(), 'EIO');
    expect(await resolve()).toEqual({ ok: false, error: 'session-unreadable', code: 'EIO' });
  });

  it('a grok store the side cannot list is unreadable too', async () => {
    await fs.mkdir(path.join(mockHome.value, '.grok', 'sessions'), { recursive: true });
    await failOn('list', (dir) => dir.startsWith(path.join(mockHome.value, '.grok')));
    expect(await resolve('grok:global:0190a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b')).toMatchObject({ ok: false, error: 'session-unreadable' });
  });

  it('a codex store the side cannot list is unreadable too, and 503 from the history route; an absent one is not found', async () => {
    const key = 'codex:global:0190a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b';
    expect(await resolve(key)).toMatchObject({ ok: false, error: 'session-not-found' });
    await failOn('list', (dir) => dir.startsWith(path.join(mockHome.value, '.codex')));
    expect(await resolve(key)).toEqual({ ok: false, error: 'session-unreadable', code: 'EACCES' });
    expect(await history(key)).toEqual({ code: 503, body: { error: 'read-failed', code: 'EACCES' } });
  });

  it('the history route answers an unreadable lookup with the timeline read failure (503), never 404', async () => {
    await writeFile(transcript(), '{}\n');
    await failOn('list', (dir) => dir === path.join(claudeDir(), 'projects'));
    const { resolveErrorStatus } = await import('@/pages/api/timeline/history');
    expect(resolveErrorStatus('session-unreadable')).toBe(503);
    expect(await history(claudeKey)).toEqual({ code: 503, body: { error: 'read-failed', code: 'EACCES' } });
  });
});

describe('the session list (timeline/sessions-v2)', () => {
  const list = async () => (await import('@/pages/api/timeline/sessions-v2')).listSessionsV2({ workspaceId: null, limit: 50, offset: 0 });

  it('reads each claude transcript\'s last activity through the agent side; one gone since the listing drops out', async () => {
    await writeFile(transcript(), '{}\n');
    await writeFile(transcript(RESUMED), '{}\n');
    const tail = await failOn('tail', (file) => file === transcript(RESUMED), 'ENOENT');
    const page = await list();
    expect(page.total).toBe(1);
    expect(tail.mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining([transcript(), transcript(RESUMED)]));
  });

  it('a transcript, or a folder, the side cannot read rejects the list; the route answers 503 read-failed', async () => {
    await writeFile(transcript(), '{}\n');
    const tail = await failOn('tail', (file) => file === transcript());
    await expect(list()).rejects.toMatchObject({ name: 'TranscriptsUnreadableError', code: 'EACCES' });
    tail.mockRestore();
    await failOn('list', (dir) => dir === projectDir(), 'EIO');
    await expect(list()).rejects.toMatchObject({ code: 'EIO' });

    const { default: handler } = await import('@/pages/api/timeline/sessions-v2');
    const sent: { code: number; body: unknown } = { code: 0, body: null };
    const res = {
      status: (code: number) => { sent.code = code; return res; },
      json: (body: unknown) => { sent.body = body; return res; },
      setHeader: () => res,
    } as unknown as NextApiResponse;
    await handler({ method: 'GET', query: { workspaceId: 'global' } } as unknown as NextApiRequest, res);
    expect(sent).toEqual({ code: 503, body: { error: 'read-failed', code: 'EIO' } });
  });
});
