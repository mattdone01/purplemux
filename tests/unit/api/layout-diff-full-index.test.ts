import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { parseMultiFileDiff } from '@/lib/parse-git-diff';

// later_diff_blob_ids: every diff the view reads names the full blob id of each side (`--full-index`), so the file view
// reads the blob the hunks were made from: the local diff (tracked and untracked files) and the history's diffs.

const session = vi.hoisted(() => ({ cwd: '' }));
vi.mock('@/lib/tmux', () => ({
  hasSession: async () => true,
  getSessionCwd: async () => session.cwd,
}));

const { default: diffHandler } = await import('@/pages/api/layout/diff');
const { default: commitHandler } = await import('@/pages/api/layout/commit-diff');

const call = async (handler: typeof diffHandler, query: Record<string, string>): Promise<{ status: number; body: { diff: string } }> => {
  const state = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(body: unknown) { state.body = body; return this; },
    setHeader() { return this; },
  };
  await handler({ method: 'GET', query: { session: 's', ...query } } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { status: state.status, body: state.body as { diff: string } };
};

const git = (...args: string[]) => execFileSync('git', ['-C', session.cwd, ...args], { stdio: 'pipe' }).toString();
const blobOf = (spec: string) => git('rev-parse', spec).trim();
const hashOf = (file: string) => git('hash-object', '--path', file, file).trim();

let before: ReturnType<typeof agentSide>;

beforeEach(() => {
  before = agentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
  session.cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'layout-diff-ids-')));
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'one');
});

afterEach(() => {
  setAgentSide(before);
  fs.rmSync(session.cwd, { recursive: true, force: true });
});

describe('the diffs carry full blob ids', () => {
  it('the local diff: a tracked file names its HEAD blob and its worktree hash; an untracked file names its hash', async () => {
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'two\n');
    fs.writeFileSync(path.join(session.cwd, 'u.txt'), 'new\n');
    const { status, body } = await call(diffHandler, {});
    expect(status).toBe(200);
    const files = parseMultiFileDiff(body.diff);
    expect(files.map((file) => [file.newName, file.oldBlob, file.newBlob])).toEqual([
      ['a.txt', blobOf('HEAD:a.txt'), hashOf('a.txt')],
      ['u.txt', null, hashOf('u.txt')],
    ]);
  });

  it('the history: a root commit (git show) and a later commit (git diff parent..commit) name both blobs', async () => {
    const first = blobOf('HEAD');
    fs.writeFileSync(path.join(session.cwd, 'a.txt'), 'two\n');
    git('commit', '-q', '-a', '-m', 'two');
    const second = blobOf('HEAD');

    const root = parseMultiFileDiff((await call(commitHandler, { hash: first })).body.diff);
    expect(root.map((file) => [file.oldBlob, file.newBlob])).toEqual([[null, blobOf(`${first}:a.txt`)]]);
    const later = parseMultiFileDiff((await call(commitHandler, { hash: second })).body.diff);
    expect(later.map((file) => [file.oldBlob, file.newBlob])).toEqual([[blobOf(`${first}:a.txt`), blobOf(`${second}:a.txt`)]]);
  });
});
