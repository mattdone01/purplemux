import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { installHomeGuard, takeTmpGuardViolations, tmpGuardFailure, tmpGuardTest, type IHomeGuardViolation } from '../setup/home-guard';
import { HOME_ROOT_ENV, REAL_TMPDIR_ENV, RUN_TMPDIR_ENV, RUN_TMPDIR_PREFIX } from '../setup/isolated-home';

// later_test_tmp_leak: every run has its own folder in the real temp directory, which the run removes at its end, and
// a write in the real temp directory outside it is refused. Measured 4 Dec 2026: the unit tests left about 51k folders a
// day in mdserver1's /tmp, and the engineering gates refuse below 15% free inodes.

const realTmp = () => process.env[REAL_TMPDIR_ENV]!;
const runTmp = () => process.env[RUN_TMPDIR_ENV]!;
/** An invented path in the real temp directory: the guard refuses it before fs sees it, so it is never made. */
const probe = (name: string) => path.join(realTmp(), `pmux-tmp-guard-probe-${process.pid}-${name}`);
/** Whether `p` exists, asked of a child process. */
const existsOutside = (p: string) => spawnSync('test', ['-e', p]).status === 0;

describe('the run folder', () => {
  it('is os.tmpdir() in every test process: a folder with a short name directly in the real temp directory', () => {
    expect(os.tmpdir()).toBe(runTmp());
    expect(path.dirname(runTmp())).toBe(realTmp());
    expect(path.basename(runTmp())).toMatch(new RegExp(`^${RUN_TMPDIR_PREFIX}[A-Za-z0-9]{6}$`));
  });

  it('adds at most 11 bytes to a path in the real temp directory: a unix socket path has a limit', () => {
    expect(runTmp().length - realTmp().length).toBeLessThanOrEqual(11);
  });

  it('holds the home root and the tmux folder, so the run removes them with it', () => {
    expect(process.env[HOME_ROOT_ENV]!.startsWith(runTmp() + path.sep)).toBe(true);
    expect(process.env.TMUX_TMPDIR!.startsWith(runTmp() + path.sep)).toBe(true);
  });

  it('is TMPDIR of a child process, so a mktemp there makes its folder in the run folder', () => {
    const made = spawnSync('mktemp', ['-d'], { encoding: 'utf-8' }).stdout.trim();
    expect(path.dirname(made)).toBe(runTmp());
    fs.rmSync(made, { recursive: true, force: true });
  });
});

describe('the temp guard in this worker', () => {
  afterEach(() => {
    // A test here takes its own refusals; none may be left for the setup file's afterEach.
    expect(takeTmpGuardViolations()).toEqual([]);
  });

  it('refuses a write in the host\'s /tmp outside the run folder, whatever TMPDIR the run started with', () => {
    const literal = `/tmp/pmux-tmp-guard-probe-${process.pid}-literal`;
    expect(() => fs.writeFileSync(literal, 'x')).toThrow(/in the real temp directory outside this run's folder/);
    expect(takeTmpGuardViolations()).toEqual([{ call: 'writeFileSync', path: literal }]);
    expect(existsOutside(literal)).toBe(false);
  });

  it('refuses a folder or a file made in the real temp directory outside the run folder, and records each', async () => {
    expect(() => fs.mkdtempSync(probe('d-'))).toThrow(expect.objectContaining({ code: 'EACCES', syscall: 'mkdtempSync' }));
    expect(() => fs.mkdirSync(probe('m'))).toThrow(/in the real temp directory outside this run's folder/);
    await expect(fs.promises.writeFile(probe('f'), 'x')).rejects.toMatchObject({ code: 'EACCES', syscall: 'promises.writeFile' });
    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => { fs.mkdtemp(probe('c-'), (e) => resolve(e)); });
    expect(err).toMatchObject({ code: 'EACCES', syscall: 'mkdtemp' });
    expect(takeTmpGuardViolations().map((v) => v.call)).toEqual(['mkdtempSync', 'mkdirSync', 'promises.writeFile', 'mkdtemp']);
    expect(existsOutside(probe('m'))).toBe(false);
    expect(existsOutside(probe('f'))).toBe(false);
    expect(fs.readdirSync(realTmp()).filter((name) => name.startsWith(`pmux-tmp-guard-probe-${process.pid}-`))).toEqual([]);
  });

  it('allows a read in the real temp directory, and any write in the run folder', () => {
    expect(fs.readdirSync(realTmp())).toContain(path.basename(runTmp()));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-tmp-guard-ok-'));
    fs.writeFileSync(path.join(dir, 'x'), 'x');
    fs.rmSync(dir, { recursive: true });
  });
});

describe('tmpGuardTest', () => {
  const refused = tmpGuardTest(['/srv/tmp', '/srv/tmp2'], '/srv/tmp/pmt-abc123');

  it('refuses a write in the temp directory outside the run folder, also in a sibling whose name starts the same', () => {
    expect(refused('/srv/tmp/pmux-x', true)).toBe(true);
    expect(refused('/srv/tmp/pmux-x/deep/file', true)).toBe(true);
    expect(refused('/srv/tmp/pmt-abc1234', true)).toBe(true);
    expect(refused('/srv/tmp/pmt-abc123/../pmux-x', true)).toBe(true);
    expect(refused('/srv/tmp2/pmux-x', true)).toBe(true);
  });

  it('watches each temp directory it is given: a seat\'s TMPDIR and the host\'s /tmp (#228 CI)', () => {
    const seat = tmpGuardTest(['/tmp/seat.abc', '/tmp'], '/tmp/seat.abc/pmt-abc123');
    expect(seat('/tmp/pmux-reap-1', true)).toBe(true);
    expect(seat('/tmp/seat.abc/pmux-x', true)).toBe(true);
    expect(seat('/tmp/seat.abc/pmt-abc123/pmux-x', true)).toBe(false);
  });

  it('allows a read, the run folder, the temp directory itself and a path outside it', () => {
    expect(refused('/srv/tmp/pmux-x', false)).toBe(false);
    expect(refused('/srv/tmp/pmt-abc123', true)).toBe(false);
    expect(refused('/srv/tmp/pmt-abc123/h/w-1/x', true)).toBe(false);
    expect(refused('/srv/tmp', true)).toBe(false);
    expect(refused('/srv/tmpx/y', true)).toBe(false);
    expect(refused('/srv/other', true)).toBe(false);
  });

  it('resolves a relative path against the working directory, as fs does', () => {
    const here = tmpGuardTest([process.cwd()], path.join(process.cwd(), 'run'));
    expect(here('x', true)).toBe(true);
    expect(here('run/x', true)).toBe(false);
  });
});

describe('installHomeGuard with a temp guard', () => {
  it('asks the home test first and then the temp test, each with its own error and its own record', () => {
    const target: Record<string, unknown> = { writeFileSync: () => 'wrote' };
    const homes: IHomeGuardViolation[] = [];
    const tmps: IHomeGuardViolation[] = [];
    const undo = installHomeGuard(target, {}, (p) => p.startsWith('/home-x/'), (v) => homes.push(v), {
      refused: (p, write) => write && p.startsWith('/tmp-x/'), record: (v) => tmps.push(v),
    });
    const write = target.writeFileSync as (p: string) => unknown;
    expect(() => write('/home-x/a')).toThrow(/under the real home/);
    expect(() => write('/tmp-x/a')).toThrow(/in the real temp directory outside this run's folder/);
    expect(write('/srv/a')).toBe('wrote');
    expect(homes).toEqual([{ call: 'writeFileSync', path: '/home-x/a' }]);
    expect(tmps).toEqual([{ call: 'writeFileSync', path: '/tmp-x/a' }]);
    undo();
  });
});

describe('tmpGuardFailure', () => {
  it('names the count, the real temp directory, the fix and the first calls; nothing when none was refused', () => {
    expect(tmpGuardFailure([], '/tmp', 'this test')).toBeNull();
    expect(tmpGuardFailure([{ call: 'mkdtempSync', path: '/tmp/pmux-a-' }], '/tmp', 'this test')).toBe(
      "this test wrote 1 time(s) in the real temp directory /tmp, outside this run's folder. The guard refused each call. "
        + "Use os.tmpdir(): it is this run's folder, which the run removes at its end. First: fs.mkdtempSync /tmp/pmux-a-",
    );
  });
});
