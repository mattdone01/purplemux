import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';

// later_diff_denied_folders: on a scratch home (the test worker's own HOME) that is a git repo, the diff views carry no
// file of the server's state folder: the local diff (untracked and tracked), its change hash, the history diff and the
// file view's ref side. A repo the file view's rule cannot read is refused with a reason, never read.

const session = vi.hoisted(() => ({ cwd: '' }));
vi.mock('@/lib/tmux', () => ({
  hasSession: async () => true,
  getSessionCwd: async () => session.cwd,
}));

const { default: diffHandler } = await import('@/pages/api/layout/diff');
const { default: commitHandler } = await import('@/pages/api/layout/commit-diff');
const { default: fileHandler } = await import('@/pages/api/layout/file-content');
const { repoFiltersOff } = await import('@/lib/diff-scope-read');

interface IDiffAnswer {
  isGitRepo: boolean;
  diff: string;
  hash: string;
  withheld?: boolean;
  refused?: string;
  repoRoot?: string;
}

const call = async <T,>(handler: (req: NextApiRequest, res: NextApiResponse) => unknown, query: Record<string, string>): Promise<{ status: number; body: T }> => {
  const state = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(body: unknown) { state.body = body; return this; },
    setHeader() { return this; },
  };
  await handler({ method: 'GET', query: { session: 's', ...query } } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { status: state.status, body: state.body as T };
};

const MARK = 'state-value-9f2e';
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' }).toString();
const initRepo = (dir: string) => {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'test');
};
const namesOf = (diff: string) => diff.split('\n').filter((line) => line.startsWith('diff --git')).map((line) => line.split(' b/')[1]);

let home: string;
let state: string;
let before: ReturnType<typeof agentSide>;
const made: string[] = [];
const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  made.push(file);
};
const scratch = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

beforeEach(() => {
  before = agentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
  home = fs.realpathSync(os.homedir());
  state = path.join(home, '.purplemux');
  write(path.join(state, 'probe-state.json'), `{"v":"${MARK}"}\n`);
  write(path.join(home, 'code', 'a.txt'), 'one\n');
});

afterEach(() => {
  setAgentSide(before);
  delete process.env.PMUX_AGENT_USER;
  fs.rmSync(path.join(home, '.git'), { recursive: true, force: true });
  for (const file of made.splice(0).reverse()) fs.rmSync(file, { recursive: true, force: true });
});

describe('a home-level repo, single-user', () => {
  beforeEach(() => {
    initRepo(home);
    git(home, 'add', 'code/a.txt');
    git(home, 'commit', '-q', '-m', 'one');
    session.cwd = path.join(home, 'code');
  });

  it('an untracked state file is not in the diff; an untracked file beside it is; the answer says some files are withheld', async () => {
    write(path.join(home, 'code', 'new.txt'), 'new\n');
    const { status, body } = await call<IDiffAnswer>(diffHandler, {});
    expect(status).toBe(200);
    expect(body.diff).not.toContain(MARK);
    expect(namesOf(body.diff)).toEqual(['code/new.txt']);
    expect(body.withheld).toBe(true);
  });

  it('a tracked state file that changed is not in the diff', async () => {
    git(home, 'add', '.purplemux/probe-state.json');
    git(home, 'commit', '-q', '-m', 'state');
    write(path.join(state, 'probe-state.json'), `{"v":"${MARK}-2"}\n`);
    fs.writeFileSync(path.join(home, 'code', 'a.txt'), 'two\n');
    const { body } = await call<IDiffAnswer>(diffHandler, {});
    expect(body.diff).not.toContain(MARK);
    expect(namesOf(body.diff)).toEqual(['code/a.txt']);
  });

  it('a change in the state folder does not move the change hash; a change beside it does', async () => {
    const first = (await call<IDiffAnswer>(diffHandler, { hashOnly: 'true' })).body.hash;
    write(path.join(state, 'other-state.json'), 'x\n');
    expect((await call<IDiffAnswer>(diffHandler, { hashOnly: 'true' })).body.hash).toBe(first);
    fs.writeFileSync(path.join(home, 'code', 'a.txt'), 'two\n');
    expect((await call<IDiffAnswer>(diffHandler, { hashOnly: 'true' })).body.hash).not.toBe(first);
  });

  it('a HOME reached through a link: the state folder is left out by its real path, which git names the top by', async () => {
    const link = path.join(scratch('diff-denied-link-'), 'home');
    fs.symlinkSync(home, link);
    const saved = process.env.HOME;
    process.env.HOME = link;
    try {
      session.cwd = path.join(link, 'code');
      const { body } = await call<IDiffAnswer>(diffHandler, {});
      expect(body.repoRoot).toBe(home);
      expect(body.diff).not.toContain(MARK);
      expect(body.withheld).toBe(true);
    } finally {
      process.env.HOME = saved;
    }
  });

  it('the state folder is left out whatever the case of its name, in the diff and on a ref side, even when the repo says case counts (#226 r2)', async () => {
    git(home, 'config', 'core.ignorecase', 'false');
    write(path.join(home, '.PURPLEMUX', 'probe-case.json'), `{"v":"${MARK}-case"}\n`);
    made.push(path.join(home, '.PURPLEMUX'));
    expect((await call<IDiffAnswer>(diffHandler, {})).body.diff).not.toContain(MARK);
    git(home, 'add', '.PURPLEMUX/probe-case.json');
    git(home, 'commit', '-q', '-m', 'case');
    const side = await call<{ unavailable: { old: { reason: string } | null } }>(fileHandler, { oldPath: '.PURPLEMUX/probe-case.json', oldRef: 'HEAD' });
    expect(side.body.unavailable.old?.reason).toBe('refused-outside');
    expect(JSON.stringify(side.body)).not.toContain(MARK);
  });

  it('a folder in the state folder that differs from the workspaces folder only in case is left out (#226 r3 probe P9)', async () => {
    write(path.join(state, 'WORKSPACES', 'probe-p9.json'), `{"v":"${MARK}-p9"}\n`);
    made.push(path.join(state, 'WORKSPACES'));
    const { body } = await call<IDiffAnswer>(diffHandler, {});
    expect(body.diff).not.toContain(MARK);
    expect(body.withheld).toBe(true);
    git(home, 'add', '-f', '.purplemux/WORKSPACES/probe-p9.json');
    git(home, 'commit', '-q', '-m', 'p9');
    const hash = git(home, 'rev-parse', 'HEAD').trim();
    const history = await call<IDiffAnswer>(commitHandler, { hash });
    expect(history.body.diff).not.toContain(MARK);
    expect(history.body.withheld).toBe(true);
    const side = await call<{ unavailable: { old: { reason: string } | null } }>(fileHandler, { oldPath: '.purplemux/WORKSPACES/probe-p9.json', oldRef: 'HEAD' });
    expect(side.body.unavailable.old?.reason).toBe('refused-outside');
    expect(JSON.stringify(side.body)).not.toContain(MARK);
  });

  it('a file in the workspaces folder is read, as the file view reads it in a single-user install', async () => {
    write(path.join(state, 'workspaces', 'w-probe', 'note.md'), 'ws note\n');
    const { body } = await call<IDiffAnswer>(diffHandler, {});
    expect(namesOf(body.diff)).toContain('.purplemux/workspaces/w-probe/note.md');
    expect(body.diff).not.toContain(MARK);
  });

  it('the history diff leaves the state file out of a commit that added it', async () => {
    fs.writeFileSync(path.join(home, 'code', 'a.txt'), 'two\n');
    git(home, 'add', 'code/a.txt', '.purplemux/probe-state.json');
    git(home, 'commit', '-q', '-m', 'both');
    const hash = git(home, 'rev-parse', 'HEAD').trim();
    const { status, body } = await call<IDiffAnswer>(commitHandler, { hash });
    expect(status).toBe(200);
    expect(body.diff).not.toContain(MARK);
    expect(namesOf(body.diff)).toEqual(['code/a.txt']);
    expect(body.withheld).toBe(true);
  });

  // #226 r1 (6): the line matches the commit: withheld only when the commit touched a left-out path.
  it('the history says withheld only for a commit that touched a left-out path', async () => {
    fs.writeFileSync(path.join(home, 'code', 'a.txt'), 'two\n');
    git(home, 'commit', '-q', '-a', '-m', 'beside only');
    const beside = await call<IDiffAnswer>(commitHandler, { hash: git(home, 'rev-parse', 'HEAD').trim() });
    expect(namesOf(beside.body.diff)).toEqual(['code/a.txt']);
    expect(beside.body.withheld).toBe(false);
    git(home, 'add', '.purplemux/probe-state.json');
    git(home, 'commit', '-q', '-m', 'state only');
    const stateOnly = await call<IDiffAnswer>(commitHandler, { hash: git(home, 'rev-parse', 'HEAD').trim() });
    expect(stateOnly.body.diff).toBe('');
    expect(stateOnly.body.withheld).toBe(true);
  });

  it('the history: a commit that touched only the re-read workspaces folder is not withheld', async () => {
    write(path.join(state, 'workspaces', 'w-probe', 'note.md'), 'ws note\n');
    git(home, 'add', '.purplemux/workspaces/w-probe/note.md');
    git(home, 'commit', '-q', '-m', 'ws');
    const answer = await call<IDiffAnswer>(commitHandler, { hash: git(home, 'rev-parse', 'HEAD').trim() });
    expect(namesOf(answer.body.diff)).toEqual(['.purplemux/workspaces/w-probe/note.md']);
    expect(answer.body.withheld).toBe(false);
  });

  it('the history diff of a root commit (git show) leaves it out too', async () => {
    fs.rmSync(path.join(home, '.git'), { recursive: true, force: true });
    initRepo(home);
    git(home, 'add', 'code/a.txt', '.purplemux/probe-state.json');
    git(home, 'commit', '-q', '-m', 'root');
    const { body } = await call<IDiffAnswer>(commitHandler, { hash: git(home, 'rev-parse', 'HEAD').trim() });
    expect(body.diff).not.toContain(MARK);
    expect(namesOf(body.diff)).toEqual(['code/a.txt']);
  });

  it('the file view refuses a state file on a ref side, and reads a file beside it', async () => {
    git(home, 'add', '.purplemux/probe-state.json');
    git(home, 'commit', '-q', '-m', 'state');
    const denied = await call<{ oldContent: string; unavailable: { old: { reason: string } | null } }>(fileHandler, {
      oldPath: '.purplemux/probe-state.json', newPath: '.purplemux/probe-state.json', oldRef: 'HEAD', newRef: 'HEAD',
    });
    expect(denied.status).toBe(200);
    expect(denied.body.oldContent).toBe('');
    expect(denied.body.unavailable.old?.reason).toBe('refused-outside');
    expect(JSON.stringify(denied.body)).not.toContain(MARK);
    const beside = await call<{ oldContent: string }>(fileHandler, { oldPath: 'code/a.txt', newPath: 'code/a.txt', oldRef: 'HEAD', newRef: 'HEAD' });
    expect(beside.body.oldContent).toBe('one\n');
  });

  it('a ref side with a blob id at a left-out path is refused before the id is read; an id beside it reads', async () => {
    git(home, 'add', '.purplemux/probe-state.json');
    git(home, 'commit', '-q', '-m', 'state');
    const id = git(home, 'rev-parse', 'HEAD:.purplemux/probe-state.json').trim();
    const denied = await call<{ oldContent: string; unavailable: { old: { reason: string } | null } }>(fileHandler, {
      oldPath: '.purplemux/probe-state.json', oldRef: 'HEAD', oldBlob: id, newPath: '.purplemux/probe-state.json', newRef: 'HEAD', newBlob: id,
    });
    expect(denied.status).toBe(200);
    expect(denied.body.unavailable.old?.reason).toBe('refused-outside');
    expect(JSON.stringify(denied.body)).not.toContain(MARK);
    const besideId = git(home, 'rev-parse', 'HEAD:code/a.txt').trim();
    const beside = await call<{ oldContent: string }>(fileHandler, {
      oldPath: 'code/a.txt', oldRef: 'HEAD', oldBlob: besideId, newPath: 'code/a.txt', newRef: 'HEAD', newBlob: besideId,
    });
    expect(beside.body.oldContent).toBe('one\n');
  });
});

describe('an id paired with an allowed path is read only when it is that path\'s blob (the lead\'s ruling on #226)', () => {
  type TFile = { status: number; body: { oldContent: string; unavailable: { old: { reason: string } | null }; code?: string } };
  const ask = (ref: string, id: string) =>
    call<TFile['body']>(fileHandler, { oldPath: 'code/a.txt', oldRef: ref, oldBlob: id, newPath: 'code/a.txt', newRef: ref, newBlob: id });

  beforeEach(() => {
    initRepo(home);
    git(home, 'add', 'code/a.txt', '.purplemux/probe-state.json');
    git(home, 'commit', '-q', '-m', 'one');
    session.cwd = path.join(home, 'code');
  });

  it('the id of a left-out blob: changed since the diff under HEAD, refused (400) under a fixed ref; never read', async () => {
    const id = git(home, 'rev-parse', 'HEAD:.purplemux/probe-state.json').trim();
    const underHead = await ask('HEAD', id);
    expect(underHead.body.unavailable.old).toEqual({ reason: 'changed-since-diff' });
    expect(JSON.stringify(underHead.body)).not.toContain(MARK);
    const underFixed = await ask(git(home, 'rev-parse', 'HEAD').trim(), id);
    expect(underFixed.status).toBe(400);
    expect(JSON.stringify(underFixed.body)).not.toContain(MARK);
  });

  it('the id of a blob that lives only in history: changed since the diff under HEAD, refused (400) under a fixed ref; never read', async () => {
    write(path.join(home, 'code', 'old.txt'), `${MARK}-history\n`);
    git(home, 'add', 'code/old.txt');
    git(home, 'commit', '-q', '-m', 'old');
    const id = git(home, 'rev-parse', 'HEAD:code/old.txt').trim();
    git(home, 'rm', '-q', 'code/old.txt');
    git(home, 'commit', '-q', '-m', 'gone');
    const underHead = await ask('HEAD', id);
    expect(underHead.body.unavailable.old).toEqual({ reason: 'changed-since-diff' });
    expect(JSON.stringify(underHead.body)).not.toContain(MARK);
    const underFixed = await ask(git(home, 'rev-parse', 'HEAD').trim(), id);
    expect(underFixed.status).toBe(400);
    expect(JSON.stringify(underFixed.body)).not.toContain(MARK);
  });

  // #226 r1 follow-up (P4): every object spec is built from one canonical path. A path that starts with a stage number
  // is a name, never the index's stage, and a `./` path is refused, on HEAD, the index and a fixed ref, with and without an id.
  it('a path that starts with a stage number names no state blob through the index, with or without an id', async () => {
    const id = git(home, 'rev-parse', 'HEAD:.purplemux/probe-state.json').trim();
    const head = git(home, 'rev-parse', 'HEAD').trim();
    const staged = '0:.purplemux/probe-state.json';
    const answers = [
      await call<TFile['body']>(fileHandler, { oldPath: staged, oldRef: 'HEAD', oldBlob: id }),
      await call<TFile['body']>(fileHandler, { oldPath: staged, oldRef: 'HEAD' }),
      await call<TFile['body']>(fileHandler, { oldPath: staged, oldRef: head, oldBlob: id }),
      await call<TFile['body']>(fileHandler, { oldPath: staged, oldRef: head }),
    ];
    for (const answer of answers) expect(JSON.stringify(answer.body)).not.toContain(MARK);
    expect(answers[0].body.unavailable.old).toEqual({ reason: 'changed-since-diff' });
    expect(answers[1].body.unavailable.old).toEqual({ reason: 'not-in-ref' });
    expect(answers[2].status).toBe(400);
    expect(answers[3].body.unavailable.old).toEqual({ reason: 'not-in-ref' });
  });

  it('a ./ path is refused (400) on HEAD and a fixed ref, with and without an id', async () => {
    const id = git(home, 'rev-parse', 'HEAD:.purplemux/probe-state.json').trim();
    const head = git(home, 'rev-parse', 'HEAD').trim();
    const queries: Record<string, string>[] = [
      { oldPath: './.purplemux/probe-state.json', oldRef: 'HEAD', oldBlob: id },
      { oldPath: './.purplemux/probe-state.json', oldRef: 'HEAD' },
      { oldPath: './code/a.txt', oldRef: head, oldBlob: id },
      { oldPath: './code/a.txt', oldRef: head },
    ];
    for (const query of queries) {
      const answer = await call<TFile['body']>(fileHandler, query);
      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).not.toContain(MARK);
    }
  });

  it('an index-only file: its staged id reads under HEAD', async () => {
    write(path.join(home, 'code', 'staged.txt'), 'staged\n');
    git(home, 'add', 'code/staged.txt');
    const id = git(home, 'rev-parse', ':0:code/staged.txt').trim();
    expect((await call<TFile['body']>(fileHandler, { oldPath: 'code/staged.txt', oldRef: 'HEAD', oldBlob: id })).body.oldContent).toBe('staged\n');
  });

  it('the path\'s own id reads, under HEAD and under a fixed ref', async () => {
    const id = git(home, 'rev-parse', 'HEAD:code/a.txt').trim();
    expect((await ask('HEAD', id)).body.oldContent).toBe('one\n');
    expect((await ask(git(home, 'rev-parse', 'HEAD').trim(), id)).body.oldContent).toBe('one\n');
  });
});

describe('a repo the rule cannot read is refused', () => {
  it('a repo elsewhere whose core.worktree is the home (the cwd outside the top): refused, outside, on all three', async () => {
    const repo = scratch('diff-denied-wt-');
    initRepo(repo);
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
    const hash = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'config', 'core.worktree', home);
    session.cwd = repo;
    const diff = await call<IDiffAnswer>(diffHandler, {});
    expect(diff.status).toBe(200);
    expect(diff.body).toMatchObject({ isGitRepo: true, refused: 'outside', diff: '' });
    expect(JSON.stringify(diff.body)).not.toContain(MARK);
    expect((await call<IDiffAnswer>(diffHandler, { hashOnly: 'true' })).body).toMatchObject({ refused: 'outside', hash: '' });
    const history = await call<IDiffAnswer>(commitHandler, { hash });
    expect(history.body).toMatchObject({ refused: 'outside', diff: '' });
    const file = await call<{ unavailable: { old: { reason: string } | null } }>(fileHandler, {
      oldPath: '.purplemux/probe-state.json', newPath: '.purplemux/probe-state.json', oldRef: 'HEAD', newRef: 'HEAD',
    });
    expect(file.body.unavailable.old?.reason).toBe('refused-outside');
  });

  it('a repo inside the state folder: refused, denied-repo', async () => {
    const repo = path.join(state, 'probe-repo');
    fs.mkdirSync(repo, { recursive: true });
    made.push(repo);
    initRepo(repo);
    write(path.join(repo, 'x.txt'), `${MARK}\n`);
    session.cwd = repo;
    const { body } = await call<IDiffAnswer>(diffHandler, {});
    expect(body).toMatchObject({ isGitRepo: true, refused: 'denied-repo', diff: '' });
  });

  it('with an agent user the server home is denied: a home repo is refused', async () => {
    initRepo(home);
    git(home, 'add', 'code/a.txt');
    git(home, 'commit', '-q', '-m', 'one');
    session.cwd = path.join(home, 'code');
    process.env.PMUX_AGENT_USER = 'probe-agent';
    const { body } = await call<IDiffAnswer>(diffHandler, {});
    expect(body).toMatchObject({ refused: 'denied-repo', diff: '' });
  });
});

// #226 r1 (3): repo config cannot add content to a diff the panel runs: a submodule's own diff, an external diff and a
// textconv driver are off (`--submodule=short --no-ext-diff --no-textconv`) on the local diff, its hash and the history.
describe('repo config adds no content to a diff', () => {
  it('a submodule whose worktree is the state folder, with diff.submodule=diff: no state content in the local diff', async () => {
    const top = scratch('diff-denied-sub-');
    initRepo(top);
    const sub = path.join(top, 'sub');
    fs.mkdirSync(sub);
    initRepo(sub);
    fs.writeFileSync(path.join(sub, 'probe-state.json'), 'committed\n');
    git(sub, 'add', 'probe-state.json');
    git(sub, 'commit', '-q', '-m', 'sub');
    git(top, 'add', 'sub');
    git(top, 'commit', '-q', '-m', 'top');
    git(sub, 'config', 'core.worktree', state);
    git(top, 'config', 'diff.submodule', 'diff');
    session.cwd = top;
    const { status, body } = await call<IDiffAnswer>(diffHandler, {});
    expect(status).toBe(200);
    expect(body.diff).not.toContain(MARK);
  });

  it('a textconv driver and an external diff that print a state file: neither runs, on the local diff and the history', async () => {
    const top = scratch('diff-denied-conv-');
    initRepo(top);
    fs.writeFileSync(path.join(top, '.gitattributes'), '*.txt diff=probe\n');
    fs.writeFileSync(path.join(top, 'a.txt'), 'one\n');
    git(top, 'add', '.gitattributes', 'a.txt');
    git(top, 'commit', '-q', '-m', 'one');
    const printState = `cat '${path.join(state, 'probe-state.json')}'; true`;
    git(top, 'config', 'diff.probe.textconv', printState);
    fs.writeFileSync(path.join(top, 'a.txt'), 'two\n');
    session.cwd = top;
    expect((await call<IDiffAnswer>(diffHandler, {})).body.diff).not.toContain(MARK);
    git(top, 'commit', '-q', '-a', '-m', 'two');
    const hash = git(top, 'rev-parse', 'HEAD').trim();
    expect((await call<IDiffAnswer>(commitHandler, { hash })).body.diff).not.toContain(MARK);
    git(top, 'config', 'diff.external', printState);
    fs.writeFileSync(path.join(top, 'a.txt'), 'three\n');
    expect((await call<IDiffAnswer>(diffHandler, {})).body.diff).not.toContain(MARK);
    expect((await call<IDiffAnswer>(commitHandler, { hash })).body.diff).not.toContain(MARK);
  });
});

// #226 r2 (probe P5): a filter driver of the repo's own config runs on the worktree content git diffs, so it can print
// any file. Every diff and status run turns each one off; the user's own drivers (global, such as lfs) keep working.
describe('the repo\'s own filter drivers are off', () => {
  const filtered = () => {
    const top = scratch('diff-denied-filter-');
    initRepo(top);
    fs.writeFileSync(path.join(top, '.gitattributes'), '*.txt filter=Probe\n');
    fs.writeFileSync(path.join(top, 'a.txt'), 'one\n');
    git(top, 'add', '.gitattributes', 'a.txt');
    git(top, 'commit', '-q', '-m', 'one');
    git(top, 'config', 'filter.Probe.clean', `cat '${path.join(state, 'probe-state.json')}'`);
    git(top, 'config', 'filter.Probe.required', 'true');
    session.cwd = top;
    return top;
  };

  it('a clean filter that reads a state file: not in the local diff, a new file\'s diff or the history, and the read works', async () => {
    const top = filtered();
    fs.writeFileSync(path.join(top, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(top, 'b.txt'), 'new\n');
    const { status, body } = await call<IDiffAnswer>(diffHandler, {});
    expect(status).toBe(200);
    expect(namesOf(body.diff)).toEqual(['a.txt', 'b.txt']);
    expect(body.diff).toContain('+two');
    expect(body.diff).toContain('+new');
    expect(body.diff).not.toContain(MARK);
    // The test's own add runs with the driver off, so the commit holds no state (committed content is the repo's own).
    const off = ['-c', 'filter.Probe.clean=', '-c', 'filter.Probe.required=false'];
    git(top, ...off, 'add', 'a.txt', 'b.txt');
    git(top, ...off, 'commit', '-q', '-m', 'two');
    const hash = git(top, 'rev-parse', 'HEAD').trim();
    const history = await call<IDiffAnswer>(commitHandler, { hash });
    expect(history.status).toBe(200);
    expect(history.body.diff).not.toContain(MARK);
  });

  it('the hash: a state change through the filter does not move it', async () => {
    const top = filtered();
    fs.writeFileSync(path.join(top, 'a.txt'), 'two\n');
    const first = (await call<IDiffAnswer>(diffHandler, { hashOnly: 'true' })).body.hash;
    // Two lines where one was: through the filter, the shortstat would count it.
    write(path.join(state, 'probe-state.json'), `{"v":"${MARK}"}\n{"n":"two"}\n`);
    expect((await call<IDiffAnswer>(diffHandler, { hashOnly: 'true' })).body.hash).toBe(first);
  });

  it('a driver whose name holds "=" cannot be turned off: a read failure, and nothing is read', async () => {
    const top = filtered();
    git(top, 'config', 'filter.a=b.clean', 'cat /dev/null');
    fs.writeFileSync(path.join(top, 'a.txt'), 'two\n');
    const { status, body } = await call<IDiffAnswer & { error?: string }>(diffHandler, {});
    expect(status).toBe(500);
    expect(JSON.stringify(body)).not.toContain(MARK);
    git(top, 'commit', '-q', '--allow-empty', '-m', 'e');
    const hash = git(top, 'rev-parse', 'HEAD').trim();
    const history = await call<IDiffAnswer>(commitHandler, { hash });
    expect(history.status).toBe(500);
  });
});

describe('repoFiltersOff: the options that turn off each driver the repo defines', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('none in the repo: no options', async () => {
    const top = scratch('diff-denied-nofilter-');
    initRepo(top);
    expect(await repoFiltersOff(top)).toEqual([]);
  });

  it('each local and worktree driver once, its name as written (a bare key too); a global driver is kept', async () => {
    const top = scratch('diff-denied-filters-');
    initRepo(top);
    const global = path.join(top, '..', `${path.basename(top)}.gitconfig`);
    fs.writeFileSync(global, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n');
    made.push(global);
    vi.stubEnv('GIT_CONFIG_GLOBAL', global);
    git(top, 'config', 'filter.Mixed.Case.clean', 'x');
    git(top, 'config', 'filter.Mixed.Case.smudge', 'y');
    fs.appendFileSync(path.join(top, '.git', 'config'), '[filter "bare"]\n\tprocess\n');
    git(top, 'config', 'extensions.worktreeConfig', 'true');
    git(top, 'config', '--worktree', 'filter.wt.process', 'z');
    const off = await repoFiltersOff(top);
    const names = (field: string) => off.filter((arg) => arg.endsWith(`.${field}`)).map((arg) => arg.slice('filter.'.length, -`.${field}`.length));
    expect(names('clean=')).toEqual(['Mixed.Case', 'bare', 'wt']);
    expect(names('process=')).toEqual(['Mixed.Case', 'bare', 'wt']);
    expect(names('required=false')).toEqual(['Mixed.Case', 'bare', 'wt']);
    expect(off.filter((arg) => arg === '-c')).toHaveLength(9);
    expect(off.join(' ')).not.toContain('lfs');
  });

  it('a git failure rejects: the caller answers a read failure, never the content', async () => {
    await expect(repoFiltersOff(path.join(scratch('diff-denied-gone-'), 'missing'))).rejects.toThrow();
  });
});

describe('a repo with no denied folder under its top', () => {
  it('reads as before: no pathspec, nothing withheld', async () => {
    const repo = scratch('diff-denied-plain-');
    initRepo(repo);
    write(path.join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'one');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    session.cwd = repo;
    const { body } = await call<IDiffAnswer>(diffHandler, {});
    expect(namesOf(body.diff)).toEqual(['a.txt']);
    expect(body.withheld).toBe(false);
    expect(body.refused).toBeUndefined();
  });
});
