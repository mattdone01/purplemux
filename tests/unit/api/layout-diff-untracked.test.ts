import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';

// #209 r1 (5), the lead's ruling: the diff keeps paths from the repo top, and untracked files are listed at the repo top.
// `git status --porcelain` names paths from the top whatever the cwd, so their diff runs there too: from a cwd in a
// subfolder, every untracked file is in the diff, with the path the file view then reads.

const session = vi.hoisted(() => ({ cwd: '' }));
vi.mock('@/lib/tmux', () => ({
  hasSession: async () => true,
  getSessionCwd: async () => session.cwd,
}));

const { default: handler } = await import('@/pages/api/layout/diff');

const call = async (): Promise<{ status: number; body: { diff: string; repoRoot: string } }> => {
  const state = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.status = code; return this; },
    json(body: unknown) { state.body = body; return this; },
    setHeader() { return this; },
  };
  await handler({ method: 'GET', query: { session: 's' } } as unknown as NextApiRequest, res as unknown as NextApiResponse);
  return { status: state.status, body: state.body as { diff: string; repoRoot: string } };
};

let root: string;
let before: ReturnType<typeof agentSide>;

beforeEach(() => {
  before = agentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'layout-diff-')));
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  fs.mkdirSync(path.join(root, 'sub'));
  fs.mkdirSync(path.join(root, 'other'));
  fs.writeFileSync(path.join(root, 'other', 'tracked.txt'), 'one\n');
  git('add', 'other/tracked.txt');
  git('commit', '-q', '-m', 'one');
});

afterEach(() => {
  setAgentSide(before);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('GET /api/layout/diff: untracked files', () => {
  it('from a cwd in a subfolder, every untracked file is in the diff, named from the repo top', async () => {
    fs.writeFileSync(path.join(root, 'other', 'new.txt'), 'in other\n');
    fs.writeFileSync(path.join(root, 'sub', 'mine.txt'), 'in sub\n');
    fs.writeFileSync(path.join(root, 'other', 'tracked.txt'), 'two\n');
    session.cwd = path.join(root, 'sub');
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.repoRoot).toBe(root);
    expect(body.diff).toContain('+++ b/other/new.txt');
    expect(body.diff).toContain('+in other');
    expect(body.diff).toContain('+++ b/sub/mine.txt');
    expect(body.diff).toContain('+in sub');
    expect(body.diff).toContain('+++ b/other/tracked.txt');
  });

  it('from the repo top, the same', async () => {
    fs.writeFileSync(path.join(root, 'other', 'new.txt'), 'in other\n');
    session.cwd = root;
    expect((await call()).body.diff).toContain('+++ b/other/new.txt');
  });
});
