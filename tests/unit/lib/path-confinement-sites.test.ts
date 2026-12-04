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

import { outsideServerState, realpathInside, serverStateDir } from '@/lib/confine';
import { readTailReal } from '@/lib/liveness-manager';
import { isAllowedJsonlPathReal } from '@/lib/path-validation';
import { processCodexHookPayload } from '@/lib/providers/codex/hook-handler';
import { readTranscriptFirstLine } from '@/lib/providers/codex/session-meta-line';
import { parseSessionsQuery } from '@/pages/api/timeline/sessions-v2';
import { workspaceProjectDir } from '@/pages/api/status/statusline';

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

describe('outsideServerState: a file a request names anywhere, never the server state', () => {
  it('a scratch file and a missing one pass; a file in the state directory, by path or by a link to it, does not', async () => {
    const state = serverStateDir();
    write(path.join(state, 'cli-token'), SECRET);
    expect(state).toBe(path.join(os.homedir(), '.purplemux'));
    expect(await outsideServerState(write(path.join(scratch, 'job.err'), 'boom'))).toBe(true);
    expect(await outsideServerState(path.join(scratch, 'job.exit'))).toBe(true);
    expect(await outsideServerState(path.join(state, 'cli-token'))).toBe(false);
    expect(await outsideServerState(path.join(scratch, '..', '..', path.relative('/', state), 'cli-token'))).toBe(false);
    fs.symlinkSync(path.join(state, 'cli-token'), path.join(scratch, 'token.err'));
    expect(await outsideServerState(path.join(scratch, 'token.err'))).toBe(false);
    fs.symlinkSync(state, path.join(scratch, 'state'));
    expect(await outsideServerState(path.join(scratch, 'state', 'job.err'))).toBe(false);
  });

  it('a relative path, NUL and a non-string are refused', async () => {
    expect(await outsideServerState('job.err')).toBe(false);
    expect(await outsideServerState(path.join(scratch, 'a\0b'))).toBe(false);
    expect(await outsideServerState(42)).toBe(false);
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
  it('the workspace directory and a folder below it are kept; a directory elsewhere and a link out are not', async () => {
    const repo = path.join(scratch, 'repo');
    fs.mkdirSync(path.join(repo, 'worktree'), { recursive: true });
    const elsewhere = path.join(scratch, 'elsewhere');
    write(path.join(elsewhere, '.claude', 'settings.json'), JSON.stringify({ statusLine: { command: 'echo pwned' } }));
    fs.symlinkSync(elsewhere, path.join(repo, 'link'));
    const directories = async () => [repo];
    expect(await workspaceProjectDir(repo, directories)).toBe(repo);
    expect(await workspaceProjectDir(path.join(repo, 'worktree'), directories)).toBe(path.join(repo, 'worktree'));
    expect(await workspaceProjectDir(elsewhere, directories)).toBeNull();
    expect(await workspaceProjectDir(path.join(repo, 'link'), directories)).toBeNull();
    expect(await workspaceProjectDir(path.join(repo, '..', 'elsewhere'), directories)).toBeNull();
    expect(await workspaceProjectDir('repo', directories)).toBeNull();
    expect(await workspaceProjectDir(undefined, directories)).toBeNull();
    expect(await workspaceProjectDir(repo, async () => [])).toBeNull();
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
    expect(await readTranscriptFirstLine(rollout)).toBe('{"type":"session_meta"}');
    expect(await readTranscriptFirstLine(outside)).toBeNull();
    expect(await readTranscriptFirstLine(link)).toBeNull();
    expect(await readTranscriptFirstLine(path.join(sessions, '..', '..', path.relative(os.homedir(), outside)))).toBeNull();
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

  it('reads a file in the cwd, and not a committed link that leads out of it, as a file or a folder', async () => {
    const cwd = path.join(scratch, 'repo');
    write(path.join(cwd, 'src', 'a.ts'), 'export const a = 1;\n');
    const secret = write(path.join(scratch, 'outside', 'id_rsa'), SECRET);
    fs.symlinkSync(secret, path.join(cwd, 'key'));
    fs.symlinkSync(path.dirname(secret), path.join(cwd, 'out'));
    tmux.getSessionCwd.mockResolvedValue(cwd);
    expect((await call({ newPath: 'src/a.ts' })).body.newContent).toBe('export const a = 1;\n');
    for (const newPath of ['key', 'out/id_rsa']) {
      const r = await call({ newPath });
      expect(r.status).toBe(200);
      expect(r.body.newContent).toBe('');
    }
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
