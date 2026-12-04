import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { agentSide, REFUSING_AGENT_SIDE, setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { AGENT_FILE_REPLACED, type IAgentTail } from '@/lib/agent-side/types';
import { serverStateDir } from '@/lib/homes';

// S5b2-2d part 7c-3: the diff view's whole files. The worktree side is read by the agents' user through the agent side,
// under a read rule rooted at the session's cwd; a file that is there and cannot be read gives its reason, never an
// empty file; a file over the limit is a failure, never a cut text.

const session = vi.hoisted(() => ({ cwd: '' }));
vi.mock('@/lib/tmux', () => ({
  hasSession: async () => true,
  getSessionCwd: async () => session.cwd,
}));

const { default: handler, FILE_CONTENT_MAX_BYTES, gitShowFailure, worktreeFailure } = await import('@/pages/api/layout/file-content');

interface IAnswer {
  oldContent: string;
  newContent: string;
  truncated: boolean;
  binary: boolean;
  unavailable: { old: string | null; new: string | null };
}

const call = async (query: Record<string, string>): Promise<{ status: number; body: IAnswer }> => {
  const state = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(body: unknown) { state.body = body; return this; },
    setHeader() { return this; },
  };
  await handler({ method: 'GET', query: { session: 's', ...query } } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { status: state.status, body: state.body as IAnswer };
};

const git = (...args: string[]) => execFileSync('git', ['-C', session.cwd, ...args], { stdio: 'pipe' });
const asRoot = process.getuid?.() === 0;
let root: string;
let before: ReturnType<typeof agentSide>;

beforeEach(() => {
  before = agentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-content-')));
  session.cwd = path.join(root, 'repo');
  fs.mkdirSync(session.cwd);
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'old\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'one');
  fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'new\n');
});

afterEach(() => {
  setAgentSide(before);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('GET /api/layout/file-content', () => {
  it('reads both whole files: HEAD through git, the worktree through the agent side', async () => {
    expect(await call({ oldPath: 'a.txt', newPath: 'a.txt' })).toEqual({
      status: 200,
      body: { oldContent: 'old\n', newContent: 'new\n', truncated: false, binary: false, unavailable: { old: null, new: null } },
    });
  });

  it.skipIf(asRoot)('a worktree file that cannot be read gives its reason, never an empty file', async () => {
    fs.chmodSync(path.join(session.cwd, 'a.txt'), 0o000);
    try {
      const { body } = await call({ oldPath: 'a.txt', newPath: 'a.txt' });
      expect(body).toEqual({
        oldContent: '', newContent: '', truncated: false, binary: false, unavailable: { old: null, new: 'cannot be read (EACCES)' },
      });
    } finally {
      fs.chmodSync(path.join(session.cwd, 'a.txt'), 0o644);
    }
  });

  it('a file absent from the worktree now is named, not shown empty', async () => {
    fs.rmSync(path.join(session.cwd, 'a.txt'));
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body.unavailable)
      .toEqual({ old: null, new: 'not there now: the worktree changed after the diff was read' });
  });

  it('a link in the last part shows its text, as git stores it; the agent side reads the link', async () => {
    fs.symlinkSync('../elsewhere/target.md', path.join(session.cwd, 'l.md'));
    const readlink = vi.spyOn(LOCAL_AGENT_SIDE.files, 'readlink');
    try {
      const { body } = await call({ newPath: 'l.md' });
      expect(body).toMatchObject({ newContent: '../elsewhere/target.md', unavailable: { old: null, new: null } });
      expect(readlink).toHaveBeenCalledWith(path.join(session.cwd, 'l.md'));
    } finally {
      readlink.mockRestore();
    }
  });

  it('a link whose folder leads out of the session folder is refused', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync('/etc/hostname', path.join(outside, 'l'));
    fs.symlinkSync(outside, path.join(session.cwd, 'sub'));
    expect((await call({ newPath: 'sub/l' })).body).toMatchObject({
      newContent: '', unavailable: { new: 'refused: the link\'s folder leads out of the session folder' },
    });
  });

  it('a file reached through a folder link out of the session folder is refused; its bytes are never sent', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    fs.symlinkSync(outside, path.join(session.cwd, 'sub'));
    const { body } = await call({ newPath: 'sub/secret.txt' });
    expect(body.newContent).toBe('');
    expect(body.unavailable.new).toMatch(/^refused: /);
  });

  it('a FIFO in place of the file is refused at once, never a read that hangs', async () => {
    execFileSync('mkfifo', [path.join(session.cwd, 'pipe')]);
    const started = Date.now();
    expect((await call({ newPath: 'pipe' })).body.unavailable.new).toBe('refused: not a regular file');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a file in the server\'s state is refused, even under the session folder', async () => {
    const state = serverStateDir();
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'file-content-test'), 'token');
    session.cwd = path.dirname(state);
    try {
      const { body } = await call({ newPath: `${path.basename(state)}/file-content-test` });
      expect(body.newContent).toBe('');
      expect(body.unavailable.new).toMatch(/^refused: /);
    } finally {
      fs.rmSync(path.join(state, 'file-content-test'));
    }
  });

  it('a worktree file over the limit is a failure with its size, never a cut text', async () => {
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES + 1, 0x61));
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body).toEqual({
      oldContent: '', newContent: '', truncated: true, binary: false,
      unavailable: { old: null, new: `${FILE_CONTENT_MAX_BYTES + 1} bytes, over the ${FILE_CONTENT_MAX_BYTES}-byte limit` },
    });
    fs.truncateSync(path.join(session.cwd, 'a.txt'), FILE_CONTENT_MAX_BYTES);
    expect((await call({ newPath: 'a.txt' })).body).toMatchObject({ truncated: false, unavailable: { new: null } });
  });

  it('a worktree file over the limit costs one tail: the first states its size, and nothing more is read', async () => {
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES + 1, 0x61));
    const tail = vi.spyOn(LOCAL_AGENT_SIDE.files, 'tail');
    try {
      expect((await call({ newPath: 'a.txt' })).body).toMatchObject({ truncated: true });
      expect(tail).toHaveBeenCalledTimes(1);
    } finally {
      tail.mockRestore();
    }
  });

  it.each([
    ['another size', (r: IAgentTail) => ({ ...r, size: r.size + 1 })],
    ['another mtime', (r: IAgentTail) => ({ ...r, mtimeMs: r.mtimeMs + 1000 })],
    ['no bytes', (r: IAgentTail) => ({ ...r, data: Buffer.alloc(0), end: r.offset })],
  ])('a later part with %s is not one version of the file: named, never a mixed or cut text', async (_name, change) => {
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES, 0x61));
    let n = 0;
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, tail: async (file, request) => {
      const result = await LOCAL_AGENT_SIDE.files.tail(file, request);
      return (n += 1) === 2 ? change(result) : result;
    } } });
    expect((await call({ newPath: 'a.txt' })).body).toMatchObject({ newContent: '', truncated: false, unavailable: { new: 'changed while it was read' } });
    expect(n).toBe(2);
  });

  it('a HEAD file over the limit is a failure, never a cut text', async () => {
    fs.writeFileSync(path.join(session.cwd, 'big.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES + 2048, 0x61));
    git('add', 'big.txt');
    git('commit', '-q', '-m', 'big');
    expect((await call({ oldPath: 'big.txt' })).body).toMatchObject({
      oldContent: '', truncated: true, unavailable: { old: `over the ${FILE_CONTENT_MAX_BYTES}-byte limit`, new: null },
    });
  });

  it('a path not in the ref now, or a ref git does not know, is named; the other side is not shown alone', async () => {
    expect((await call({ oldPath: 'gone.txt', newPath: 'a.txt' })).body).toEqual({
      oldContent: '', newContent: '', truncated: false, binary: false,
      unavailable: { old: 'not in HEAD now: the history changed after the diff was read', new: null },
    });
    expect((await call({ oldPath: 'a.txt', oldRef: 'no-such-ref' })).body.unavailable.old).toMatch(/^git show failed: fatal: /);
  });

  it('an agent side that is down gives its code on the worktree side', async () => {
    setAgentSide(REFUSING_AGENT_SIDE);
    expect((await call({ newPath: 'a.txt' })).body.unavailable.new).toMatch(/^cannot be read \([A-Z]+\)$/);
  });

  it('binary content is flagged, and no side is shown', async () => {
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), Buffer.from([0x61, 0x00, 0x62]));
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body).toEqual({
      oldContent: '', newContent: '', truncated: false, binary: true, unavailable: { old: null, new: null },
    });
  });
});

describe('the reasons', () => {
  it('a worktree read: absent, each refusal (a runner\'s too), a replaced file, any other code', () => {
    const refusal = (message: string) => Object.assign(new Error(message), { code: 'path-outside-root' });
    expect(worktreeFailure(Object.assign(new Error('x'), { code: 'ENOTDIR' })).unavailable).toBe('not there now: the worktree changed after the diff was read');
    expect(worktreeFailure(refusal('path refused: not-a-file')).unavailable).toBe('refused: not a regular file');
    expect(worktreeFailure(refusal('path refused: symlink-escape')).unavailable).toBe('refused: a link that leads out of the session folder');
    expect(worktreeFailure(refusal('path refused: outside-root')).unavailable).toBe('refused: outside the session folder, or in a folder no read may reach');
    expect(worktreeFailure(refusal('path refused: nul')).unavailable).toBe('refused: outside the read rule of the session folder');
    expect(worktreeFailure(refusal('refused')).unavailable).toBe('refused: outside the read rule of the session folder');
    expect(worktreeFailure(Object.assign(new Error('x'), { code: AGENT_FILE_REPLACED })).unavailable).toBe('replaced while it was read');
    expect(worktreeFailure(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })).unavailable).toBe('cannot be read (ETIMEDOUT)');
    expect(worktreeFailure(new Error('no code')).unavailable).toBe('cannot be read (unreadable)');
  });

  it('git show: over the buffer, a timeout, not in the ref, another exit, and a command that could not run', () => {
    expect(gitShowFailure('HEAD', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })).toMatchObject({ truncated: true });
    expect(gitShowFailure('HEAD', { code: 'ETIMEDOUT', killed: true }).unavailable).toBe('git show did not end in 10 s');
    expect(gitShowFailure('main', { code: 128, stderr: Buffer.from("fatal: path 'x' exists on disk, but not in 'main'\n") }).unavailable)
      .toBe('not in main now: the history changed after the diff was read');
    expect(gitShowFailure('HEAD', { code: 128, stderr: Buffer.from('\nfatal: bad object\n') }).unavailable).toBe('git show failed: fatal: bad object');
    expect(gitShowFailure('HEAD', { code: 1, stderr: '' }).unavailable).toBe('git show failed: exit 1');
    expect(gitShowFailure('HEAD', Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })).unavailable).toBe('git show could not run (ENOENT)');
  });
});
