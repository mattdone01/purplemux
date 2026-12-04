import * as cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execBounded, LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentExecError, IAgentExecRequest, IAgentProcessRequest } from '@/lib/agent-side/types';

// A request with a working folder (later_spawn_cwd_hung). The child, not the server, moves to the folder and finds the
// program: the server's thread then never waits on a folder or a program that does not answer. What the caller sees is
// what a direct spawn gives: the folder, the pid, the exit, the timeout, and the same error for a folder or a program
// that is not there. Real children, on scratch folders under the temp folder.

let scratch = '';
let dir = '';
let link = '';
let deepLink = '';
let file = '';
let shut = '';
let nonExec = '';

beforeAll(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-spawn-cwd-')));
  dir = path.join(scratch, 'work');
  fs.mkdirSync(dir);
  link = path.join(scratch, 'link');
  fs.symlinkSync(dir, link);
  fs.mkdirSync(path.join(dir, 'deep'));
  deepLink = path.join(scratch, 'deep-link');
  fs.symlinkSync(path.join(dir, 'deep'), deepLink);
  file = path.join(scratch, 'file.txt');
  fs.writeFileSync(file, 'x');
  shut = path.join(scratch, 'shut');
  fs.mkdirSync(shut, 0o000);
  nonExec = path.join(scratch, 'not-a-program');
  fs.writeFileSync(nonExec, '#!/bin/sh\n', { mode: 0o644 });
});

afterAll(() => {
  if (!scratch) return;
  fs.chmodSync(shut, 0o755);
  fs.rmSync(scratch, { recursive: true, force: true });
});

const execRequest = (request: Partial<IAgentExecRequest> & Pick<IAgentExecRequest, 'file'>): IAgentExecRequest =>
  ({ args: [], timeoutMs: 5_000, maxBuffer: 1 << 20, ...request });

/** The error a call ends with; a call that answers fails the test. */
const failureOf = (call: Promise<unknown>): Promise<IAgentExecError> =>
  call.then(() => { throw new Error('the call answered'); }, (error: unknown) => error as IAgentExecError);

const SIDES = [
  ['the server exec', (request: IAgentExecRequest) => LOCAL_AGENT_SIDE.exec(request)],
  ['the runner exec', (request: IAgentExecRequest) => execBounded(request, 200)],
] as const;

/** A process's output, its first error and its close. */
const runProcess = (request: IAgentProcessRequest) =>
  new Promise<{ pid: number | undefined; stdout: string; error: NodeJS.ErrnoException | null; close: [number | null, NodeJS.Signals | null] }>((resolve) => {
    const child = LOCAL_AGENT_SIDE.process(request);
    let stdout = '';
    let error: NodeJS.ErrnoException | null = null;
    child.onStdout((chunk) => { stdout += String(chunk); });
    child.onError((err) => { error ??= err as NodeJS.ErrnoException; });
    child.onExit((code, signal) => resolve({ pid: child.pid, stdout, error, close: [code, signal] }));
    child.end();
  });

/**
 * The error that Node itself gives for a spawn of `fileName` in `cwd`, as the fields a caller reads. Node emits some
 * codes (ENOENT, EACCES) and throws the others (ENOTDIR) from the spawn call.
 */
const nodeSpawnError = (fileName: string, args: string[], cwd: string) =>
  new Promise<Record<string, unknown>>((resolve) => {
    try {
      const child = cp.spawn(fileName, args, { cwd, stdio: 'ignore' });
      child.on('error', (err) => resolve(errorFields(err)));
    } catch (err) {
      resolve(errorFields(err));
    }
  });

const errorFields = (err: unknown) => {
  const e = err as NodeJS.ErrnoException & { spawnargs?: string[] };
  return { message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, spawnargs: e.spawnargs };
};

describe.each(SIDES)('%s with a working folder', (_name, run) => {
  it('runs the program in that folder', async () => {
    const { stdout } = await run(execRequest({ file: '/bin/pwd', args: ['-P'], cwd: dir }));
    expect(String(stdout).trim()).toBe(dir);
  });

  it('moves through a symlink as chdir does: to the folder it names', async () => {
    const { stdout } = await run(execRequest({ file: '/bin/pwd', args: ['-P'], cwd: link }));
    expect(String(stdout).trim()).toBe(dir);
  });

  it('reads `..` after a symlink as chdir does: the parent of the folder the symlink names', async () => {
    const { stdout } = await run(execRequest({ file: '/bin/pwd', args: ['-P'], cwd: `${deepLink}/..` }));
    expect(String(stdout).trim()).toBe(dir);
  });

  it('finds a program by name on PATH, with its arguments as given', async () => {
    const { stdout } = await run(execRequest({ file: 'printf', args: ['%s|', 'a b', '', '$HOME', '-n'], cwd: dir }));
    expect(String(stdout)).toBe('a b||$HOME|-n|');
  });

  it('passes stdin, and the program does not hold a fourth descriptor', async () => {
    const { stdout } = await run(execRequest({
      file: '/bin/sh', args: ['-c', 'cat; if [ -e /proc/$$/fd/3 ]; then echo " fd3 open"; else echo " fd3 closed"; fi'], cwd: dir, input: 'in',
    }));
    expect(String(stdout)).toBe('in fd3 closed\n');
  });

  it('gives the program\'s own exit code and output, even 127', async () => {
    const err = await failureOf(run(execRequest({ file: '/bin/sh', args: ['-c', 'echo out; echo err >&2; exit 127'], cwd: dir })));
    expect(err).toMatchObject({ code: 127, killed: false, signal: null, stdout: 'out\n', stderr: 'err\n' });
  });

  it('gives the program\'s own signal', async () => {
    const err = await failureOf(run(execRequest({ file: '/bin/sh', args: ['-c', 'kill -USR1 $$'], cwd: dir })));
    expect(err).toMatchObject({ code: null, signal: 'SIGUSR1' });
  });

  it('ends at its timeout, as without a folder', async () => {
    const request = execRequest({ file: '/bin/sleep', args: ['5'], timeoutMs: 200 });
    const without = await failureOf(run(request));
    const withFolder = await failureOf(run({ ...request, cwd: dir }));
    expect({ code: withFolder.code, killed: withFolder.killed, signal: withFolder.signal })
      .toEqual({ code: without.code, killed: without.killed, signal: without.signal });
  });

  it.each([
    ['PWD and OLDPWD set', { PWD: '/given', OLDPWD: '/before' }],
    ['PWD and OLDPWD not set', { PWD: null, OLDPWD: null }],
  ])('passes %s as given, as a direct spawn does (sh sets both for itself)', async (_case, env) => {
    const request = execRequest({ file: 'printenv', args: ['PWD', 'OLDPWD'], env });
    const direct = await run(request).then((r) => String(r.stdout), (e: IAgentExecError) => `exit ${String(e.code)}: ${String(e.stdout)}`);
    const inFolder = await run({ ...request, cwd: dir }).then((r) => String(r.stdout), (e: IAgentExecError) => `exit ${String(e.code)}: ${String(e.stdout)}`);
    expect(inFolder).toBe(direct);
  });

  it.each([
    ['without the call\'s tag', 'pmux-spawn-:ENOENT'],
    ['with a tag that is not the call\'s', `pmux-spawn-${'0'.repeat(32)}:ENOENT`],
  ])('a program that prints the failure line %s and exits 127 keeps its own error', async (_case, line) => {
    const err = await failureOf(run(execRequest({ file: '/bin/sh', args: ['-c', `printf '%s\\n' '${line}' >&2; exit 127`], cwd: dir })));
    expect(err).toMatchObject({ code: 127, stderr: `${line}\n` });
    expect(err.message).not.toMatch(/^spawn /);
  });

  it.each([
    ['a folder that is not there', () => ['/bin/true', path.join(scratch, 'gone')]],
    ['a file, not a folder', () => ['/bin/true', file]],
    ['a folder with no permission', () => ['/bin/true', shut]],
    ['a program that is not there', () => [path.join(scratch, 'no-program'), dir]],
    ['a program that is not executable', () => [nonExec, dir]],
    ['a folder as the program', () => [dir, dir]],
    ['a name that is not on PATH', () => ['pmux-no-such-program', dir]],
  ])('%s: the error a direct spawn gives', async (_case, parts) => {
    const [fileName, cwd] = parts();
    const expected = await nodeSpawnError(fileName, ['a'], cwd);
    const err = await failureOf(run(execRequest({ file: fileName, args: ['a'], cwd })));
    expect(errorFields(err)).toEqual(expected);
  });
});

describe('a process with a working folder', () => {
  it('a file as the folder: the ENOTDIR error that a direct spawn throws comes as an error, then a close', async () => {
    const expected = await nodeSpawnError('/bin/true', [], file);
    const result = await runProcess({ file: '/bin/true', args: [], cwd: file });
    expect(errorFields(result.error)).toEqual(expected);
    expect(result.close).toEqual([expected.errno, null]);
  });

  it('runs in that folder, and its pid is the program\'s', async () => {
    const result = await runProcess({ file: '/bin/sh', args: ['-c', 'echo $$; pwd -P'], cwd: dir });
    expect(result.stdout).toBe(`${result.pid}\n${dir}\n`);
    expect(result.error).toBeNull();
    expect(result.close).toEqual([0, null]);
  });

  it('leads its own group when detached, as without a folder', async () => {
    const result = await runProcess({ file: '/bin/sh', args: ['-c', 'ps -o pgid= -p $$'], cwd: dir, detached: true });
    expect(Number(result.stdout.trim())).toBe(result.pid);
  });

  it.each([
    ['a folder that is not there', () => ['/bin/true', path.join(scratch, 'gone')]],
    ['a folder with no permission', () => ['/bin/true', shut]],
    ['a program that is not there', () => [path.join(scratch, 'no-program'), dir]],
    ['a program that is not executable', () => [nonExec, dir]],
    ['a folder as the program', () => [dir, dir]],
    ['a name that is not on PATH', () => ['pmux-no-such-program', dir]],
  ])('%s: the error, then the close, that a direct spawn gives', async (_case, parts) => {
    const [fileName, cwd] = parts();
    const expected = await nodeSpawnError(fileName, [], cwd);
    const result = await runProcess({ file: fileName, args: [], cwd });
    expect(errorFields(result.error)).toEqual(expected);
    expect(result.close).toEqual([expected.errno, null]);
    expect(result.stdout).toBe('');
  });
});
