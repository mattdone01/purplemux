import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveExistingDir } from '@/lib/tmux';

// S5b1 r2 (3): a saved tab cwd is user text. The agent side takes only a normalized path, so resolveExistingDir resolves
// it first: '/a//b' is the folder /a/b, not a refusal that walks up to /a.

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resolve-dir-'));
  await fs.mkdir(path.join(dir, 'proj'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('resolveExistingDir', () => {
  it('reads a double slash as one', async () => {
    expect(await resolveExistingDir(`${dir}//proj`)).toBe(path.join(dir, 'proj'));
  });

  it('reads a trailing slash and a dot part as the folder', async () => {
    expect(await resolveExistingDir(`${dir}/./proj/`)).toBe(path.join(dir, 'proj'));
  });

  it('walks up from a missing folder to the nearest one', async () => {
    expect(await resolveExistingDir(`${dir}//proj/missing/deeper`)).toBe(path.join(dir, 'proj'));
  });
});
