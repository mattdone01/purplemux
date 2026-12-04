import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkBeforeAgentSwitch } from '@/lib/agent-switch-check';

// #188 r1 (1), r2 (1): what the server could not read is a read failure (503), never "not running" and never "running
// with no session": a client that read either acted on a running session. The route and the three providers are the
// real ones here; only the `ps` and `pgrep` answers are the test's.

const mockHome = vi.hoisted(() => ({ value: '' }));
type TRead = string | { code?: number | string; stderr?: string };
const tmux = vi.hoisted(() => ({ presence: 'present', panePid: 100 as number | null, host: null as string | null }));
const proc = vi.hoisted(() => ({ children: new Map<number, unknown>(), args: new Map<number, unknown>(), alive: new Map<number, unknown>() }));

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/platform', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/platform')>()), isLinux: false }));
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tmux')>()),
  sessionPresence: vi.fn(async () => tmux.presence),
  getSessionPanePid: vi.fn(async () => tmux.panePid),
}));
vi.mock('@/lib/session-host', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/session-host')>()),
  sessionHostOf: vi.fn(async () => tmux.host),
}));
vi.mock('@/lib/child-process', async (importOriginal) => {
  const NONE = { code: 1, stderr: '' };
  const answer = (file: string, args: string[]): TRead => {
    if (file === 'pgrep') return (proc.children.get(Number(args[1])) ?? NONE) as TRead;
    if (file === 'ps' && args.includes('args=')) return (proc.args.get(Number(args[1])) ?? NONE) as TRead;
    if (file === 'ps') return (proc.alive.get(Number(args[1])) ?? NONE) as TRead;
    return { code: 'ENOENT' };
  };
  const run = async (file: string, args: string[]) => {
    const read = answer(file, args);
    if (typeof read === 'string') return { stdout: read, stderr: '' };
    throw Object.assign(new Error(file), { killed: false, stdout: '', stderr: '', ...read });
  };
  const execFile = (file: string, args: string[], _options: unknown, callback: (error: unknown, stdout: string, stderr: string) => void) => {
    run(file, args).then(({ stdout, stderr }) => callback(null, stdout, stderr), (error) => callback(error, '', error.stderr));
  };
  Object.defineProperty(execFile, promisify.custom, { value: run });
  return { ...(await importOriginal<typeof import('@/lib/child-process')>()), execFile };
});

const SESSION = '3f0c2b1e-7a44-4c1d-9e0f-1a2b3c4d5e6f';
const CWD = '/srv/project';
const UNREADABLE = { code: 1, stderr: 'ps: error while loading shared libraries' };
const READ_FAILURE = { status: 503, body: { error: 'read-failed', code: 'unreadable' } };
const NOT_RUNNING = { status: 200, body: { running: false, sessionId: null } };

const get = async () => {
  const answer = { status: 0, body: undefined as unknown };
  const res = {
    status: (code: number) => { answer.status = code; return res; },
    json: (body: unknown) => { answer.body = body; return res; },
    setHeader: () => res,
  } as unknown as NextApiResponse;
  const { default: handler } = await import('@/pages/api/check-agent');
  await handler({ method: 'GET', query: { session: 'pt-x' } } as unknown as NextApiRequest, res);
  return answer;
};

/** The pane (100) has the child 101, a live process with these arguments. */
const child = (args: unknown) => {
  proc.children.set(100, '101\n');
  proc.alive.set(101, '101');
  proc.args.set(101, args);
};
const transcript = () => path.join(mockHome.value, '.claude', 'projects', CWD.replace(/[^a-zA-Z0-9]/g, '-'), `${SESSION}.jsonl`);

beforeEach(async () => {
  vi.resetModules();
  Object.assign(tmux, { presence: 'present', panePid: 100, host: null });
  for (const reads of [proc.children, proc.args, proc.alive]) reads.clear();
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-check-agent-'));
  await fs.mkdir(path.join(mockHome.value, '.claude', 'sessions'), { recursive: true });
  await fs.writeFile(
    path.join(mockHome.value, '.claude', 'sessions', '101.json'),
    JSON.stringify({ pid: 101, sessionId: SESSION, cwd: CWD, startedAt: 5 }),
  );
  await fs.mkdir(path.dirname(transcript()), { recursive: true });
  await fs.writeFile(transcript(), '{}\n');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('GET /api/check-agent with the real providers', () => {
  it('answers the session of a running claude', async () => {
    child('claude --dangerously-skip-permissions\n');
    expect(await get()).toMatchObject({
      status: 200, body: { running: true, sessionId: SESSION, resumable: true, providerPanelType: 'claude-code' },
    });
  });

  it('answers 503 for a live process whose arguments cannot be read, and the switch is refused', async () => {
    child(UNREADABLE);
    const answer = await get();
    expect(answer).toEqual(READ_FAILURE);
    const check = await checkBeforeAgentSwitch('pt-x', 'claude-code', async () => new Response(JSON.stringify(answer.body), { status: answer.status }));
    expect(check).toEqual({ kind: 'refused', reason: 'unknown' });
  });

  it('answers 503 when the process state is unknown too, and not running when the process is known to be gone', async () => {
    child(UNREADABLE);
    proc.alive.set(101, UNREADABLE);
    expect(await get()).toEqual(READ_FAILURE);
    proc.alive.delete(101);
    expect(await get()).toMatchObject(NOT_RUNNING);
  });

  it('answers the agent that is known to run when another process of the pane cannot be read', async () => {
    child('claude\n');
    proc.children.set(100, '99\n101\n');
    proc.alive.set(99, '99');
    proc.args.set(99, UNREADABLE);
    expect(await get()).toMatchObject({ status: 200, body: { running: true, sessionId: SESSION } });
  });

  it('answers the codex that is known to run when claude is unknown', async () => {
    child('codex\n');
    proc.children.set(100, '99\n101\n');
    proc.alive.set(99, '99');
    proc.args.set(99, UNREADABLE);
    expect(await get()).toMatchObject({ status: 200, body: { running: true, providerPanelType: 'codex-cli' } });
  });

  it('answers 503 for a running claude whose transcript cannot be read', async () => {
    child('claude\n');
    const { agentSide } = await import('@/lib/agent-side');
    const files = agentSide().files;
    const real = files.tail.bind(files);
    vi.spyOn(files, 'tail').mockImplementation((async (file: string, ...rest: unknown[]) => {
      if (file === transcript()) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (real as (...args: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as never);
    expect(await get()).toEqual(READ_FAILURE);
  });

  it('answers 503 when the children of a child cannot be listed: an agent may run among them', async () => {
    child('bash\n');
    proc.children.set(101, UNREADABLE);
    expect(await get()).toEqual(READ_FAILURE);
    proc.children.delete(101);
    expect(await get()).toMatchObject(NOT_RUNNING);
  });

  /** The agent side's `op` fails with EIO for every path under `root`. */
  const failUnder = async (op: 'list' | 'tail', root: string) => {
    const { agentSide } = await import('@/lib/agent-side');
    const files = agentSide().files;
    const real = (files[op] as (...args: unknown[]) => Promise<unknown>).bind(files);
    return vi.spyOn(files, op).mockImplementation((async (file: string, ...rest: unknown[]) => {
      if (file.startsWith(root)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return real(file, ...rest);
    }) as never);
  };

  it.each([
    { name: 'codex', panelType: 'codex-cli' as const, args: `codex resume ${SESSION}\n`, store: '.codex' },
    { name: 'grok', panelType: 'grok-cli' as const, args: `grok --resume ${SESSION}\n`, store: '.grok' },
  ])('answers 503 with the code for a resumed $name whose transcript cannot be read, and the switch is refused', async ({ panelType, args, store }) => {
    // No ~/.claude session names the pid here, so only this agent can answer.
    await fs.rm(path.join(mockHome.value, '.claude', 'sessions', '101.json'));
    await fs.mkdir(path.join(mockHome.value, store, 'sessions'), { recursive: true });
    child(args);
    expect(await get()).toMatchObject({ status: 200, body: { running: true, sessionId: SESSION, providerPanelType: panelType } });
    await failUnder('list', path.join(mockHome.value, store, 'sessions'));
    const answer = await get();
    expect(answer).toEqual({ status: 503, body: { error: 'read-failed', code: 'EIO' } });
    const check = await checkBeforeAgentSwitch('pt-x', panelType, async () => new Response(JSON.stringify(answer.body), { status: answer.status }));
    expect(check).toEqual({ kind: 'refused', reason: 'unknown' });
  });

  it('answers 503 when tmux did not say whether the session is there, and not running when it is absent', async () => {
    child('claude\n');
    tmux.presence = 'unknown';
    expect(await get()).toEqual(READ_FAILURE);
    tmux.presence = 'absent';
    expect(await get()).toMatchObject(NOT_RUNNING);
  });

  it('answers 503 when the pane pid of a session on this host cannot be read; a remote session has none here', async () => {
    tmux.panePid = null;
    expect(await get()).toEqual(READ_FAILURE);
    tmux.host = 'host-b';
    expect(await get()).toMatchObject(NOT_RUNNING);
  });

  it('answers not running for a shell with no child, and 503 when its children cannot be listed', async () => {
    expect(await get()).toMatchObject(NOT_RUNNING);
    proc.children.set(100, UNREADABLE);
    expect(await get()).toEqual(READ_FAILURE);
    child('vim notes\n');
    expect(await get()).toMatchObject(NOT_RUNNING);
  });
});
