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
let loop = '';
let dangling = '';
/** PATH folders: one whose `prog` is not executable, one whose `prog` is a folder, one whose `prog` runs, one whose `prog` is a link to nothing. */
let nonExecDir = '';
let folderDir = '';
let runsDir = '';
let danglingDir = '';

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
  fs.mkdirSync(path.join(shut, 'inner'), { recursive: true });
  fs.chmodSync(shut, 0o000);
  loop = path.join(scratch, 'loop-a');
  fs.symlinkSync(path.join(scratch, 'loop-b'), loop);
  fs.symlinkSync(loop, path.join(scratch, 'loop-b'));
  dangling = path.join(scratch, 'dangling');
  fs.symlinkSync(path.join(scratch, 'nowhere'), dangling);
  [nonExecDir, folderDir, runsDir, danglingDir] = ['non-exec', 'folder', 'runs', 'dangling-dir'].map((name) => path.join(scratch, name));
  for (const folder of [nonExecDir, folderDir, runsDir, danglingDir]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(nonExecDir, 'prog'), '#!/bin/sh\necho non-exec\n', { mode: 0o644 });
  fs.mkdirSync(path.join(folderDir, 'prog'));
  fs.writeFileSync(path.join(runsDir, 'prog'), '#!/bin/sh\necho runs\n', { mode: 0o755 });
  fs.symlinkSync(path.join(scratch, 'nowhere'), path.join(danglingDir, 'prog'));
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
const nodeSpawnError = (fileName: string, args: string[], cwd: string, env: Record<string, string> = {}) =>
  new Promise<Record<string, unknown>>((resolve) => {
    try {
      const child = cp.spawn(fileName, args, { cwd, stdio: 'ignore', env: { ...process.env, ...env } });
      child.on('error', (err) => resolve(errorFields(err)));
    } catch (err) {
      resolve(errorFields(err));
    }
  });

/** Whether a direct spawn of `fileName` in `cwd` starts: 'spawned', or the code it fails with. */
const directStart = (fileName: string, cwd: string, env: Record<string, string>) =>
  new Promise<string>((resolve) => {
    try {
      const child = cp.spawn(fileName, [], { cwd, stdio: 'ignore', env: { ...process.env, ...env } });
      child.on('spawn', () => resolve('spawned'));
      child.on('error', (err: NodeJS.ErrnoException) => resolve(String(err.code)));
    } catch (err) {
      resolve(String((err as NodeJS.ErrnoException).code));
    }
  });

const errorFields = (err: unknown) => {
  const e = err as NodeJS.ErrnoException & { spawnargs?: string[] };
  return { message: e.message, code: e.code, errno: e.errno, syscall: e.syscall, path: e.path, spawnargs: e.spawnargs };
};

/** A spawn that fails: its program, its folder and its PATH, when the case sets one. */
type TFailing = () => [string, string, Record<string, string>?];

/** Each failure that a direct spawn names, by the code it names. */
const PARITY: Array<[string, TFailing]> = [
  ['a folder that is not there', () => ['/bin/true', path.join(scratch, 'gone')]],
  ['a file, not a folder', () => ['/bin/true', file]],
  ['a folder with no permission', () => ['/bin/true', shut]],
  ['a folder under a folder with no permission', () => ['/bin/true', path.join(shut, 'inner')]],
  ['a folder under a file', () => ['/bin/true', `${file}/x`]],
  ['a folder that is a link loop', () => ['/bin/true', loop]],
  ['a program that is not there', () => [path.join(scratch, 'no-program'), dir]],
  ['a program that is not executable', () => [nonExec, dir]],
  ['a folder as the program', () => [dir, dir]],
  ['a program under a folder with no permission', () => [path.join(shut, 'inner', 'p'), dir]],
  ['a program under a file', () => [`${file}/x`, dir]],
  ['a program that is a link loop', () => [loop, dir]],
  ['a name that is not on PATH', () => ['pmux-no-such-program', dir]],
  ['a name whose PATH match is not executable', () => ['prog', dir, { PATH: nonExecDir }]],
  ['a name whose PATH match is a folder', () => ['prog', dir, { PATH: folderDir }]],
  ['a name under a PATH folder with no permission', () => ['prog', dir, { PATH: shut }]],
  ['a name not found, with a file as the last PATH entry', () => ['prog', dir, { PATH: `${path.join(scratch, 'nowhere')}:${file}` }]],
  ['a name not found, with a file before a missing last PATH entry', () => ['prog', dir, { PATH: `${file}:${path.join(scratch, 'nowhere')}` }]],
  ['a name whose PATH match is not executable, then a link that does not resolve', () => ['prog', dir, { PATH: `${nonExecDir}:${danglingDir}` }]],
  ['a name whose PATH match is a link that does not resolve, then one not executable', () => ['prog', dir, { PATH: `${danglingDir}:${nonExecDir}` }]],
];

/**
 * A link that does not resolve: the sh cannot tell a dangling link (ENOENT to the kernel) from a loop (ELOOP), and gives
 * ELOOP for both. A caller then reads "could not run", never "absent" (named in the PR).
 */
const DANGLING: Array<[string, TFailing, string]> = [
  ['a folder', () => ['/bin/true', dangling], 'ENOENT'],
  ['a program', () => [dangling, dir], 'ENOENT'],
  ['a name on PATH', () => ['prog', dir, { PATH: danglingDir }], 'ENOENT'],
  ['a name on PATH, before a file as the last entry', () => ['prog', dir, { PATH: `${danglingDir}:${file}` }], 'ENOTDIR'],
];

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

  it.each(PARITY)('%s: the error a direct spawn gives', async (_case, parts) => {
    const [fileName, cwd, env] = parts();
    const expected = await nodeSpawnError(fileName, ['a'], cwd, env);
    const err = await failureOf(run(execRequest({ file: fileName, args: ['a'], cwd, env })));
    expect(errorFields(err)).toEqual(expected);
  });

  it.each(DANGLING)('a link that does not resolve, as %s: ELOOP where a direct spawn gives %s', async (_case, parts, nodeCode) => {
    const [fileName, cwd, env] = parts();
    expect(await nodeSpawnError(fileName, ['a'], cwd, env)).toMatchObject({ code: nodeCode });
    const err = await failureOf(run(execRequest({ file: fileName, args: ['a'], cwd, env })));
    expect(errorFields(err)).toMatchObject({ code: 'ELOOP', message: 'spawn ELOOP', syscall: 'spawn' });
  });

  it.each([
    ['a match that is not executable', () => nonExecDir],
    ['a match that is a folder', () => folderDir],
    ['a folder with no permission', () => shut],
    ['a link that does not resolve', () => danglingDir],
  ])('runs a name found on PATH past %s, as a direct spawn does', async (_case, before) => {
    const { stdout } = await run(execRequest({ file: 'prog', cwd: dir, env: { PATH: `${before()}:${runsDir}` } }));
    expect(String(stdout)).toBe('runs\n');
  });

  it.each([
    ['a last empty entry of PATH', () => `${path.join(scratch, 'nowhere')}:`],
    ['a first empty entry of PATH', () => `:${path.join(scratch, 'nowhere')}`],
    ['an empty PATH', () => ''],
  ])('reads %s as the folder, as a direct spawn does', async (_case, pathOf) => {
    const env = { PATH: pathOf() };
    expect(await directStart('prog', runsDir, env)).toBe('spawned');
    const { stdout } = await run(execRequest({ file: 'prog', cwd: runsDir, env }));
    expect(String(stdout)).toBe('runs\n');
  });
});

describe('a process with a working folder', () => {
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

  // A code that a direct spawn throws from the call (ENOTDIR, ELOOP) comes here as an error, then a close.
  it.each(PARITY)('%s: the error, then the close, that a direct spawn gives', async (_case, parts) => {
    const [fileName, cwd, env] = parts();
    const expected = await nodeSpawnError(fileName, [], cwd, env);
    const result = await runProcess({ file: fileName, args: [], cwd, env });
    expect(errorFields(result.error)).toEqual(expected);
    expect(result.close).toEqual([expected.errno, null]);
    expect(result.stdout).toBe('');
  });

  it.each(DANGLING)('a link that does not resolve, as %s: ELOOP, then the close', async (_case, parts) => {
    const [fileName, cwd, env] = parts();
    const result = await runProcess({ file: fileName, args: [], cwd, env });
    expect(errorFields(result.error)).toMatchObject({ code: 'ELOOP', message: 'spawn ELOOP', syscall: 'spawn' });
    expect(result.close).toEqual([-os.constants.errno.ELOOP, null]);
  });
});
