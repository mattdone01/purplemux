import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { fd3Failure, folderStart as startOf, spawnErrorOf, stderrFailure } from '@/lib/agent-side/spawn-in-folder';

const folderStart = (file: string, args: string[], cwd: string | undefined, env: Record<string, string>, channel: 'fd3' | 'stderr') =>
  startOf(file, args, cwd, env as NodeJS.ProcessEnv, channel);

// The start of a child in a working folder (later_spawn_cwd_hung): the sh step, its report, and Node's error shape.

describe('folderStart', () => {
  it('starts the program itself when the request names no folder', () => {
    expect(folderStart('git', ['status'], undefined, {}, 'fd3')).toEqual({ file: 'git', args: ['status'], cwd: undefined, tag: null, fd3: false });
  });

  it('starts /bin/sh from / with the folder, the program and its arguments, and PWD and OLDPWD as the env holds them', () => {
    const start = folderStart('git', ['status', '-s'], '/srv/x', { PWD: '/p' }, 'fd3');
    expect(start).toMatchObject({ file: '/bin/sh', cwd: '/', tag: null, fd3: true });
    expect(start.args.slice(0, 2)).toEqual(['-c', expect.stringContaining('exec "$@"')]);
    expect(start.args.slice(2)).toEqual(['sh', 'fd3', '', '1', '/p', '', '', '/srv/x', 'git', 'status', '-s']);
  });

  it('makes a relative folder absolute, so CDPATH never applies', () => {
    const start = folderStart('true', [], 'rel', {}, 'fd3');
    expect(start.args).toContain(`${process.cwd()}/rel`);
  });

  it('keeps the folder as given, with no lexical `..` step (chdir reads `..` after a symlink physically)', () => {
    expect(folderStart('true', [], '/srv/link/../x', {}, 'fd3').args).toContain('/srv/link/../x');
    expect(folderStart('true', [], 'link/..', {}, 'fd3').args).toContain(`${process.cwd()}/link/..`);
  });

  it('gives each stderr call its own random tag', () => {
    const a = folderStart('true', [], '/', {}, 'stderr');
    const b = folderStart('true', [], '/', {}, 'stderr');
    expect(a.tag).toMatch(/^pmux-spawn-[0-9a-f]{32}:$/);
    expect(a.tag).not.toBe(b.tag);
    expect(a.fd3).toBe(false);
  });
});

describe('the report of a failure before the exec', () => {
  const start = folderStart('true', [], '/', {}, 'stderr');
  it.each([
    ['the call\'s line, exit 127', 127, `${start.tag}ENOENT\n`, 'ENOENT'],
    ['as a buffer', 127, Buffer.from(`${start.tag}ENOTDIR\n`), 'ENOTDIR'],
    ['another exit', 1, `${start.tag}ENOENT\n`, null],
    ['output before the line', 127, `x\n${start.tag}ENOENT\n`, null],
    ['no newline', 127, `${start.tag}ENOENT`, null],
    ['a code it never reports', 127, `${start.tag}EPERM\n`, null],
  ])('stderr: %s', (_case, exit, stderr, expected) => {
    expect(stderrFailure(start, exit, stderr)).toBe(expected);
  });

  it('a call with no tag (fd 3 or no folder) reads nothing from stderr', () => {
    expect(stderrFailure(folderStart('true', [], '/', {}, 'fd3'), 127, 'pmux-spawn-:ENOENT\n')).toBeNull();
  });

  it.each([['ENOENT', 'ENOENT'], ['EACCES', 'EACCES'], ['ENOTDIR', 'ENOTDIR'], ['', null], ['ENOENTX', null]])('fd 3: %j', (written, expected) => {
    expect(fd3Failure(written)).toBe(expected);
  });
});

describe('spawnErrorOf', () => {
  it.each(['ENOENT', 'EACCES'])('%s is the error event of a spawn', (code) => {
    expect(spawnErrorOf(code, 'git', ['a'])).toMatchObject({
      message: `spawn git ${code}`, code, errno: -os.constants.errno[code as 'ENOENT'], syscall: 'spawn git', path: 'git', spawnargs: ['a'],
    });
  });

  it('ENOTDIR is the error that a spawn throws', () => {
    const error = spawnErrorOf('ENOTDIR', 'git', ['a']);
    expect(error).toMatchObject({ message: 'spawn ENOTDIR', code: 'ENOTDIR', errno: -os.constants.errno.ENOTDIR, syscall: 'spawn' });
    expect(error).not.toHaveProperty('path');
  });
});
