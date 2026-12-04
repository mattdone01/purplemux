import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setAgentSide, type IAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { agentRealOfDeepest } from '@/lib/agent-real-path';

// S5b2-2d part 7c: the real path of an agents' folder or file comes from the agent side, never from the server's fs.

let scratch = '';

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-agent-real-')));
});

afterEach(() => {
  setAgentSide(LOCAL_AGENT_SIDE);
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** The local side with its realpath answered by `realpath`, every call recorded. */
const sideWith = (realpath: (file: string) => Promise<string>): { side: IAgentSide; asked: string[] } => {
  const asked: string[] = [];
  const side = {
    ...LOCAL_AGENT_SIDE,
    files: { ...LOCAL_AGENT_SIDE.files, realpath: async (file: string) => { asked.push(file); return realpath(file); } },
  };
  return { side, asked };
};

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

describe('agentRealOfDeepest', () => {
  it('an existing file, a link to it and a folder link give the real path', async () => {
    fs.mkdirSync(path.join(scratch, 'real', 'dir'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'real', 'dir', 'f.txt'), 'x');
    fs.symlinkSync(path.join(scratch, 'real'), path.join(scratch, 'link'));
    fs.symlinkSync(path.join(scratch, 'real', 'dir', 'f.txt'), path.join(scratch, 'file-link'));
    const real = path.join(scratch, 'real', 'dir', 'f.txt');
    expect(await agentRealOfDeepest(real)).toBe(real);
    expect(await agentRealOfDeepest(path.join(scratch, 'link', 'dir', 'f.txt'))).toBe(real);
    expect(await agentRealOfDeepest(path.join(scratch, 'file-link'))).toBe(real);
  });

  it('a missing file or folder gives the real path of its deepest existing part with the rest appended', async () => {
    fs.mkdirSync(path.join(scratch, 'real'));
    fs.symlinkSync(path.join(scratch, 'real'), path.join(scratch, 'link'));
    expect(await agentRealOfDeepest(path.join(scratch, 'link', 'a', 'b.txt'))).toBe(path.join(scratch, 'real', 'a', 'b.txt'));
    expect(await agentRealOfDeepest('/no-such-pmux-root-7c4/x')).toBe('/no-such-pmux-root-7c4/x');
    // a path that is not in normal form is resolved first: the side takes only normal paths
    expect(await agentRealOfDeepest(`${scratch}//link/./a/../b`)).toBe(path.join(scratch, 'real', 'b'));
  });

  it('asks the agent side, deepest part first, and uses its answer', async () => {
    const { side, asked } = sideWith(async (file) => {
      if (file === '/agents/work') return '/elsewhere/work';
      throw errno('ENOENT');
    });
    setAgentSide(side);
    expect(await agentRealOfDeepest('/agents/work/new/h.md')).toBe('/elsewhere/work/new/h.md');
    expect(asked).toEqual(['/agents/work/new/h.md', '/agents/work/new', '/agents/work']);
  });

  it('only ENOENT walks up: EACCES, ENOTDIR and ELOOP reject with their code', async () => {
    for (const code of ['EACCES', 'ENOTDIR', 'ELOOP']) {
      const { side, asked } = sideWith(async () => { throw errno(code); });
      setAgentSide(side);
      await expect(agentRealOfDeepest('/agents/work/h.md'), code).rejects.toMatchObject({ code });
      expect(asked).toEqual(['/agents/work/h.md']);
    }
    fs.writeFileSync(path.join(scratch, 'plain'), 'x');
    setAgentSide(LOCAL_AGENT_SIDE);
    await expect(agentRealOfDeepest(path.join(scratch, 'plain', 'below'))).rejects.toMatchObject({ code: 'ENOTDIR' });
  });

  it('a side that is down rejects, never a path of its own making', async () => {
    setAgentSide(null);
    await expect(agentRealOfDeepest(path.join(scratch, 'x'))).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
  });

  it('a side that answers ENOENT for / too rejects with it', async () => {
    const { side, asked } = sideWith(async () => { throw errno('ENOENT'); });
    setAgentSide(side);
    await expect(agentRealOfDeepest('/a/b')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(asked).toEqual(['/a/b', '/a', '/']);
  });
});
