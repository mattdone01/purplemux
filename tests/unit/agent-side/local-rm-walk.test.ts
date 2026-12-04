import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { confinedRefusal, LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';

// #219 r1 (2): one file call of the agent side holds at most one threadpool thread at a time, so the runner's mount
// lanes count its threads, and a failure settles the call only when nothing it started still runs. Node's recursive rm
// starts a call per entry at once and settles at the first error with siblings still running; the local side's rm walks.

let scratch = '';
beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-rm-walk-')));
});
afterAll(() => {
  fs.chmodSync(scratch, 0o700);
  fs.rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

let n = 0;
/** A tree: root/{a,b,c}.txt, root/d/{e,f}.txt, root/link -> outside (a file outside the tree). */
const tree = (): { root: string; outside: string } => {
  n += 1;
  const root = path.join(scratch, `t${n}`);
  fs.mkdirSync(path.join(root, 'd'), { recursive: true });
  for (const name of ['a.txt', 'b.txt', 'c.txt', 'd/e.txt', 'd/f.txt']) fs.writeFileSync(path.join(root, name), name);
  const outside = path.join(scratch, `outside${n}.txt`);
  fs.writeFileSync(outside, 'keep');
  fs.symlinkSync(outside, path.join(root, 'link'));
  return { root, outside };
};

/** Wraps the fs/promises calls a walk uses: each waits a tick, the count in flight is kept, and `fail` can fail one. */
const watchCalls = (fail?: (call: string, target: string) => NodeJS.ErrnoException | null) => {
  const seen = { inFlight: 0, max: 0, calls: [] as string[], atSettle: -1 };
  for (const name of ['lstat', 'readdir', 'unlink', 'rmdir', 'realpath', 'rm'] as const) {
    const real = (fsp[name] as (...args: unknown[]) => Promise<unknown>).bind(fsp);
    vi.spyOn(fsp, name).mockImplementation((async (...args: unknown[]) => {
      seen.inFlight += 1;
      seen.max = Math.max(seen.max, seen.inFlight);
      seen.calls.push(`${name} ${path.basename(String(args[0]))}`);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        const error = fail?.(name, String(args[0]));
        if (error) throw error;
        return await real(...args);
      } finally {
        seen.inFlight -= 1;
      }
    }) as never);
  }
  return seen;
};

describe('the local side\'s recursive rm walks one call at a time', () => {
  it('removes the tree, removes a link without following it, and never has two calls in flight', async () => {
    const { root, outside } = tree();
    const seen = watchCalls();
    await LOCAL_AGENT_FILES.rm(root, { recursive: true, force: true });
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    expect(seen.max).toBe(1);
    expect(seen.calls).not.toContain('rm t' + n);
  });

  it('a child that fails settles the rm only when nothing it started still runs, and the rest of the tree stays', async () => {
    const { root } = tree();
    const seen = watchCalls((call, target) => (call === 'unlink' && target.endsWith('b.txt') ? Object.assign(new Error('EACCES: b.txt'), { code: 'EACCES' }) : null));
    const rm = LOCAL_AGENT_FILES.rm(root, { recursive: true, force: true });
    await expect(rm.finally(() => (seen.atSettle = seen.inFlight))).rejects.toMatchObject({ code: 'EACCES' });
    expect(seen.atSettle).toBe(0);
    expect(seen.max).toBe(1);
    // The walk stopped at b.txt: what came after it is still there.
    expect(fs.existsSync(path.join(root, 'b.txt'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'd', 'f.txt'))).toBe(true);
  });

  it('keeps fs.rm\'s answers: a missing root is ENOENT without force and nothing with it; a file root is removed', async () => {
    const missing = path.join(scratch, 'missing');
    await expect(LOCAL_AGENT_FILES.rm(missing, { recursive: true })).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(LOCAL_AGENT_FILES.rm(missing, { recursive: true, force: true })).resolves.toBeUndefined();
    const file = path.join(scratch, 'one.txt');
    fs.writeFileSync(file, 'x');
    await LOCAL_AGENT_FILES.rm(file, { recursive: true });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('an entry that is gone on the way is skipped, as fs.rm skips it', async () => {
    const { root } = tree();
    watchCalls((call, target) => {
      if (call === 'lstat' && target.endsWith('c.txt')) fs.rmSync(target);
      return null;
    });
    await LOCAL_AGENT_FILES.rm(root, { recursive: true });
    expect(fs.existsSync(root)).toBe(false);
  });

  it('a folder the walk cannot read fails the rm with its code', async () => {
    const { root } = tree();
    fs.chmodSync(path.join(root, 'd'), 0o000);
    try {
      if (process.getuid?.() === 0) return;
      await expect(LOCAL_AGENT_FILES.rm(root, { recursive: true, force: true })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      fs.chmodSync(path.join(root, 'd'), 0o700);
    }
  });
});

describe('a confined rule\'s real paths are read one at a time', () => {
  it('confinedRefusal reads its roots one after the other, and a root that fails settles it with nothing in flight', async () => {
    const roots = ['r1', 'r2', 'r3'].map((name) => {
      const dir = path.join(scratch, name);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    });
    const seen = watchCalls();
    expect(await confinedRefusal(path.join(roots[1], 'f'), { roots })).toBeNull();
    expect(seen.max).toBe(1);
    vi.restoreAllMocks();
    const failing = watchCalls((call, target) => (call === 'realpath' && target.endsWith('r2') ? Object.assign(new Error('EIO'), { code: 'EIO' }) : null));
    await expect(confinedRefusal(path.join(roots[0], 'f'), { roots }).finally(() => (failing.atSettle = failing.inFlight)))
      .rejects.toMatchObject({ code: 'EIO' });
    expect(failing.atSettle).toBe(0);
    expect(failing.max).toBe(1);
  });
});
