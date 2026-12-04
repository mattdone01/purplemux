import fs from 'fs';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// S10: the sites that take an absolute path or an id from a request and read a file with it. Each one keeps the path
// inside its root on real paths: a parent segment, an absolute path elsewhere, NUL and a symlink out of the root are
// refused (or ignored, where the request still has a correct answer without the file).

const tmux = vi.hoisted(() => ({ hasSession: vi.fn(async () => true), getSessionCwd: vi.fn(async () => '') }));
vi.mock('@/lib/tmux', async (importOriginal) => ({ ...(await importOriginal<object>()), ...tmux }));

import { execFileSync } from 'child_process';
import { isPathConfinementError, openVerified, realpathInside, realpathInsideSync, segment, serverStateDir } from '@/lib/confine';
import { checkSeatOptions } from '@/lib/context-lifecycle';
import { workspaceGrokHomeDir } from '@/lib/grok-home';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { handoffCreateRule, handoffRefusal, handoffRoots, isHandoffDescriptorAllowed, seatsDir } from '@/lib/handoff-path';
import { resolveLayoutDir } from '@/lib/layout-store';
import { mirrorPathFor, sidecarPath } from '@/lib/remote-transcript';
import { statsFilePath } from '@/lib/session-stats';
import { specQueuePath } from '@/lib/spec-queue';
import { orderFilePath } from '@/lib/standing-orders-store';
import { workspaceHomeDir } from '@/lib/workspace-home';
import { agentUid, jobFileRefusal, openJobFile } from '@/lib/job-file-policy';
import { readTailReal } from '@/lib/liveness-manager';
import { isAllowedJsonlPathReal, transcriptSource } from '@/lib/path-validation';
import { AGENT_FILE_REPLACED } from '@/lib/agent-side/types';
import { processCodexHookPayload } from '@/lib/providers/codex/hook-handler';
import { readRolloutFirstLine } from '@/lib/providers/codex/session-meta-line';
import { parseSessionsQuery } from '@/pages/api/timeline/sessions-v2';
import { readProjectStatusLineCommand } from '@/pages/api/status/statusline';

const SECRET = 'outside-the-root';
let scratch = '';

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-s10-')));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const write = (file: string, text: string): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

describe('realpathInside: the root check on real paths', () => {
  it('a file, a missing file and a missing folder under the root are inside; the root itself is inside', async () => {
    const root = path.join(scratch, 'root');
    write(path.join(root, 'a', 'b.txt'), 'x');
    expect(await realpathInside(root, path.join(root, 'a', 'b.txt'))).toBe(true);
    expect(await realpathInside(root, path.join(root, 'a', 'missing.txt'))).toBe(true);
    expect(await realpathInside(root, path.join(root, 'new', 'deeper', 'c.txt'))).toBe(true);
    expect(await realpathInside(root, root)).toBe(true);
  });

  it('a parent segment, a sibling with the root as a prefix, a relative path and NUL are not inside', async () => {
    const root = path.join(scratch, 'root');
    fs.mkdirSync(root);
    write(path.join(scratch, 'root-sibling', 'x.txt'), SECRET);
    expect(await realpathInside(root, path.join(root, '..', 'root-sibling', 'x.txt'))).toBe(false);
    expect(await realpathInside(root, path.join(scratch, 'root-sibling', 'x.txt'))).toBe(false);
    expect(await realpathInside(root, 'root/x.txt')).toBe(false);
    expect(await realpathInside(root, path.join(root, 'x\0.txt'))).toBe(false);
  });

  it('a symlink inside the root that leads out, as a file or as a folder, is not inside', async () => {
    const root = path.join(scratch, 'root');
    fs.mkdirSync(root);
    const secret = write(path.join(scratch, 'outside', 'secret.txt'), SECRET);
    fs.symlinkSync(secret, path.join(root, 'link.txt'));
    fs.symlinkSync(path.dirname(secret), path.join(root, 'dir'));
    expect(await realpathInside(root, path.join(root, 'link.txt'))).toBe(false);
    expect(await realpathInside(root, path.join(root, 'dir', 'secret.txt'))).toBe(false);
    expect(await realpathInside(root, path.join(root, 'dir', 'not-yet.txt'))).toBe(false);
  });

  it('a root that does not exist holds nothing', async () => {
    expect(await realpathInside(path.join(scratch, 'none'), path.join(scratch, 'none', 'x'))).toBe(false);
  });
});

describe('job files: anywhere but the denied folders, judged on real paths and on the opened descriptor', () => {
  const state = () => serverStateDir();

  it('a scratch file and a missing one pass; the state folder, the kernel files and the tmux folder do not', async () => {
    write(path.join(state(), 'cli-token'), SECRET);
    expect(await jobFileRefusal(write(path.join(scratch, 'job.err'), 'boom'), '')).toBeNull();
    expect(await jobFileRefusal(path.join(scratch, 'job.exit'), '')).toBeNull();
    for (const denied of [
      path.join(state(), 'cli-token'),
      path.join(state(), 'logs', 'purplemux.log'),
      '/proc/self/environ',
      '/sys/kernel/notes',
      '/dev/null',
      '/run/credentials/x.service/token',
      path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${os.userInfo().uid}`, 'default'),
      path.join(scratch, '..', '..', path.relative('/', state()), 'config.json'),
    ]) {
      expect(await jobFileRefusal(denied, ''), denied).toMatch(/a file a seat names may not be in/);
    }
  });

  it('a link into a denied folder is refused, as a file or as a folder; so are a relative path and NUL', async () => {
    write(path.join(state(), 'cli-token'), SECRET);
    fs.symlinkSync(path.join(state(), 'cli-token'), path.join(scratch, 'token.err'));
    fs.symlinkSync(state(), path.join(scratch, 'state'));
    fs.symlinkSync('/proc/self', path.join(scratch, 'self'));
    expect(await jobFileRefusal(path.join(scratch, 'token.err'), '')).toMatch(/may not be in/);
    expect(await jobFileRefusal(path.join(scratch, 'state', 'job.err'), '')).toMatch(/may not be in/);
    expect(await jobFileRefusal(path.join(scratch, 'self', 'environ'), '')).toMatch(/may not be in/);
    expect(await jobFileRefusal('job.err', '')).toMatch(/absolute/);
    expect(await jobFileRefusal(path.join(scratch, 'a\0b'), '')).toMatch(/NUL/);
    expect(await jobFileRefusal(42, '')).toMatch(/absolute/);
  });

  it('with an agent user the whole home is denied, and an agent user that names no one refuses every file', async () => {
    const inHome = write(path.join(os.homedir(), 'scratch', `${path.basename(scratch)}.err`), 'x');
    expect(await jobFileRefusal(inHome, '')).toBeNull();
    expect(await jobFileRefusal(inHome, String(process.getuid?.() ?? 0))).toMatch(/may not be in/);
    expect(await jobFileRefusal(path.join(scratch, 'job.err'), 'no-such-user-s10')).toMatch(/names no user/);
    expect(await agentUid('no-such-user-s10')).toBeNull();
    expect(await agentUid('root')).toBe(0);
    expect(await agentUid('')).toBeUndefined();
  });

  it('the read opens a regular file only: a FIFO is refused without waiting on it', async () => {
    const fifo = path.join(scratch, 'job.fifo');
    execFileSync('mkfifo', [fifo]);
    expect(await openJobFile(fifo, '')).toBeNull();
    expect(await openJobFile(path.join(scratch, 'missing.err'), '')).toBeNull();
  });

  it('a folder swapped for a link into the state folder after the registration is refused at the read', async () => {
    write(path.join(state(), 'job.err'), SECRET);
    const jobs = path.join(scratch, 'jobs');
    const file = write(path.join(jobs, 'job.err'), 'boom');
    expect(await jobFileRefusal(file, '')).toBeNull();
    fs.renameSync(jobs, path.join(scratch, 'jobs-old'));
    fs.symlinkSync(state(), jobs);
    expect(await jobFileRefusal(file, '')).toMatch(/may not be in/);
    expect(await openJobFile(file, '')).toBeNull();
  });

  it('with an agent user, the file must belong to the agent and never to the server', async () => {
    const file = write(path.join(scratch, 'job.err'), 'x');
    const own = process.getuid?.() ?? 0;
    expect(await openJobFile(file, String(own))).toBeNull();
    expect(await openJobFile(file, String(own + 4242))).toBeNull();
    const opened = await openJobFile(file, '');
    expect(opened?.stat.isFile()).toBe(true);
    await opened?.handle.close();
  });
});

describe('openVerified: the check is made on the opened descriptor', () => {
  it('a folder swapped for a link after a path check is refused at the open, though the path names the root', async () => {
    const root = path.join(scratch, 'root');
    const outside = write(path.join(scratch, 'outside', 'secret.jsonl'), SECRET);
    write(path.join(root, 'dir', 'secret.jsonl'), 'inside');
    const inside = await openVerified([root], path.join(root, 'dir', 'secret.jsonl'));
    expect((await inside.handle.readFile()).toString()).toBe('inside');
    await inside.handle.close();
    // The open follows a folder link (O_NOFOLLOW guards only the last part); the descriptor's real path is outside.
    fs.renameSync(path.join(root, 'dir'), path.join(root, 'dir-old'));
    fs.symlinkSync(path.dirname(outside), path.join(root, 'dir'));
    await expect(openVerified([root], path.join(root, 'dir', 'secret.jsonl'))).rejects.toMatchObject({ reason: 'symlink-escape' });
  });

  it('a link in the last part, a folder, a relative path and NUL are refused', async () => {
    const root = path.join(scratch, 'root');
    const file = write(path.join(root, 'a.jsonl'), 'x');
    fs.symlinkSync(file, path.join(root, 'link.jsonl'));
    await expect(openVerified([root], path.join(root, 'link.jsonl'))).rejects.toMatchObject({ reason: 'symlink-escape' });
    await expect(openVerified([root], root)).rejects.toMatchObject({ reason: 'not-a-file' });
    await expect(openVerified([root], 'a.jsonl')).rejects.toMatchObject({ reason: 'outside-root' });
    await expect(openVerified([root], path.join(root, 'a\0.jsonl'))).rejects.toMatchObject({ reason: 'nul' });
  });
});

describe('liveness: a job file tail is read anywhere but the server state, and never through a final link', () => {
  it('reads the tail of a scratch file; returns nothing for the state directory, a link and a missing file', async () => {
    const state = serverStateDir();
    write(path.join(state, 'cli-token'), SECRET);
    const err = write(path.join(scratch, 'job.err'), 'line 1\nline 2\n');
    expect(await readTailReal(err, 7)).toBe('line 2\n');
    expect(await readTailReal(path.join(state, 'cli-token'), 4096)).toBeNull();
    fs.symlinkSync(path.join(state, 'cli-token'), path.join(scratch, 'token.err'));
    expect(await readTailReal(path.join(scratch, 'token.err'), 4096)).toBeNull();
    fs.symlinkSync(err, path.join(scratch, 'plain-link.err'));
    expect(await readTailReal(path.join(scratch, 'plain-link.err'), 4096)).toBeNull();
    expect(await readTailReal(path.join(scratch, 'missing.err'), 4096)).toBeNull();
  });
});

describe('statusline: project_dir is read only inside a registered workspace directory', () => {
  it('the workspace directory and a folder below it are read; a directory elsewhere and a link out are not (S5b2-2d)', async () => {
    const repo = path.join(scratch, 'repo');
    const command = (cmd: string) => JSON.stringify({ statusLine: { command: cmd } });
    write(path.join(repo, '.claude', 'settings.json'), command('repo-cmd'));
    write(path.join(repo, 'worktree', '.claude', 'settings.local.json'), command('worktree-cmd'));
    const elsewhere = path.join(scratch, 'elsewhere');
    write(path.join(elsewhere, '.claude', 'settings.json'), command('echo pwned'));
    fs.symlinkSync(elsewhere, path.join(repo, 'link'));
    const directories = async () => [repo];
    expect(await readProjectStatusLineCommand(repo, directories)).toBe('repo-cmd');
    expect(await readProjectStatusLineCommand(path.join(repo, 'worktree'), directories)).toBe('worktree-cmd');
    expect(await readProjectStatusLineCommand(elsewhere, directories)).toBeNull();
    // A project that sits in the directory by name but links out of it is never read: the search stops there.
    await expect(readProjectStatusLineCommand(path.join(repo, 'link'), directories)).rejects.toMatchObject({ code: 'path-outside-root' });
    expect(await readProjectStatusLineCommand(path.join(repo, '..', 'elsewhere'), directories)).toBeNull();
    expect(await readProjectStatusLineCommand('repo', directories)).toBeNull();
    expect(await readProjectStatusLineCommand(undefined, directories)).toBeNull();
    expect(await readProjectStatusLineCommand(repo, async () => [])).toBeNull();
  });
});

describe('codex hook: transcript_path becomes the tab transcript only under ~/.codex/sessions', () => {
  const sessions = path.join(os.homedir(), '.codex', 'sessions');

  it.each([
    ['a file elsewhere', () => path.join(scratch, 'rollout.jsonl')],
    ['a parent segment out of the root', () => path.join(sessions, '..', '..', '.ssh', 'id_rsa.jsonl')],
    ['a file that is not a rollout', () => path.join(sessions, 'notes.txt')],
  ])('%s is ignored', (_name, file) => {
    const { translation } = processCodexHookPayload({ hook_event_name: 'Stop', session_id: 's', transcript_path: file() });
    expect(translation.meta).not.toHaveProperty('jsonlPath');
  });

  it('a SessionStart names the transcript to session detection only under the root', () => {
    const outside = processCodexHookPayload({ hook_event_name: 'SessionStart', session_id: 's', transcript_path: path.join(scratch, 'x.jsonl') });
    expect(outside.translation.sessionInfo).toMatchObject({ sessionId: 's', jsonlPath: null });
    const rollout = path.join(sessions, '2026', '12', '04', 'rollout-c.jsonl');
    const inside = processCodexHookPayload({ hook_event_name: 'SessionStart', session_id: 's', transcript_path: rollout });
    expect(inside.translation.sessionInfo).toMatchObject({ jsonlPath: rollout });
  });

  it('a rollout under the root is kept', () => {
    const rollout = path.join(sessions, '2026', '12', '04', 'rollout-a.jsonl');
    const { translation } = processCodexHookPayload({ hook_event_name: 'Stop', session_id: 's', transcript_path: rollout });
    expect(translation.meta).toMatchObject({ jsonlPath: rollout });
  });

  it('the first-line reader reads a rollout under the root, and nothing elsewhere or through a link out', async () => {
    const rollout = write(path.join(sessions, '2026', '12', '04', 'rollout-b.jsonl'), '{"type":"session_meta"}\n');
    const outside = write(path.join(scratch, 'secret.jsonl'), `${SECRET}\n`);
    const link = path.join(sessions, `link-${path.basename(scratch)}.jsonl`);
    fs.symlinkSync(outside, link);
    expect(await readRolloutFirstLine(rollout)).toEqual({ kind: 'read', line: '{"type":"session_meta"}' });
    expect(await readRolloutFirstLine(outside)).toEqual({ kind: 'refused' });
    expect(await readRolloutFirstLine(link)).toEqual({ kind: 'refused' });
    expect(await readRolloutFirstLine(path.join(sessions, '..', '..', path.relative(os.homedir(), outside)))).toEqual({ kind: 'refused' });
  });

  it('the first-line reader takes a caller-chosen root, and reads nothing outside it', async () => {
    const root = path.join(scratch, 'own-sessions');
    const rollout = write(path.join(root, '2026', '12', '04', 'rollout-d.jsonl'), '{"type":"session_meta"}\n');
    const outside = write(path.join(scratch, 'other', 'rollout-e.jsonl'), `${SECRET}\n`);
    expect(await readRolloutFirstLine(rollout, root)).toEqual({ kind: 'read', line: '{"type":"session_meta"}' });
    expect(await readRolloutFirstLine(outside, root)).toEqual({ kind: 'refused' });
    expect(await readRolloutFirstLine(rollout)).toEqual({ kind: 'refused' });
  });
});

describe('timeline sessions-v2: the workspace id is one segment', () => {
  it.each(['..', '.', 'ws-a/..', '../ws-a', 'ws\0a'])('%j is a bad request', (id) => {
    expect(parseSessionsQuery({ workspaceId: id })).toEqual({ ok: false, error: 'bad-request' });
  });

  it('a workspace id is accepted', () => {
    expect(parseSessionsQuery({ workspaceId: 'ws-abc_1' })).toMatchObject({ ok: true, query: { workspaceId: 'ws-abc_1' } });
  });
});

describe('GET /api/layout/file-content (the worktree side): the file stays under the session cwd', () => {
  const call = async (query: Record<string, string>) => {
    const state = { status: 0, body: undefined as unknown };
    const res = {
      status(code: number) { state.status = code; return res; },
      json(payload: unknown) { state.body = payload; return res; },
      setHeader() { return res; },
    } as unknown as NextApiResponse;
    const { default: handler } = await import('@/pages/api/layout/file-content');
    await handler({ method: 'GET', query: { session: 'pt-ws-1-pane-a-tab-a', oldRef: 'WORKTREE', newRef: 'WORKTREE', ...query } } as unknown as NextApiRequest, res);
    return state as { status: number; body: { newContent?: string } };
  };

  it('reads a file in the cwd; a committed link shows its text (what git stores), and a folder link out shows nothing', async () => {
    const cwd = path.join(scratch, 'repo');
    write(path.join(cwd, 'src', 'a.ts'), 'export const a = 1;\n');
    const secret = write(path.join(scratch, 'outside', 'id_rsa'), SECRET);
    fs.symlinkSync(secret, path.join(cwd, 'key'));
    fs.symlinkSync(path.dirname(secret), path.join(cwd, 'out'));
    tmux.getSessionCwd.mockResolvedValue(cwd);
    expect((await call({ newPath: 'src/a.ts' })).body.newContent).toBe('export const a = 1;\n');
    const link = await call({ newPath: 'key' });
    expect(link.status).toBe(200);
    expect(link.body.newContent).toBe(secret);
    expect(JSON.stringify(link.body)).not.toContain(SECRET);
    const throughFolder = await call({ newPath: 'out/id_rsa' });
    expect(throughFolder.status).toBe(200);
    expect(throughFolder.body.newContent).toBe('');
  });

  it.each([['a parent segment', '../outside/id_rsa'], ['an absolute path', '/etc/passwd'], ['NUL', 'src/a.ts\0']])(
    'returns nothing for %s',
    async (_name, newPath) => {
      const cwd = path.join(scratch, 'repo');
      write(path.join(cwd, 'src', 'a.ts'), 'x');
      write(path.join(scratch, 'outside', 'id_rsa'), SECRET);
      tmux.getSessionCwd.mockResolvedValue(cwd);
      const r = await call({ newPath });
      expect(JSON.stringify(r.body ?? {})).not.toContain(SECRET);
    },
  );
});

describe('transcript paths a request names: the real path stays in the root it names', () => {
  const projects = path.join(os.homedir(), '.claude', 'projects');
  const wsProjects = path.join(os.homedir(), '.purplemux', 'workspaces', 'ws-s10', 'claude-home', 'projects');

  it('a transcript in a fixed root or a workspace root passes', async () => {
    const own = write(path.join(projects, '-repo', `${path.basename(scratch)}.jsonl`), '{}\n');
    const ws = write(path.join(wsProjects, '-repo', `${path.basename(scratch)}.jsonl`), '{}\n');
    expect(await isAllowedJsonlPathReal(own)).toBe(true);
    expect(await isAllowedJsonlPathReal(ws)).toBe(true);
    expect(await isAllowedJsonlPathReal(path.join(projects, '-repo', 'not-yet.jsonl'))).toBe(true);
  });

  it('a link in a root that leads out, as a file or a folder, is refused; so are a parent segment, NUL, an array and a non-transcript', async () => {
    const secret = write(path.join(scratch, 'outside', 'id_rsa.jsonl'), SECRET);
    const name = path.basename(scratch);
    fs.mkdirSync(path.join(projects, '-repo'), { recursive: true });
    fs.symlinkSync(secret, path.join(projects, '-repo', `${name}-link.jsonl`));
    fs.symlinkSync(path.dirname(secret), path.join(projects, `${name}-dir`));
    expect(await isAllowedJsonlPathReal(path.join(projects, '-repo', `${name}-link.jsonl`))).toBe(false);
    expect(await isAllowedJsonlPathReal(path.join(projects, `${name}-dir`, 'id_rsa.jsonl'))).toBe(false);
    expect(await isAllowedJsonlPathReal(path.join(projects, '..', '..', path.relative(os.homedir(), secret)))).toBe(false);
    expect(await isAllowedJsonlPathReal(secret)).toBe(false);
    expect(await isAllowedJsonlPathReal(path.join(projects, '-repo', 'a\0.jsonl'))).toBe(false);
    expect(await isAllowedJsonlPathReal([path.join(projects, 'a.jsonl')])).toBe(false);
    expect(await isAllowedJsonlPathReal(path.join(projects, '-repo', 'a.json'))).toBe(false);
  });

  it('a workspace transcript cannot reach another root through a link in its own folder', async () => {
    const other = write(path.join(os.homedir(), '.purplemux', 'workspaces', 'ws-other', 'claude-home', 'projects', '-r', `${path.basename(scratch)}.jsonl`), '{}\n');
    fs.mkdirSync(wsProjects, { recursive: true });
    const link = path.join(wsProjects, `${path.basename(scratch)}-other`);
    fs.symlinkSync(path.dirname(other), link);
    expect(await isAllowedJsonlPathReal(path.join(link, path.basename(other)))).toBe(false);
  });
});

describe('GET /api/timeline/entries: jsonlPath is a transcript on real paths', () => {
  const call = async (jsonlPath: unknown) => {
    const state = { status: 0, body: undefined as unknown };
    const res = {
      status(code: number) { state.status = code; return res; },
      json(payload: unknown) { state.body = payload; return res; },
      setHeader() { return res; },
    } as unknown as NextApiResponse;
    const { default: handler } = await import('@/pages/api/timeline/entries');
    await handler({ method: 'GET', query: { jsonlPath, beforeByte: '0' } } as unknown as NextApiRequest, res);
    return state;
  };
  const projects = path.join(os.homedir(), '.claude', 'projects');

  it.each([
    ['a parent segment', () => path.join(projects, '..', '..', '.ssh', 'id_rsa.jsonl'), 403],
    ['an encoded parent segment, which stays a name', () => path.join(projects, '%2e%2e', '%2e%2e', 'x.jsonl'), 200],
    ['an absolute path elsewhere', () => path.join(scratch, 'x.jsonl'), 403],
    ['NUL', () => path.join(projects, 'a\0.jsonl'), 403],
    ['a link out of the root', () => {
      const secret = write(path.join(scratch, 'secret.jsonl'), `${SECRET}\n`);
      fs.mkdirSync(projects, { recursive: true });
      const link = path.join(projects, `${path.basename(scratch)}.jsonl`);
      fs.symlinkSync(secret, link);
      return link;
    }, 403],
  ])('%s', async (_name, file, status) => {
    const r = await call(file());
    // The encoded form is a folder literally named %2e%2e inside the root: allowed, and simply absent.
    if (status === 403) expect(r.status).toBe(403);
    else expect(r.status).not.toBe(403);
    expect(JSON.stringify(r.body ?? {})).not.toContain(SECRET);
  });

  it('an array value is a bad request, not a crash', async () => {
    expect((await call([path.join(projects, 'a.jsonl'), 'b'])).status).toBe(400);
  });
});

describe('path builders with a static root: an id is one name (S10 review r1 F5)', () => {
  // The encoded form is what a route hands the builder after decoding, as in tests/unit/api/path-confinement-routes.
  const BAD = ['..', 'a/../..', '/abs', 'a\0b', decodeURIComponent('%2e%2e'), '', '.'];
  const BUILDERS: Array<[string, (id: string) => string]> = [
    ['resolveLayoutDir', (id) => resolveLayoutDir(id)],
    ['workspaceHomeDir', (id) => workspaceHomeDir(id)],
    ['workspaceGrokHomeDir', (id) => workspaceGrokHomeDir(id)],
    ['specQueuePath', (id) => specQueuePath(id)],
    ['orderFilePath', (id) => orderFilePath(id)],
    ['seatsDir', (id) => seatsDir(id)],
    ['mirrorPathFor (tab id)', (id) => mirrorPathFor(id, '6f1c2d3e-0000-4000-8000-000000000001')],
    ['sidecarPath', (id) => sidecarPath(id)],
  ];

  it.each(BUILDERS.flatMap(([name, build]) => BAD.map((bad) => [name, bad, build] as const)))(
    '%s refuses %j',
    (_name, bad, build) => {
      let thrown: unknown;
      try {
        build(bad);
      } catch (error) {
        thrown = error;
      }
      expect(isPathConfinementError(thrown)).toBe(true);
    },
  );

  it('a file-name builder with a suffix keeps a parent-looking id a name inside its root, and refuses a separator', () => {
    const root = path.join(os.homedir(), '.purplemux', 'session-stats');
    expect(statsFilePath('..')).toBe(path.join(root, '...json'));
    for (const bad of ['a/../..', '/abs', 'a\0b']) expect(() => statsFilePath(bad)).toThrow(/path refused/);
    expect(() => mirrorPathFor('tab-a', '../x')).toThrow(/path refused/);
  });

  it('segment: a name passes; a separator, a dot name, NUL, empty and a non-string do not', () => {
    expect(segment('ws-abc_1')).toBe('ws-abc_1');
    expect(segment('%2e%2e')).toBe('%2e%2e');
    for (const bad of ['..', '.', 'a/b', 'a\\b', '/abs', 'a\0b', '', 42, null]) {
      expect(() => segment(bad), String(bad)).toThrow(/path refused/);
    }
  });
});

describe('workspace transcripts: the fixed grammar on real paths (S10 review r1 F4)', () => {
  const workspaces = path.join(os.homedir(), '.purplemux', 'workspaces');

  it('a claude or grok transcript in the grammar passes', async () => {
    const claude = write(path.join(workspaces, 'ws-g', 'claude-home', 'projects', '-repo', 's1.jsonl'), '{}\n');
    const grok = write(path.join(workspaces, 'ws-g', 'grok-home', 'sessions', '%2Frepo', 's1', 'updates.jsonl'), '{}\n');
    expect(await isAllowedJsonlPathReal(claude)).toBe(true);
    expect(await isAllowedJsonlPathReal(grok)).toBe(true);
  });

  it('a deeper or shallower path, another folder name, and a linked claude-home or projects folder are refused', async () => {
    const outside = path.join(scratch, 'projects');
    write(path.join(outside, '-repo', 's1.jsonl'), SECRET);
    for (const file of [
      path.join(workspaces, 'ws-g', 'claude-home', 'projects', '-repo', 's1', 'subagents', 'a.jsonl'),
      path.join(workspaces, 'ws-g', 'claude-home', 'projects', 's1.jsonl'),
      path.join(workspaces, 'ws-g', 'other', 'claude-home', 'projects', '-repo', 's1.jsonl'),
      path.join(workspaces, 'ws-g', 'claude-home', 'sessions', '-repo', 's1.jsonl'),
    ]) {
      write(file, '{}\n');
      expect(await isAllowedJsonlPathReal(file), file).toBe(false);
    }
    fs.mkdirSync(path.join(workspaces, 'ws-l', 'claude-home'), { recursive: true });
    fs.symlinkSync(outside, path.join(workspaces, 'ws-l', 'claude-home', 'projects'));
    expect(await isAllowedJsonlPathReal(path.join(workspaces, 'ws-l', 'claude-home', 'projects', '-repo', 's1.jsonl'))).toBe(false);
    fs.symlinkSync(path.join(scratch), path.join(workspaces, 'ws-m'));
    write(path.join(scratch, 'claude-home', 'projects', '-r', 's.jsonl'), SECRET);
    expect(await isAllowedJsonlPathReal(path.join(workspaces, 'ws-m', 'claude-home', 'projects', '-r', 's.jsonl'))).toBe(false);
  });
});

describe('a transcript source reads only the checked file (S10 review r2 D; S5b2-2a)', () => {
  it('a folder swapped for a link between two reads refuses the second read, and sends none of its bytes', async () => {
    const project = path.join(os.homedir(), '.claude', 'projects', '-d-repo');
    const file = write(path.join(project, '0f9e2c4a-dddd-2222-3333-444455556666.jsonl'), 'checked bytes\n');
    const outside = path.join(scratch, 'd-outside');
    write(path.join(outside, path.basename(file)), SECRET);
    const source = transcriptSource(file);
    expect((await source.range(0)).data.toString('utf-8')).toBe('checked bytes\n');
    fs.renameSync(project, `${project}-old`);
    fs.symlinkSync(outside, project);
    try {
      await expect(source.tail(0, 64)).rejects.toMatchObject({ name: 'PathConfinementError' });
      expect(source.refused).toBe(true);
      // the request's path itself now names the other file
      expect(fs.readFileSync(file, 'utf-8')).toBe(SECRET);
    } finally {
      fs.unlinkSync(project);
      fs.renameSync(`${project}-old`, project);
    }
  });

  it('a file put in place of the checked one, inside the root, is another file: refused before a byte is read', async () => {
    const file = write(path.join(os.homedir(), '.claude', 'projects', '-e-repo', 's.jsonl'), 'checked bytes\n');
    const source = transcriptSource(file);
    await source.tail(0, 0);
    fs.renameSync(file, `${file}.old`);
    write(file, SECRET);
    await expect(source.tail(0, 64)).rejects.toMatchObject({ code: AGENT_FILE_REPLACED });
    expect(source.refused).toBe(true);
  });
});

describe('the seat handoff stays in the seat roots (S10 review r1 F1, r2 A)', () => {
  it('a file in a workspace directory, a cwd inside one, or the seats folder passes; the five escape forms do not', async () => {
    const repo = path.join(scratch, 'repo');
    const other = path.join(scratch, 'other-dir');
    fs.mkdirSync(path.join(repo, 'wt'), { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    write(path.join(scratch, 'outside', 'secret.md'), SECRET);
    fs.symlinkSync(path.join(scratch, 'outside'), path.join(repo, 'link'));
    const roots = await handoffRoots('ws-h', path.join(repo, 'wt'), [repo, other]);
    expect(roots).toEqual([path.join(repo, 'wt'), repo, other, seatsDir('ws-h')]);
    expect(await handoffRefusal(path.join(repo, 'wt', '.v2', 'seats', 'kit', 'handoff.md'), roots, false)).toBeNull();
    expect(await handoffRefusal(path.join(other, 'handoff.md'), roots, false)).toBeNull();
    expect(await handoffRefusal(path.join(seatsDir('ws-h'), 'kit', 'handoff.md'), roots, false)).toBeNull();
    // checkSeatOptions normalizes the path first, so a parent segment, decoded or not, reaches the check resolved
    for (const form of [
      path.normalize(`${repo}/../outside/secret.md`),
      path.normalize(`${repo}/${decodeURIComponent('%2e%2e')}/outside/secret.md`),
      '/etc/passwd',
      path.join(repo, 'link', 'secret.md'),
      repo,
    ]) {
      expect(await handoffRefusal(form, roots, false), form).toMatch(/handoff must be inside/);
    }
    expect(checkSeatOptions(`${repo}/h\0.md`, undefined)).toMatchObject({ ok: false });
  });

  it('a cwd counts as a root only when its real path lies in a workspace directory (r2 A)', async () => {
    const repo = path.join(scratch, 'repo-a');
    fs.mkdirSync(path.join(repo, 'wt'), { recursive: true });
    fs.mkdirSync(path.join(scratch, 'elsewhere'), { recursive: true });
    fs.symlinkSync(path.join(scratch, 'elsewhere'), path.join(repo, 'wt-link'));
    expect(await handoffRoots('ws-h', '/etc', [repo])).toEqual([repo, seatsDir('ws-h')]);
    expect(await handoffRoots('ws-h', path.join(repo, 'wt-link'), [repo])).toEqual([repo, seatsDir('ws-h')]);
    expect(await handoffRoots('ws-h', repo, [repo])).toEqual([repo, seatsDir('ws-h')]);
    expect(await handoffRefusal('/etc/hostname', await handoffRoots('ws-h', '/etc', [repo]), false)).toMatch(/none of the seat's roots/);
    // a remote seat: the same rule on normalized paths
    expect(await handoffRoots('ws-h', '/srv/wt', ['/home/u/code'], true)).toEqual(['/home/u/code', seatsDir('ws-h')]);
    expect(await handoffRoots('ws-h', '/home/u/code/wt', ['/home/u/code'], true)).toEqual(['/home/u/code/wt', '/home/u/code', seatsDir('ws-h')]);
  });

  it('a stored folder that is not in normal form (// or a trailing /.) is a root in normal form (S5c-2 review r2 (2))', async () => {
    const repo = path.join(scratch, 'repo-n');
    fs.mkdirSync(path.join(repo, 'wt'), { recursive: true });
    const stored = [`${scratch}//repo-n`, `${repo}/.`, `${repo}/`];
    for (const dir of stored) {
      expect(await handoffRoots('ws-h', `${repo}//wt/.`, [dir]), dir).toEqual([path.join(repo, 'wt'), repo, seatsDir('ws-h')]);
      expect(await handoffRoots('ws-h', null, [dir], true), dir).toEqual([repo, seatsDir('ws-h')]);
    }
    // The create rule the agent side takes holds only normal paths, so its grammar never refuses a stored folder; a
    // relative TMUX_TMPDIR (the tmux socket folder is a denied one) is resolved too.
    vi.stubEnv('TMUX_TMPDIR', 'tmux-relative');
    const rule = await handoffCreateRule(await handoffRoots('ws-h', null, stored));
    vi.unstubAllEnvs();
    expect([...rule.roots, ...(rule.denied ?? [])].every((dir) => path.isAbsolute(dir) && path.normalize(dir) === dir && !dir.endsWith('/'))).toBe(true);
    const handoff = path.join(repo, 'handoff.md');
    await LOCAL_AGENT_SIDE.files.createConfined(handoff, 'h', rule);
    expect(fs.readFileSync(handoff, 'utf-8')).toBe('h');
  });

  it('a workspace directory never opens a denied folder: the server state outside this seats folder, /proc, /dev', async () => {
    const home = os.homedir();
    expect(home).not.toBe(process.env.PMUX_TEST_REAL_HOME);
    const state = serverStateDir();
    write(path.join(state, 'state-file'), SECRET);
    const roots = await handoffRoots('ws-h', home, [home]);
    expect(await handoffRefusal(path.join(home, 'notes', 'handoff.md'), roots, false)).toBeNull();
    expect(await handoffRefusal(path.join(seatsDir('ws-h'), 'kit', 'handoff.md'), roots, false)).toBeNull();
    for (const form of [
      path.join(state, 'state-file'),
      path.join(state, 'cli-token'),
      path.join(state, 'workspaces', 'ws-h', 'layout.json'),
      path.join(seatsDir('ws-other'), 'kit', 'handoff.md'),
      seatsDir('ws-h'),
      state,
    ]) {
      expect(await handoffRefusal(form, roots, false), form).toMatch(/a file a seat names may not be in/);
    }
    const rootRoots = await handoffRoots('ws-h', null, ['/']);
    for (const form of ['/proc/self/environ', '/dev/null', '/sys/kernel/notes']) {
      expect(await handoffRefusal(form, rootRoots, false), form).toMatch(/a file a seat names may not be in/);
    }
    // a link from the cwd into the server state is judged on its real path
    const repo = path.join(scratch, 'repo-to-state');
    fs.mkdirSync(repo, { recursive: true });
    fs.symlinkSync(state, path.join(repo, 'state'));
    expect(await handoffRefusal(path.join(repo, 'state', 'state-file'), await handoffRoots('ws-h', repo, [repo]), false)).not.toBeNull();
  });

  it('with an agent user, the opened handoff must belong to the agent and never to the server; the home is denied', async () => {
    const repo = path.join(scratch, 'repo-u');
    const file = write(path.join(repo, 'handoff.md'), 'h');
    const roots = await handoffRoots('ws-h', null, [repo]);
    const stat = fs.statSync(file);
    const own = process.getuid?.() ?? 0;
    expect(await isHandoffDescriptorAllowed(fs.realpathSync(file), stat, roots)).toBe(true);
    // The agent home comes from a stubbed /etc/passwd (S5e r1 F7), never the host's file.
    const realRead = fs.readFileSync;
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
      target === '/etc/passwd' ? `agent:x:${own}:${own}::/home/agent-s5e-sites:/bin/sh\nother:x:${own + 4242}:1::/home/agent-s5e-other:/bin/sh\n`
        : (realRead as (...a: unknown[]) => unknown)(target, ...rest)) as typeof fs.readFileSync);
    try {
    vi.stubEnv('PMUX_AGENT_USER', String(own));
    expect(await isHandoffDescriptorAllowed(fs.realpathSync(file), stat, roots)).toBe(false);
    // The server's home is denied. The roots are built while the agent user is one the stubbed passwd names: the seats
    // folder is in the agent home, and homes.ts fails closed on a user with no home.
    const homeRoots = await handoffRoots('ws-h', null, [os.homedir()]);
    expect(await handoffRefusal(path.join(os.homedir(), 'notes', 'h.md'), homeRoots, false)).toMatch(/may not be in/);
    vi.stubEnv('PMUX_AGENT_USER', String(own + 4242));
    expect(await isHandoffDescriptorAllowed(fs.realpathSync(file), stat, roots)).toBe(false);
    expect(await isHandoffDescriptorAllowed(fs.realpathSync(file), { ...stat, uid: own + 4242 } as fs.Stats, roots)).toBe(true);
    expect(read).toHaveBeenCalledWith('/etc/passwd', 'utf-8');
    } finally {
      vi.unstubAllEnvs();
      read.mockRestore();
    }
  });

  it('a remote handoff is judged on its normalized path', async () => {
    const roots = await handoffRoots('ws-h', '/srv/wt', ['/srv']);
    expect(await handoffRefusal('/srv/wt/.v2/seats/kit/handoff.md', roots, true)).toBeNull();
    expect(await handoffRefusal('/other/handoff.md', roots, true)).toMatch(/handoff must be inside/);
  });
});

describe('realpathInsideSync (the codex hook metadata check, S10 review r1 F7)', () => {
  it('matches realpathInside on a file, a missing file, a link out and NUL', async () => {
    const root = path.join(scratch, 'root');
    const file = write(path.join(root, 'a.jsonl'), 'x');
    fs.symlinkSync(write(path.join(scratch, 'out', 'b.jsonl'), SECRET), path.join(root, 'link.jsonl'));
    for (const target of [file, path.join(root, 'new', 'c.jsonl'), path.join(root, 'link.jsonl'), path.join(scratch, 'out', 'b.jsonl')]) {
      expect(realpathInsideSync(root, target), target).toBe(await realpathInside(root, target));
    }
    expect(realpathInsideSync(root, path.join(root, 'a\0.jsonl'))).toBe(false);
    expect(realpathInsideSync(root, 42)).toBe(false);
  });
});

describe('a route that takes a workspace id refuses one that is not a name (S10 review r1 F5)', () => {
  it.each(['..', '../ws-a', 'ws-a/..', '/abs'])('message-history %j is a 400 and nothing is written', async (wsId) => {
    const { default: handler } = await import('@/pages/api/message-history');
    for (const req of [
      { method: 'GET', query: { wsId }, body: {} },
      { method: 'POST', query: {}, body: { wsId, message: 'hello' } },
      { method: 'DELETE', query: {}, body: { wsId, id: 'x' } },
    ]) {
      const state = { status: 0, body: undefined as unknown };
      const res = {
        status(code: number) { state.status = code; return res; },
        json(payload: unknown) { state.body = payload; return res; },
        setHeader() { return res; },
      } as unknown as NextApiResponse;
      await handler(req as unknown as NextApiRequest, res);
      expect(state.status, `${req.method} ${wsId}`).toBe(400);
      expect(state.body).toEqual({ error: 'wsId must be one workspace id' });
    }
    expect(fs.existsSync(path.join(os.homedir(), '.purplemux', 'message-history.json'))).toBe(false);
  });
});
