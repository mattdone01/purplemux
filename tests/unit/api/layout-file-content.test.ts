import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { agentSide, REFUSING_AGENT_SIDE, setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { encodeFrame, MAX_FRAME_BYTES } from '@/lib/agent-side/protocol';
import { execFrameOf, execRequestFits } from '@/lib/agent-side/runner-side';
import { AGENT_FILE_REPLACED, type IAgentExecRequest, type IAgentExecResult, type IAgentTail } from '@/lib/agent-side/types';
import { FILE_CONTENT_MAX_BYTES, type IFileContentUnavailable } from '@/lib/file-content-view';
import { serverStateDir } from '@/lib/homes';
import { parseMultiFileDiff } from '@/lib/parse-git-diff';

// S5b2-2d part 7c-3: the diff view's whole files. The worktree side is read by the agents' user through the agent side,
// under a read rule rooted at the repo top (#209 r1 (5)); a file that is there and cannot be read gives its reason key,
// never an empty file and never a sentence; a file over the limit is a failure with its size, never a cut text.

const session = vi.hoisted(() => ({ cwd: '' }));
vi.mock('@/lib/tmux', () => ({
  hasSession: async () => true,
  getSessionCwd: async () => session.cwd,
}));

// The agents' home apart from the server's (service-user mode): null keeps the real one.
const homes = vi.hoisted(() => ({ agent: null as string | null }));
vi.mock('@/lib/homes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/homes')>();
  return { ...actual, agentHome: () => homes.agent ?? actual.agentHome() };
});

const { default: handler, FILTERED_HASH_MAX_BYTES, gitShowFailure, worktreeFailure } = await import('@/pages/api/layout/file-content');

interface IAnswer {
  oldContent: string;
  newContent: string;
  truncated: boolean;
  binary: boolean;
  unavailable: { old: IFileContentUnavailable | null; new: IFileContentUnavailable | null };
  error?: string;
  code?: string;
}

const call = async (query: Record<string, string>, method = 'GET'): Promise<{ status: number; body: IAnswer }> => {
  const state = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(body: unknown) { state.body = body; return this; },
    setHeader() { return this; },
  };
  await handler({ method, query: { session: 's', ...query } } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { status: state.status, body: state.body as IAnswer };
};

const git = (...args: string[]) => execFileSync('git', ['-C', session.cwd, ...args], { stdio: 'pipe' });
const gitIn = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
const initRepo = (dir: string) => {
  gitIn(dir, 'init', '-q');
  gitIn(dir, 'config', 'user.email', 'test@example.invalid');
  gitIn(dir, 'config', 'user.name', 'test');
};

/** The local agent side, with one exec answer changed: `answer` gives a result, an error to reject with, or null. */
const withExec = (answer: (request: IAgentExecRequest) => IAgentExecResult | Error | null) => {
  const execs: IAgentExecRequest[] = [];
  setAgentSide({
    ...LOCAL_AGENT_SIDE,
    exec: async (request) => {
      execs.push(request);
      const given = answer(request);
      if (given instanceof Error) throw given;
      return given ?? LOCAL_AGENT_SIDE.exec(request);
    },
  });
  return execs;
};
const isRevParse = (request: IAgentExecRequest) => request.args.includes('rev-parse');
/** The scope of a ref side (later_diff_denied_folders): the repo's top and its core.ignorecase (#226 r1 (4)). */
const isScopeRead = (request: IAgentExecRequest) => isRevParse(request) || request.args.includes('core.ignorecase');
const asRoot = process.getuid?.() === 0;
let root: string;
let before: ReturnType<typeof agentSide>;

beforeEach(() => {
  before = agentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-content-')));
  session.cwd = path.join(root, 'repo');
  fs.mkdirSync(session.cwd);
  initRepo(session.cwd);
  fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'old\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'one');
  fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'new\n');
});

afterEach(() => {
  homes.agent = null;
  setAgentSide(before);
  fs.rmSync(root, { recursive: true, force: true });
});

const NONE = { old: null, new: null };

describe('GET /api/layout/file-content', () => {
  it('reads both whole files: HEAD through git, the worktree through the agent side', async () => {
    expect(await call({ oldPath: 'a.txt', newPath: 'a.txt' })).toEqual({
      status: 200,
      body: { oldContent: 'old\n', newContent: 'new\n', truncated: false, binary: false, unavailable: NONE },
    });
  });

  it.skipIf(asRoot)('a worktree file that cannot be read gives its reason key and code, never an empty file', async () => {
    fs.chmodSync(path.join(session.cwd, 'a.txt'), 0o000);
    try {
      const { body } = await call({ oldPath: 'a.txt', newPath: 'a.txt' });
      expect(body).toEqual({
        oldContent: '', newContent: '', truncated: false, binary: false,
        unavailable: { old: null, new: { reason: 'read-failed', code: 'EACCES' } },
      });
    } finally {
      fs.chmodSync(path.join(session.cwd, 'a.txt'), 0o644);
    }
  });

  it('a file absent from the worktree now is named, not shown empty', async () => {
    fs.rmSync(path.join(session.cwd, 'a.txt'));
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body.unavailable).toEqual({ old: null, new: { reason: 'gone' } });
  });

  it('a link in the last part shows its text, as git stores it; the agent side reads the link', async () => {
    fs.symlinkSync('../elsewhere/target.md', path.join(session.cwd, 'l.md'));
    const readlink = vi.spyOn(LOCAL_AGENT_SIDE.files, 'readlink');
    try {
      const { body } = await call({ newPath: 'l.md' });
      expect(body).toMatchObject({ newContent: '../elsewhere/target.md', unavailable: NONE });
      expect(readlink).toHaveBeenCalledWith(path.join(session.cwd, 'l.md'));
    } finally {
      readlink.mockRestore();
    }
  });

  it('a link whose folder leads out of the repo is refused', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync('/etc/hostname', path.join(outside, 'l'));
    fs.symlinkSync(outside, path.join(session.cwd, 'sub'));
    expect((await call({ newPath: 'sub/l' })).body).toMatchObject({ newContent: '', unavailable: { new: { reason: 'refused-link-out' } } });
  });

  it('a file reached through a folder link out of the repo is refused; its bytes are never sent', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret\n');
    fs.symlinkSync(outside, path.join(session.cwd, 'sub'));
    const { body } = await call({ newPath: 'sub/secret.txt' });
    expect(body.newContent).toBe('');
    expect(body.unavailable.new?.reason).toMatch(/^refused-/);
  });

  it('a FIFO in place of the file is refused at once, never a read that hangs', async () => {
    execFileSync('mkfifo', [path.join(session.cwd, 'pipe')]);
    const started = Date.now();
    expect((await call({ newPath: 'pipe' })).body.unavailable.new).toEqual({ reason: 'refused-not-file' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('a worktree file over the limit is a failure with its size, never a cut text', async () => {
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES + 1, 0x61));
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body).toEqual({
      oldContent: '', newContent: '', truncated: true, binary: false,
      unavailable: { old: null, new: { reason: 'too-large', size: FILE_CONTENT_MAX_BYTES + 1 } },
    });
    fs.truncateSync(path.join(session.cwd, 'a.txt'), FILE_CONTENT_MAX_BYTES);
    expect((await call({ newPath: 'a.txt' })).body).toMatchObject({ truncated: false, unavailable: NONE });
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
    expect((await call({ newPath: 'a.txt' })).body).toMatchObject({ newContent: '', truncated: false, unavailable: { new: { reason: 'changed' } } });
    expect(n).toBe(2);
  });

  it('a HEAD blob over the limit is refused with its size from git cat-file -s; git show never runs (#209 r1 (3))', async () => {
    fs.writeFileSync(path.join(session.cwd, 'big.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES + 2048, 0x61));
    git('add', 'big.txt');
    git('commit', '-q', '-m', 'big');
    const execs = withExec(() => null);
    expect((await call({ oldPath: 'big.txt' })).body).toEqual({
      oldContent: '', newContent: '', truncated: true, binary: false,
      unavailable: { old: { reason: 'too-large', size: FILE_CONTENT_MAX_BYTES + 2048 }, new: null },
    });
    // later_diff_denied_folders: the ref side reads the repo's top and core.ignorecase once for its scope, then cat-file -s alone.
    expect(execs.map((request) => request.args.slice(2, 4))).toEqual([['rev-parse', '--show-toplevel'], ['config', '--type=bool'], ['cat-file', '-s']]);
  });

  it('a HEAD blob at the limit is shown: cat-file -s, then git show', async () => {
    fs.writeFileSync(path.join(session.cwd, 'edge.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES, 0x61));
    git('add', 'edge.txt');
    git('commit', '-q', '-m', 'edge');
    const execs = withExec(() => null);
    const { body } = await call({ oldPath: 'edge.txt', newPath: 'edge.txt' });
    expect(body).toMatchObject({ truncated: false, unavailable: NONE });
    expect(body.oldContent).toHaveLength(FILE_CONTENT_MAX_BYTES);
    expect(execs.filter((request) => !isScopeRead(request)).map((request) => request.args[2])).toEqual(['cat-file', 'show']);
  });

  it('a cat-file answer that is not a size is git\'s failure, never a guess', async () => {
    withExec((request) => (request.args.includes('cat-file') ? { stdout: 'many\n', stderr: '' } : null));
    expect((await call({ oldPath: 'a.txt' })).body.unavailable.old).toEqual({ reason: 'git-failed' });
  });

  it('a ref that moved between cat-file and git show is still bounded by the buffer: too large, no size', async () => {
    withExec((request) => (request.args.includes('show') ? Object.assign(new Error('max'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) : null));
    expect((await call({ oldPath: 'a.txt' })).body.unavailable.old).toEqual({ reason: 'too-large' });
  });

  it('a path not in the ref now, or a ref git does not know, is named by key; the other side is not shown alone', async () => {
    expect((await call({ oldPath: 'gone.txt', newPath: 'a.txt' })).body).toEqual({
      oldContent: '', newContent: '', truncated: false, binary: false, unavailable: { old: { reason: 'not-in-ref' }, new: null },
    });
    expect((await call({ oldPath: 'a.txt', oldRef: 'no-such-ref' })).body.unavailable.old).toEqual({ reason: 'git-failed' });
  });

  it('an agent side that is down gives its code on both sides, never git\'s or the cwd\'s words', async () => {
    setAgentSide(REFUSING_AGENT_SIDE);
    const { body } = await call({ oldPath: 'a.txt', newPath: 'a.txt' });
    expect(body.unavailable.old).toMatchObject({ reason: 'read-failed', code: expect.stringMatching(/^E[A-Z]+$/) });
    expect(body.unavailable.new).toMatchObject({ reason: 'read-failed', code: expect.stringMatching(/^E[A-Z]+$/) });
  });

  it('binary content is flagged, and no side is shown', async () => {
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), Buffer.from([0x61, 0x00, 0x62]));
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body).toEqual({
      oldContent: '', newContent: '', truncated: false, binary: true, unavailable: NONE,
    });
  });
});

describe('a refused or failed request names its code beside its error text (#209 r1 (1))', () => {
  it.each([
    ['no session', { session: '' }, 400, 'bad-request', 'session parameter required'],
    ['a bad ref', { oldRef: '-x', oldPath: 'a.txt' }, 400, 'bad-request', 'Invalid ref'],
    ['no path', {}, 400, 'bad-request', 'oldPath or newPath required'],
    ['a path out of the repo', { newPath: '../x' }, 400, 'bad-request', 'Invalid path'],
    // #226 r1 (1): a `.` or `..` part, or an empty one, is refused in any path: git reads `./` from the cwd, the rule from the top.
    ['a path with a . part', { oldPath: './a.txt' }, 400, 'bad-request', 'Invalid path'],
    ['a path with a .. part inside', { oldPath: 'sub/../a.txt' }, 400, 'bad-request', 'Invalid path'],
    ['a path with an empty part', { newPath: 'sub//a.txt' }, 400, 'bad-request', 'Invalid path'],
    ['a valid path beside a refused one', { oldPath: './a.txt', newPath: 'a.txt' }, 400, 'bad-request', 'Invalid path'],
    ['a path with an id and a . part', { oldPath: './a.txt', oldBlob: 'a'.repeat(40) }, 400, 'bad-request', 'Invalid path'],
  ])('%s', async (_name, query, status, code, error) => {
    expect(await call(query as Record<string, string>)).toEqual({ status, body: { error, code } });
  });

  it('#226 r1 (1): every ref read runs at the repo top, from a cwd below it, with and without an id', async () => {
    const top = session.cwd;
    fs.mkdirSync(path.join(top, 'below'));
    session.cwd = path.join(top, 'below');
    const blob = git('rev-parse', 'HEAD:a.txt').toString().trim();
    const queries: Record<string, string>[] = [
      { oldPath: 'a.txt', newPath: 'a.txt', newRef: 'HEAD' },
      { oldPath: 'a.txt', oldBlob: blob, newPath: 'a.txt', newRef: 'HEAD', newBlob: blob },
    ];
    for (const query of queries) {
      const execs = withExec(() => null);
      expect((await call(query)).body.unavailable).toEqual(NONE);
      const reads = execs.filter((request) => ['cat-file', 'show'].includes(request.args[2]) || request.args.includes('--verify'));
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.filter((request) => request.args[1] !== top)).toEqual([]);
    }
  });

  it('a method other than GET', async () => {
    expect(await call({ newPath: 'a.txt' }, 'POST')).toEqual({ status: 405, body: { error: 'Method not allowed', code: 'bad-request' } });
  });

  it('a session with no cwd', async () => {
    session.cwd = '';
    expect(await call({ newPath: 'a.txt' })).toEqual({ status: 500, body: { error: 'Failed to get CWD', code: 'no-cwd' } });
  });
});

describe('the session cwd as a link (#209 r1 (4))', () => {
  it('a regular file and a link file read through a cwd that is a link to the repo', async () => {
    fs.symlinkSync('a.txt', path.join(session.cwd, 'l.txt'));
    const link = path.join(root, 'repo-link');
    fs.symlinkSync(session.cwd, link);
    session.cwd = link;
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body).toMatchObject({ oldContent: 'old\n', newContent: 'new\n', unavailable: NONE });
    expect((await call({ newPath: 'l.txt' })).body).toMatchObject({ newContent: 'a.txt', unavailable: NONE });
  });
});

describe('the worktree root is the repo top (#209 r1 (5), the lead\'s option (b))', () => {
  it('a cwd in repo/sub reads repo/other: the diff names paths from the top, and both sides read there', async () => {
    const repo = session.cwd;
    fs.mkdirSync(path.join(repo, 'sub'));
    fs.mkdirSync(path.join(repo, 'other'));
    fs.writeFileSync(path.join(repo, 'other', 'x.txt'), 'x old\n');
    git('add', 'other/x.txt');
    git('commit', '-q', '-m', 'x');
    fs.writeFileSync(path.join(repo, 'other', 'x.txt'), 'x new\n');
    session.cwd = path.join(repo, 'sub');
    expect((await call({ oldPath: 'other/x.txt', newPath: 'other/x.txt' })).body).toEqual({
      oldContent: 'x old\n', newContent: 'x new\n', truncated: false, binary: false, unavailable: NONE,
    });
  });

  describe('(1) a top that cannot be read leaves the side unavailable; the cwd is never read in its place', () => {
    it('a cwd in no repo: git\'s refusal', async () => {
      session.cwd = path.join(root, 'plain');
      fs.mkdirSync(session.cwd);
      fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'plain\n');
      const tail = vi.spyOn(LOCAL_AGENT_SIDE.files, 'tail');
      try {
        expect((await call({ newPath: 'a.txt' })).body).toMatchObject({ newContent: '', unavailable: { new: { reason: 'git-failed' } } });
        expect(tail).not.toHaveBeenCalled();
      } finally {
        tail.mockRestore();
      }
    });

    it('a rev-parse that does not run: a read failure with its code', async () => {
      withExec((request) => (isRevParse(request) ? Object.assign(new Error('down'), { code: 'ERUNNERDOWN' }) : null));
      expect((await call({ newPath: 'a.txt' })).body.unavailable.new).toEqual({ reason: 'read-failed', code: 'ERUNNERDOWN' });
    });

    it('a rev-parse that times out: a read failure named as a timeout', async () => {
      withExec((request) => (isRevParse(request) ? Object.assign(new Error('slow'), { code: 'ETIMEDOUT', killed: true }) : null));
      expect((await call({ newPath: 'a.txt' })).body.unavailable.new).toEqual({ reason: 'read-failed', code: 'ETIMEDOUT' });
    });

    it.each([
      ['a relative path', 'repo\n'],
      ['an empty answer', '\n'],
      ['a path that is not normal', '/tmp/../etc\n'],
      ['two lines', '/a\n/b\n'],
    ])('a top that is %s is not an answer', async (_name, stdout) => {
      withExec((request) => (isRevParse(request) ? { stdout, stderr: '' } : null));
      const stat = vi.spyOn(LOCAL_AGENT_SIDE.files, 'stat');
      try {
        expect((await call({ newPath: 'a.txt' })).body.unavailable.new).toEqual({ reason: 'git-failed' });
        expect(stat).not.toHaveBeenCalled();
      } finally {
        stat.mockRestore();
      }
    });

    it('the top is read once per request, for both worktree sides', async () => {
      const execs = withExec(() => null);
      await call({ oldPath: 'a.txt', oldRef: 'WORKTREE', newPath: 'a.txt' });
      expect(execs.filter(isRevParse)).toHaveLength(1);
    });

    it('a request with no worktree side asks for the top once, for the ref sides\' scope (later_diff_denied_folders)', async () => {
      const execs = withExec(() => null);
      await call({ oldPath: 'a.txt', newRef: 'HEAD', newPath: 'a.txt' });
      expect(execs.filter(isRevParse)).toHaveLength(1);
    });
  });

  describe('with HOME moved into a test folder', () => {
    let home: string | undefined;
    beforeEach(() => {
      home = process.env.HOME;
    });
    afterEach(() => {
      process.env.HOME = home;
    });

    it('(2) the denied folders still apply under the wider root: the server\'s state in the repo is refused', async () => {
      // Service-user mode: the server's home holds its state, and the agents' home is elsewhere, so the top is not wide.
      const top = path.join(root, 'srv');
      process.env.HOME = top;
      homes.agent = path.join(root, 'agents');
      fs.mkdirSync(homes.agent);
      fs.mkdirSync(serverStateDir(), { recursive: true });
      fs.writeFileSync(path.join(serverStateDir(), 'file-content-test'), 'token');
      fs.writeFileSync(path.join(top, 'other.txt'), 'in the top\n');
      initRepo(top);
      session.cwd = path.join(top, 'work');
      fs.mkdirSync(session.cwd);
      // The root is the top: a file outside the cwd is read.
      expect((await call({ newPath: 'other.txt' })).body).toMatchObject({ newContent: 'in the top\n', unavailable: NONE });
      const { body } = await call({ newPath: '.purplemux/file-content-test' });
      // The rule names a real path in a denied folder as it names one outside the root.
      expect(body).toMatchObject({ newContent: '', unavailable: { new: { reason: 'refused-link-out' } } });
    });

    it('(3) Q2: a top above the agents\' home is wide: the home under it is not read', async () => {
      const top = path.join(root, 'top');
      process.env.HOME = path.join(top, 'h');
      fs.mkdirSync(process.env.HOME, { recursive: true });
      fs.writeFileSync(path.join(process.env.HOME, 'secret.txt'), 'secret\n');
      initRepo(top);
      session.cwd = path.join(top, 'proj');
      fs.mkdirSync(session.cwd);
      fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'in cwd\n');
      expect((await call({ newPath: 'h/secret.txt' })).body).toMatchObject({ newContent: '', unavailable: { new: { reason: 'refused-wide-repo' } } });
      expect((await call({ newPath: 'proj/a.txt' })).body).toMatchObject({ newContent: 'in cwd\n', unavailable: NONE });
    });

    it('(3) HOME as the repo top, and the cwd a link into it: the root is the cwd\'s real path', async () => {
      const top = path.join(root, 'h');
      fs.mkdirSync(path.join(top, 'proj'), { recursive: true });
      fs.mkdirSync(path.join(top, 'other'));
      process.env.HOME = top;
      initRepo(top);
      fs.writeFileSync(path.join(top, 'proj', 'a.txt'), 'in cwd\n');
      fs.writeFileSync(path.join(top, 'other', 'b.txt'), 'outside cwd\n');
      session.cwd = path.join(root, 'proj-link');
      fs.symlinkSync(path.join(top, 'proj'), session.cwd);
      expect((await call({ newPath: 'proj/a.txt' })).body).toMatchObject({ newContent: 'in cwd\n', unavailable: NONE });
      expect((await call({ newPath: 'other/b.txt' })).body).toMatchObject({ newContent: '', unavailable: { new: { reason: 'refused-wide-repo' } } });
    });

    it('(3) a top that is the agents\' home keeps the cwd as the root, and says so for a file outside it', async () => {
      const top = path.join(root, 'h');
      fs.mkdirSync(top);
      process.env.HOME = top;
      initRepo(top);
      session.cwd = path.join(top, 'proj');
      fs.mkdirSync(session.cwd);
      fs.mkdirSync(path.join(top, 'other'));
      fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'in cwd\n');
      fs.writeFileSync(path.join(top, 'other', 'b.txt'), 'outside cwd\n');
      expect((await call({ newPath: 'proj/a.txt' })).body).toMatchObject({ newContent: 'in cwd\n', unavailable: NONE });
      expect((await call({ newPath: 'other/b.txt' })).body).toMatchObject({ newContent: '', unavailable: { new: { reason: 'refused-wide-repo' } } });
    });

    it('(3) a home named through a link is still the home: git prints the real path', async () => {
      const real = path.join(root, 'h-real');
      fs.mkdirSync(real);
      initRepo(real);
      process.env.HOME = path.join(root, 'h-link');
      fs.symlinkSync(real, process.env.HOME);
      session.cwd = path.join(real, 'proj');
      fs.mkdirSync(session.cwd);
      fs.mkdirSync(path.join(real, 'other'));
      fs.writeFileSync(path.join(real, 'other', 'b.txt'), 'outside cwd\n');
      expect((await call({ newPath: 'other/b.txt' })).body.unavailable.new).toEqual({ reason: 'refused-wide-repo' });
    });
  });

  it('Q1: a top that does not hold the cwd (core.worktree set elsewhere) leaves the side unavailable', async () => {
    const elsewhere = path.join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'a.txt'), 'elsewhere\n');
    git('config', 'core.worktree', elsewhere);
    const tail = vi.spyOn(LOCAL_AGENT_SIDE.files, 'tail');
    try {
      expect((await call({ newPath: 'a.txt' })).body).toMatchObject({ newContent: '', unavailable: { new: { reason: 'refused-outside' } } });
      expect(tail).not.toHaveBeenCalled();
    } finally {
      tail.mockRestore();
    }
  });

  it('(3) a top of / keeps the cwd as the root, and says so for a file outside it', async () => {
    withExec((request) => (isRevParse(request) ? { stdout: '/\n', stderr: '' } : null));
    const inCwd = path.relative('/', path.join(session.cwd, 'a.txt'));
    expect((await call({ newPath: inCwd })).body).toMatchObject({ newContent: 'new\n', unavailable: NONE });
    expect((await call({ newPath: path.relative('/', path.join(root, 'x.txt')) })).body.unavailable.new).toEqual({ reason: 'refused-wide-repo' });
  });
});

describe('the reasons', () => {
  it('a worktree read: absent, each refusal (a runner\'s too), a replaced file, any other code', () => {
    const refusal = (message: string) => Object.assign(new Error(message), { code: 'path-outside-root' });
    expect(worktreeFailure(Object.assign(new Error('x'), { code: 'ENOTDIR' })).unavailable).toEqual({ reason: 'gone' });
    expect(worktreeFailure(refusal('path refused: not-a-file')).unavailable).toEqual({ reason: 'refused-not-file' });
    expect(worktreeFailure(refusal('path refused: symlink-escape')).unavailable).toEqual({ reason: 'refused-link-out' });
    expect(worktreeFailure(refusal('path refused: outside-root')).unavailable).toEqual({ reason: 'refused-outside' });
    expect(worktreeFailure(refusal('path refused: nul')).unavailable).toEqual({ reason: 'refused-outside' });
    expect(worktreeFailure(refusal('refused')).unavailable).toEqual({ reason: 'refused-outside' });
    expect(worktreeFailure(Object.assign(new Error('x'), { code: AGENT_FILE_REPLACED })).unavailable).toEqual({ reason: 'changed' });
    expect(worktreeFailure(Object.assign(new Error('x'), { code: 'ETIMEDOUT' })).unavailable).toEqual({ reason: 'read-failed', code: 'ETIMEDOUT' });
    expect(worktreeFailure(new Error('no code')).unavailable).toEqual({ reason: 'read-failed', code: 'unreadable' });
  });

  it('git: over the buffer, a timeout, not in the ref, another exit, and a command that could not run', () => {
    expect(gitShowFailure({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })).toMatchObject({ truncated: true, unavailable: { reason: 'too-large' } });
    expect(gitShowFailure({ code: 'ETIMEDOUT', killed: true }).unavailable).toEqual({ reason: 'read-failed', code: 'ETIMEDOUT' });
    expect(gitShowFailure({ code: null, killed: true }).unavailable).toEqual({ reason: 'read-failed', code: 'ETIMEDOUT' });
    expect(gitShowFailure({ code: 128, stderr: Buffer.from("fatal: path 'x' exists on disk, but not in 'main'\n") }).unavailable)
      .toEqual({ reason: 'not-in-ref' });
    expect(gitShowFailure({ code: 128, stderr: "fatal: path 'x' does not exist in 'HEAD'\n" }).unavailable).toEqual({ reason: 'not-in-ref' });
    expect(gitShowFailure({ code: 128, stderr: Buffer.from('\nfatal: bad object\n') }).unavailable).toEqual({ reason: 'git-failed' });
    expect(gitShowFailure({ code: 1, stderr: '' }).unavailable).toEqual({ reason: 'git-failed' });
    expect(gitShowFailure(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })).unavailable).toEqual({ reason: 'read-failed', code: 'ENOENT' });
  });

  it('no reason carries a sentence or git\'s words: every key is one of the view\'s', () => {
    const body = JSON.stringify(gitShowFailure({ code: 128, stderr: 'fatal: secret words\n' }));
    expect(body).not.toContain('secret words');
  });
});

// later_diff_blob_ids: the diff names the blob of each side (`--full-index`). A ref side with an id is that blob, so a commit
// after the diff does not change it; the worktree side with an id is compared with it, by the hash of the bytes the route
// read, so an edit after the diff is named and never shown beside hunks it does not match. An id is client input.
describe('the blob ids of the diff (later_diff_blob_ids)', () => {
  const ZERO = '0'.repeat(40);
  const verb = (request: IAgentExecRequest) => request.args[2];
  const BATCH_ARG = '--batch-check=%(objecttype) %(objectsize)';
  const idsOf = (file = 'a.txt') => {
    const [parsed] = parseMultiFileDiff(git('diff', '--full-index', 'HEAD', '--', file).toString());
    if (!parsed?.oldBlob || !parsed.newBlob) throw new Error(`no ids for ${file}`);
    return { oldBlob: parsed.oldBlob, newBlob: parsed.newBlob };
  };
  const both = (ids: { oldBlob: string; newBlob: string }) => ({ oldPath: 'a.txt', newPath: 'a.txt', ...ids });

  // The lead's ruling on #226 (replaces #222 r1 (4)): a symbolic ref's id is read only when it is the blob at the path in
  // the ref or in the index; a commit after the diff moves both, so the side is changed since the diff and nothing is read.
  it('a commit after the diff: the old side is changed since the diff, and neither the id nor the new HEAD\'s blob is read', async () => {
    const ids = idsOf();
    git('commit', '-q', '-a', '-m', 'two');
    const execs = withExec(() => null);
    expect(await call(both(ids))).toEqual({
      status: 200,
      body: { oldContent: '', newContent: '', truncated: false, binary: false, unavailable: { old: { reason: 'changed-since-diff' }, new: null } },
    });
    expect(execs.some((request) => request.args.includes('blob') || request.args.includes('show') || request.args.includes(BATCH_ARG))).toBe(false);
  });

  it('a git failure in the id check is the failure (Retry), never a change since the diff', async () => {
    const ids = idsOf();
    withExec((request) => (request.args.includes('--verify') ? Object.assign(new Error('timed out'), { code: 'ETIMEDOUT', killed: true }) : null));
    expect((await call({ oldPath: 'a.txt', oldBlob: ids.oldBlob })).body.unavailable.old).toEqual({ reason: 'read-failed', code: 'ETIMEDOUT' });
  });

  it('HEAD moved and the index still names the id: the id is read', async () => {
    const ids = idsOf();
    git('commit', '-q', '-a', '-m', 'two');
    git('update-index', '--cacheinfo', `100644,${ids.oldBlob},a.txt`);
    expect((await call({ oldPath: 'a.txt', oldBlob: ids.oldBlob })).body).toMatchObject({ oldContent: 'old\n', unavailable: { old: null } });
  });

  it('(5) no ids (an older client, or a diff without --full-index): today\'s read, by the ref and the path', async () => {
    git('commit', '-q', '-a', '-m', 'two');
    const execs = withExec(() => null);
    expect((await call({ oldPath: 'a.txt', newPath: 'a.txt' })).body).toMatchObject({ oldContent: 'new\n', newContent: 'new\n' });
    expect(execs.filter((request) => !isScopeRead(request)).map((request) => request.args.slice(2, 4)))
      .toEqual([['cat-file', '-s'], ['show', 'HEAD:a.txt']]);
  });

  it('an edit after the diff: changed-since-diff, and neither side is shown', async () => {
    const ids = idsOf();
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'newer\n');
    expect((await call(both(ids))).body).toEqual({
      oldContent: '', newContent: '', truncated: false, binary: false, unavailable: { old: null, new: { reason: 'changed-since-diff' } },
    });
  });

  /** Writes the file after the diff was read, so the raw bytes are not the diff's blob. */
  const editAfterDiff = (file: string, text: string | Buffer) => fs.writeFileSync(path.join(session.cwd, file), text);
  /** A file with CRLF bytes under an eol=crlf rule: git's id is of the cleaned text, never of the raw bytes. */
  const crlfFile = () => {
    fs.writeFileSync(path.join(session.cwd, '.gitattributes'), '*.txt text eol=crlf\n');
    fs.writeFileSync(path.join(session.cwd, 'c.txt'), 'a\r\nb\r\n');
    git('add', '.gitattributes', 'c.txt');
    git('commit', '-q', '-m', 'crlf');
    fs.writeFileSync(path.join(session.cwd, 'c.txt'), 'a\r\nc\r\n');
    return { oldPath: 'c.txt', newPath: 'c.txt', ...idsOf('c.txt') };
  };

  it('#222 r1 (1): the raw bytes are hashed in the process first: a match is the blob, and no git runs for it', async () => {
    const ids = idsOf();
    const execs = withExec(() => null);
    expect((await call(both(ids))).body).toMatchObject({ newContent: 'new\n', unavailable: NONE });
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
  });

  it('#222 r1 (1): a SHA-256 repo: the raw hash is the repo\'s own (64 hex), and a match runs no git', async () => {
    const repo = path.join(root, 'repo256');
    fs.mkdirSync(repo);
    gitIn(repo, 'init', '-q', '--object-format=sha256');
    gitIn(repo, 'config', 'user.email', 'test@example.invalid');
    gitIn(repo, 'config', 'user.name', 'test');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'old\n');
    gitIn(repo, 'add', 'a.txt');
    gitIn(repo, 'commit', '-q', '-m', 'one');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'new\n');
    session.cwd = repo;
    const ids = idsOf();
    expect(ids.newBlob).toHaveLength(64);
    const execs = withExec(() => null);
    expect((await call(both(ids))).body).toMatchObject({ oldContent: 'old\n', newContent: 'new\n', unavailable: NONE });
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
  });

  it('#222 r1 (1): a committed CRLF blob under text=auto (git keeps CRLF, so its id is the raw bytes): shown, never a false change', async () => {
    fs.writeFileSync(path.join(session.cwd, 'w.txt'), 'a\r\nb\r\n');
    git('add', 'w.txt');
    git('commit', '-q', '-m', 'crlf blob');
    fs.writeFileSync(path.join(session.cwd, '.gitattributes'), '* text=auto\n');
    git('add', '.gitattributes');
    git('commit', '-q', '-m', 'auto');
    fs.writeFileSync(path.join(session.cwd, 'w.txt'), 'a\r\nc\r\n');
    const ids = idsOf('w.txt');
    // hash-object --path would clean the CRLF and name another id: the raw hash is the diff's.
    const cleaned = execFileSync('git', ['-C', session.cwd, 'hash-object', '--path=w.txt', 'w.txt']).toString().trim();
    expect(cleaned).not.toBe(ids.newBlob);
    expect((await call({ oldPath: 'w.txt', newPath: 'w.txt', ...ids })).body).toMatchObject({ newContent: 'a\r\nc\r\n', unavailable: NONE });
  });

  it('an eol filter: CRLF bytes in the worktree hash as git cleans them, so the file is shown, never a false change', async () => {
    const { body } = await call(crlfFile());
    expect(body).toMatchObject({ newContent: 'a\r\nc\r\n', unavailable: NONE });
  });

  it('(3) with no raw match, the filtered hash runs through the agent side, on the bytes the route read: stdin, never a second open', async () => {
    const query = crlfFile();
    const execs = withExec((request) => {
      // The file changes after the read and before the hash: the hash and the text are still the one read's.
      if (verb(request) === 'hash-object') fs.writeFileSync(path.join(session.cwd, 'c.txt'), 'later\n');
      return null;
    });
    expect((await call(query)).body).toMatchObject({ newContent: 'a\r\nc\r\n', unavailable: NONE });
    const hashes = execs.filter((request) => verb(request) === 'hash-object');
    expect(hashes).toHaveLength(1);
    expect(hashes[0]).toMatchObject({ file: 'git', args: ['-C', session.cwd, 'hash-object', '--stdin', '--path=c.txt'] });
    expect(Buffer.from(hashes[0].input ?? '')).toEqual(Buffer.from('a\r\nc\r\n'));
  });

  it('the compare is the filtered hash\'s answer: the diff\'s id is a match, another id a change, a non-id git\'s failure', async () => {
    const ids = idsOf();
    editAfterDiff('a.txt', 'newer\n');
    withExec((request) => (verb(request) === 'hash-object' ? { stdout: `${ids.newBlob}\n`, stderr: '' } : null));
    expect((await call(both(ids))).body).toMatchObject({ newContent: 'newer\n', unavailable: NONE });
    withExec((request) => (verb(request) === 'hash-object' ? { stdout: `${'1'.repeat(40)}\n`, stderr: '' } : null));
    expect((await call(both(ids))).body.unavailable.new).toEqual({ reason: 'changed-since-diff' });
    withExec((request) => (verb(request) === 'hash-object' ? { stdout: 'many\n', stderr: '' } : null));
    expect((await call(both(ids))).body.unavailable.new).toEqual({ reason: 'git-failed' });
  });

  it('a filtered hash that does not run is a read failure with its code; one that times out is named as a timeout', async () => {
    const ids = idsOf();
    editAfterDiff('a.txt', 'newer\n');
    withExec((request) => (verb(request) === 'hash-object' ? Object.assign(new Error('x'), { code: 'EIO' }) : null));
    expect((await call(both(ids))).body.unavailable.new).toEqual({ reason: 'read-failed', code: 'EIO' });
    withExec((request) => (verb(request) === 'hash-object' ? Object.assign(new Error('x'), { code: 'ETIMEDOUT', killed: true }) : null));
    expect((await call(both(ids))).body.unavailable.new).toEqual({ reason: 'read-failed', code: 'ETIMEDOUT' });
  });

  it('a link side: its text is the blob, so the raw hash alone decides; a link moved after the diff is a change; git never runs', async () => {
    fs.symlinkSync('a.txt', path.join(session.cwd, 'l'));
    git('add', 'l');
    git('commit', '-q', '-m', 'link');
    fs.rmSync(path.join(session.cwd, 'l'));
    fs.symlinkSync('b.txt', path.join(session.cwd, 'l'));
    const ids = idsOf('l');
    let execs = withExec(() => null);
    expect((await call({ oldPath: 'l', newPath: 'l', ...ids })).body).toMatchObject({ oldContent: 'a.txt', newContent: 'b.txt', unavailable: NONE });
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
    fs.rmSync(path.join(session.cwd, 'l'));
    fs.symlinkSync('c.txt', path.join(session.cwd, 'l'));
    execs = withExec(() => null);
    expect((await call({ oldPath: 'l', newPath: 'l', ...ids })).body.unavailable.new).toEqual({ reason: 'changed-since-diff' });
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
  });

  it('a cwd in a subfolder: the filtered hash runs at the repo top, where the diff names the path from', async () => {
    fs.mkdirSync(path.join(session.cwd, 'sub'));
    fs.writeFileSync(path.join(session.cwd, 'sub', 'b.txt'), 'b\n');
    git('add', 'sub/b.txt');
    git('commit', '-q', '-m', 'b');
    fs.writeFileSync(path.join(session.cwd, 'sub', 'b.txt'), 'b2\n');
    const ids = idsOf('sub/b.txt');
    editAfterDiff('sub/b.txt', 'b3\n');
    const top = session.cwd;
    session.cwd = path.join(top, 'sub');
    const execs = withExec(() => null);
    expect((await call({ oldPath: 'sub/b.txt', newPath: 'sub/b.txt', ...ids })).body.unavailable.new).toEqual({ reason: 'changed-since-diff' });
    expect(execs.find((request) => verb(request) === 'hash-object')?.args).toEqual(['-C', top, 'hash-object', '--stdin', '--path=sub/b.txt']);
  });

  it('#222 r1 (2): over the frame bound with no raw match, the side reads as without ids: shown, and no git hash runs', async () => {
    const big = Buffer.alloc(FILTERED_HASH_MAX_BYTES + 1, 0x61);
    const ids = idsOf();
    editAfterDiff('a.txt', big);
    const execs = withExec(() => null);
    const { body } = await call(both(ids));
    expect(body.unavailable).toEqual(NONE);
    expect(body.newContent).toHaveLength(FILTERED_HASH_MAX_BYTES + 1);
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
  });

  it('#222 r1 (2): at the bound the filtered hash still runs', async () => {
    const ids = idsOf();
    editAfterDiff('a.txt', Buffer.alloc(FILTERED_HASH_MAX_BYTES, 0x61));
    const execs = withExec(() => null);
    expect((await call(both(ids))).body.unavailable.new).toEqual({ reason: 'changed-since-diff' });
    expect(execs.filter((request) => verb(request) === 'hash-object')).toHaveLength(1);
  });

  it('#222 r1 (6) M1: a side that is not shown (binary, over the limit) is not compared: no change is named for it', async () => {
    const ids = idsOf();
    editAfterDiff('a.txt', Buffer.from([0x61, 0x00, 0x62]));
    let execs = withExec(() => null);
    expect((await call(both(ids))).body).toMatchObject({ binary: true, unavailable: NONE });
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
    editAfterDiff('a.txt', Buffer.alloc(FILE_CONTENT_MAX_BYTES + 1, 0x61));
    execs = withExec(() => null);
    expect((await call(both(ids))).body.unavailable.new).toEqual({ reason: 'too-large', size: FILE_CONTENT_MAX_BYTES + 1 });
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
  });

  it('a ref side by id: one batch check (type and size), then the blob; never REF:path', async () => {
    const ids = idsOf();
    const execs = withExec(() => null);
    await call({ oldPath: 'a.txt', oldBlob: ids.oldBlob });
    const reads = execs.filter((request) => !isScopeRead(request));
    expect(reads.map((request) => request.args.slice(2))).toEqual([
      ['cat-file', '--batch-check=%(objecttype) %(objectsize)'],
      ['cat-file', 'blob', ids.oldBlob],
    ]);
    expect(String(reads[0].input)).toBe(`${ids.oldBlob}\n`);
  });

  it('a ref side by id over the limit: its size from the batch check, and the blob is never read', async () => {
    fs.writeFileSync(path.join(session.cwd, 'big.txt'), Buffer.alloc(FILE_CONTENT_MAX_BYTES + 2048, 0x61));
    git('add', 'big.txt');
    git('commit', '-q', '-m', 'big');
    fs.writeFileSync(path.join(session.cwd, 'big.txt'), 'small\n');
    const ids = idsOf('big.txt');
    const execs = withExec(() => null);
    expect((await call({ oldPath: 'big.txt', oldBlob: ids.oldBlob })).body.unavailable.old)
      .toEqual({ reason: 'too-large', size: FILE_CONTENT_MAX_BYTES + 2048 });
    expect(execs.some((request) => request.args.includes('blob'))).toBe(false);
  });

  it('(1) a well-formed id that is not the blob at the path (one git does not have): changed since the diff', async () => {
    expect((await call({ oldPath: 'a.txt', oldBlob: 'd'.repeat(40) })).body.unavailable.old).toEqual({ reason: 'changed-since-diff' });
  });

  it('(1) an id of something that is not a blob, at another path: changed since the diff, never read', async () => {
    const commit = git('rev-parse', 'HEAD').toString().trim();
    const tree = git('rev-parse', 'HEAD^{tree}').toString().trim();
    for (const id of [commit, tree]) {
      const execs = withExec(() => null);
      expect((await call({ oldPath: 'a.txt', oldBlob: id })).body.unavailable.old).toEqual({ reason: 'changed-since-diff' });
      expect(execs.some((request) => request.args.includes('blob') || request.args.includes('show') || request.args.includes(BATCH_ARG))).toBe(false);
    }
  });

  it('(1) an id that is at its path and is not a blob (a submodule entry): refused (400), never read', async () => {
    const commit = git('rev-parse', 'HEAD').toString().trim();
    git('update-index', '--add', '--cacheinfo', `160000,${commit},sub`);
    git('commit', '-q', '-m', 'sub');
    const execs = withExec(() => null);
    expect(await call({ oldPath: 'sub', oldBlob: commit })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    expect(execs.some((request) => request.args.includes('blob'))).toBe(false);
  });

  it.each([
    ['abbreviated', '422c2b7'],
    ['41 hex', 'a'.repeat(41)],
    ['upper case', 'A'.repeat(40)],
    ['not hex', 'g'.repeat(40)],
    ['an option', `--${'a'.repeat(38)}`],
    ['a ref name', 'HEAD'],
    ['the repo\'s other length (SHA-256 in a SHA-1 repo)', 'a'.repeat(64)],
  ])('(1) an id that is not full hex of the repo\'s length is refused (400): %s', async (_name, id) => {
    expect(await call({ oldPath: 'a.txt', newPath: 'a.txt', oldBlob: id })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    expect(await call({ oldPath: 'a.txt', newPath: 'a.txt', newBlob: id })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
  });

  it.each([
    ['a trailing newline', (id: string) => `${id}\n`],
    ['two ids', (id: string) => `${id} ${id}`],
    ['a leading space', (id: string) => ` ${id}`],
  ])('#222 r1 (6): an id with %s is refused (400)', async (_name, shape) => {
    const ids = idsOf();
    expect(await call({ oldPath: 'a.txt', oldBlob: shape(ids.oldBlob) })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    expect(await call({ newPath: 'a.txt', newBlob: shape(ids.newBlob) })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
  });

  it('#222 r1 (6): an annotated tag\'s id is not the blob at the path: changed since the diff (HEAD) or refused (400, a fixed ref), never read', async () => {
    git('tag', '-a', '-m', 'a tag', 'v1');
    const tag = git('rev-parse', 'v1').toString().trim();
    expect(git('cat-file', '-t', tag).toString().trim()).toBe('tag');
    const execs = withExec(() => null);
    expect((await call({ oldPath: 'a.txt', oldBlob: tag })).body.unavailable.old).toEqual({ reason: 'changed-since-diff' });
    const head = git('rev-parse', 'HEAD').toString().trim();
    expect(await call({ oldPath: 'a.txt', oldRef: head, oldBlob: tag })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    expect(execs.some((request) => request.args.includes('blob') || request.args.includes(BATCH_ARG))).toBe(false);
  });

  describe('#222 r1 (4): a fixed ref (a full commit id, as the history view sends) must name the id at the path', () => {
    const fixed = () => {
      const first = git('rev-parse', 'HEAD').toString().trim();
      git('commit', '-q', '-a', '-m', 'two');
      const second = git('rev-parse', 'HEAD').toString().trim();
      const blobOf = (spec: string) => git('rev-parse', spec).toString().trim();
      return { first, second, oldBlob: blobOf(`${first}:a.txt`), newBlob: blobOf(`${second}:a.txt`) };
    };

    it('the ids the commit names: both sides read', async () => {
      const f = fixed();
      expect((await call({ oldPath: 'a.txt', newPath: 'a.txt', oldRef: f.first, newRef: f.second, oldBlob: f.oldBlob, newBlob: f.newBlob })).body)
        .toMatchObject({ oldContent: 'old\n', newContent: 'new\n', unavailable: NONE });
    });

    it('an id that is not the ref\'s blob at the path is refused (400), and never read', async () => {
      const f = fixed();
      const execs = withExec(() => null);
      expect(await call({ oldPath: 'a.txt', oldRef: f.first, oldBlob: f.newBlob })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
      expect(execs.some((request) => request.args.includes('blob'))).toBe(false);
    });

    it('a path the fixed ref does not hold: refused (400), never read', async () => {
      const f = fixed();
      const execs = withExec(() => null);
      expect(await call({ oldPath: 'none.txt', oldRef: f.first, oldBlob: f.oldBlob })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
      expect(execs.some((request) => request.args.includes('blob'))).toBe(false);
    });

    it('the index is not asked for a fixed ref: the id at the path in the index only is refused (400)', async () => {
      const f = fixed();
      git('update-index', '--cacheinfo', `100644,${f.oldBlob},a.txt`);
      expect(await call({ oldPath: 'a.txt', oldRef: f.second, oldBlob: f.oldBlob })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    });

    it('a symbolic ref (HEAD) is checked at the path: the path\'s id in an older commit is changed since the diff', async () => {
      const f = fixed();
      expect((await call({ oldPath: 'a.txt', oldRef: 'HEAD', oldBlob: f.oldBlob })).body.unavailable.old).toEqual({ reason: 'changed-since-diff' });
    });
  });

  it('(1) two ids for one side (an array) are refused (400)', async () => {
    const ids = idsOf();
    expect(await call({ oldPath: 'a.txt', oldBlob: [ids.oldBlob, ids.oldBlob] as unknown as string }))
      .toMatchObject({ status: 400, body: { code: 'bad-request' } });
  });

  it('(1) the hash length is read once per request, and only when an id is given', async () => {
    const ids = idsOf();
    const isFormat = (request: IAgentExecRequest) => request.args.includes('--show-object-format');
    let execs = withExec(() => null);
    await call(both(ids));
    expect(execs.filter(isFormat)).toHaveLength(1);
    execs = withExec(() => null);
    await call({ oldPath: 'a.txt', newPath: 'a.txt' });
    expect(execs.filter(isFormat)).toHaveLength(0);
  });

  it('(1) a hash length that cannot be read leaves the sides with ids unavailable, never read by guess', async () => {
    const ids = idsOf();
    withExec((request) => (request.args.includes('--show-object-format') ? Object.assign(new Error('x'), { code: 'EIO' }) : null));
    expect((await call(both(ids))).body.unavailable).toEqual({ old: { reason: 'read-failed', code: 'EIO' }, new: { reason: 'read-failed', code: 'EIO' } });
    withExec((request) => (request.args.includes('--show-object-format') ? { stdout: 'md5\n', stderr: '' } : null));
    expect((await call(both(ids))).body.unavailable).toEqual({ old: { reason: 'git-failed' }, new: { reason: 'git-failed' } });
  });

  it('(1) the path rule still runs: a refused path is refused whatever the id, and the id is never looked up', async () => {
    fs.mkdirSync(path.join(root, 'outside'));
    fs.writeFileSync(path.join(root, 'outside', 'secret.txt'), 'new\n');
    fs.symlinkSync(path.join(root, 'outside'), path.join(session.cwd, 'sub'));
    const ids = idsOf();
    // The worktree path leads out of the repo; the id is the one its bytes hash to, and it does not help.
    const execs = withExec(() => null);
    const { body } = await call({ newPath: 'sub/secret.txt', newBlob: ids.newBlob });
    expect(body.newContent).toBe('');
    expect(body.unavailable.new?.reason).toMatch(/^refused-/);
    expect(execs.some((request) => verb(request) === 'hash-object')).toBe(false);
    // A ref path out of the repo is refused (#226 r1 (1)): the id beside it is never looked up.
    const refExecs = withExec(() => null);
    expect(await call({ oldPath: '../x', oldBlob: ids.oldBlob, newPath: 'a.txt' })).toMatchObject({ status: 400, body: { code: 'bad-request' } });
    expect(refExecs).toEqual([]);
  });

  it('(2) the all-zero id is no such side: no lookup, no read, whatever the path', async () => {
    const execs = withExec(() => null);
    expect((await call({ oldPath: 'a.txt', oldBlob: ZERO, newPath: 'a.txt', newBlob: ZERO })).body).toEqual({
      oldContent: '', newContent: '', truncated: false, binary: false, unavailable: NONE,
    });
    expect(execs).toEqual([]);
  });

  it('(2) an added file: the old side is the all-zero id, the new side is compared with its id', async () => {
    fs.writeFileSync(path.join(session.cwd, 'n.txt'), 'added\n');
    const id = execFileSync('git', ['-C', session.cwd, 'hash-object', '--path=n.txt', 'n.txt']).toString().trim();
    expect((await call({ oldPath: 'n.txt', oldBlob: ZERO, newPath: 'n.txt', newBlob: id })).body)
      .toMatchObject({ oldContent: '', newContent: 'added\n', unavailable: NONE });
  });
});

// #222 r1 (2): the filtered hash's stdin goes to the runner as base64 in one frame. The largest stdin the route gives it
// fits, with a long repo top and a long path; a stdin past the bound does not, and the route then never asks.
describe('the filtered hash fits one runner frame', () => {
  const request = (bytes: number, top = `/${'t'.repeat(4095)}`, rel = `${'p/'.repeat(8191)}f`) => ({
    file: 'git',
    args: ['-C', top, 'hash-object', '--stdin', `--path=${rel}`],
    input: Buffer.alloc(bytes, 0x61),
    env: { LC_ALL: 'C' },
    timeoutMs: 10_000,
    maxBuffer: 4096,
  });

  it('the largest stdin, a 4 KiB top and a 16 KiB path: one frame, as the runner encodes it', () => {
    const largest = request(FILTERED_HASH_MAX_BYTES);
    expect(execRequestFits(largest)).toBe(true);
    expect(encodeFrame({ ...execFrameOf(largest), id: Number.MAX_SAFE_INTEGER }).length).toBeLessThanOrEqual(MAX_FRAME_BYTES + 4);
  });

  it('a stdin that does not fit is refused by the same check', () => {
    expect(execRequestFits(request(Math.ceil((MAX_FRAME_BYTES * 3) / 4)))).toBe(false);
  });

  it('the bound is most of a frame: a text file under it is compared, never left as without ids', () => {
    expect(FILTERED_HASH_MAX_BYTES).toBeGreaterThan(700_000);
    expect(FILTERED_HASH_MAX_BYTES).toBeLessThan(FILE_CONTENT_MAX_BYTES);
  });
});
