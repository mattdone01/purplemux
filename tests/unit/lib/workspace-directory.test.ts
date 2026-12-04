import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { createWorkspaceDirectory, statWorkspaceDirectory } from '@/lib/workspace-directory';

// S5b2: a workspace's project directory is read and made through the agent side, with its path resolved first.

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-directory-'));
});

afterEach(async () => {
  setAgentSide(null);
  await fs.rm(dir, { recursive: true, force: true });
});

describe('statWorkspaceDirectory', () => {
  it('tells a directory, a file and nothing apart', async () => {
    await fs.writeFile(path.join(dir, 'file'), '');
    expect(await statWorkspaceDirectory(dir)).toBe('directory');
    expect(await statWorkspaceDirectory(path.join(dir, 'file'))).toBe('file');
    expect(await statWorkspaceDirectory(path.join(dir, 'missing'))).toBe('missing');
  });

  it('resolves the path first, so /a//b is the directory /a/b', async () => {
    await fs.mkdir(path.join(dir, 'proj'));
    expect(await statWorkspaceDirectory(`${dir}//proj/`)).toBe('directory');
  });
});

describe('createWorkspaceDirectory', () => {
  it('makes the directory and its parents through the agent side, at the resolved path', async () => {
    const made: string[] = [];
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      files: { ...LOCAL_AGENT_SIDE.files, mkdir: async (target, options) => { made.push(target); await LOCAL_AGENT_SIDE.files.mkdir(target, options); } },
    });
    await createWorkspaceDirectory(`${dir}//a/b`);
    expect(made).toEqual([path.join(dir, 'a', 'b')]);
    expect(await statWorkspaceDirectory(path.join(dir, 'a', 'b'))).toBe('directory');
  });
});
