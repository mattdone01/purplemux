import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// The real-home guard (later_test_home_isolation). Every test worker runs with HOME in a temporary root
// (tests/setup/isolated-home.ts), but a module can still name a path under the real home by another route: a path
// built before a mock applied, a constant joined from a home that is not HOME, or a path that a test spells out. On
// 2026-12-04 at 15:48Z one test escaped its mock and wrote this host's live ~/.purplemux/rate-limits.json. So each
// worker wraps the path-taking calls of fs and fs/promises that the lists below name. A path under a real home,
// outside the roots a test may use, is refused (EACCES) and recorded, and the setup file fails the test that made the
// call. The refusal stops the write, and the record catches a caller that swallows the error.
//
// The real homes: the HOME the run started with, the passwd home of the user (os.userInfo().homedir), and the agent
// user's home when PMUX_AGENT_USER was set (tests/setup/isolated-home.ts, realHomesAt).
//
// Covered: the calls in ONE_PATH and TWO_PATHS in their Sync, callback and promise forms, the streams and watchers,
// exists and existsSync, glob (its patterns and its cwd), openAsBlob, and realpath.native and realpathSync.native. A path
// is a string, a Buffer or another typed array, or a file: URL.
//
// Not covered, so still open: a child process (it runs with the temporary HOME, which it inherits, and no guard); a
// worker thread (it loads its own fs, unwrapped); a native addon; a call on a file descriptor (it carries no path; its
// open was checked); and a symlink inside an allowed root that points into a home (the guard reads the path a call
// names, not where its links lead).
//
// A call that only reads one of its paths reads it: the source of copyFile and cp, and the target of symlink (the call
// stores the target and never opens it; a relative target is read against the link's folder). rename and link write
// both paths.
//
// Read roots: where a host keeps node or its PATH under the home (nvm, ~/.local/bin, the node_modules/.bin folders that
// npm puts on PATH), a command lookup reads there; and the repository holds the code under test. A read root allows
// reads and metadata reads only; a write is refused.

export interface IHomeGuardViolation {
  call: string;
  path: string;
}

/**
 * One file-system path from an fs argument: a string, a Buffer or another typed array (as UTF-8), or a file: URL.
 * Anything else (a descriptor, an options object) is null.
 */
export const argPath = (arg: unknown): string | null => {
  if (typeof arg === 'string') return arg;
  if (ArrayBuffer.isView(arg)) return Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength).toString('utf-8');
  if (arg instanceof URL) return arg.protocol === 'file:' ? fileURLToPath(arg) : null;
  return null;
};

const isInsideOrSame = (outer: string, inner: string): boolean =>
  inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);

/** `p` and, when it exists, its real path: a home or a root reached through a symlink is matched in both spellings. */
const spellings = (p: string): string[] => {
  const resolved = path.resolve(p);
  try {
    const real = fs.realpathSync(resolved);
    return real === resolved ? [resolved] : [resolved, real];
  } catch {
    return [resolved];
  }
};

/** Whether a call on a path refuses it: `write` is false for a read or a metadata read. */
export type THomeGuardTest = (p: string, write: boolean) => boolean;

/**
 * The test for one path: it lies under one of the real homes (or is one), under none of the allowed roots, and, for a
 * write, or for a read outside them, under none of the read roots. A relative path is resolved against the working
 * directory, as fs resolves it.
 */
export const homeGuardTest = (realHomes: readonly string[], allowedRoots: readonly string[], readRoots: readonly string[] = []): THomeGuardTest => {
  const homes = realHomes.flatMap(spellings);
  const allowed = allowedRoots.flatMap(spellings);
  const readable = readRoots.flatMap(spellings);
  return (p: string, write: boolean): boolean => {
    const abs = path.resolve(p);
    if (!homes.some((home) => isInsideOrSame(home, abs)) || allowed.some((root) => isInsideOrSame(root, abs))) return false;
    return write || !readable.some((root) => isInsideOrSame(root, abs));
  };
};

/** The read roots of this process: each absolute PATH folder, and the node install that runs it (`<prefix>/bin/node`). */
export const executableRoots = (envPath: string | undefined, execPath: string): string[] => {
  const dirs = (envPath ?? '').split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  let node = execPath;
  try {
    node = fs.realpathSync(execPath);
  } catch {
    // keep the spelling given
  }
  return [...new Set([...dirs, path.dirname(path.dirname(node))])];
};

/** The calls that only read: every other call writes, and `open` writes when its flags do (openWrites). */
const READS = new Set(['readFile', 'readdir', 'opendir', 'stat', 'lstat', 'access', 'realpath', 'readlink', 'statfs', 'exists',
  'createReadStream', 'watch', 'watchFile', 'glob', 'openAsBlob']);

const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;

/** Whether `open` with `flags` can write: a missing flag is 'r'; a string other than r, rs or sr writes. */
export const openWrites = (flags: unknown): boolean => {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === 'number') return (flags & WRITE_FLAGS) !== 0;
  return !['r', 'rs', 'sr'].includes(String(flags));
};

/** fs calls whose first argument is a path. */
const ONE_PATH = [
  'open', 'readFile', 'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'mkdtempDisposable', 'rm', 'rmdir', 'unlink',
  'truncate', 'chmod', 'chown', 'lchown', 'utimes', 'lutimes', 'readdir', 'opendir', 'stat', 'lstat', 'access', 'realpath',
  'readlink', 'statfs',
] as const;
/** fs calls whose first two arguments are paths. */
const TWO_PATHS = ['rename', 'copyFile', 'cp', 'link', 'symlink'] as const;
/** Two-path calls whose first path is only read: the source of a copy, and the target a symlink stores. */
const FIRST_PATH_READ = new Set(['copyFile', 'cp', 'symlink']);

/** fs calls with neither a Sync form nor a callback: they throw at once. */
const STREAMS = ['createReadStream', 'createWriteStream', 'watch', 'watchFile'] as const;

/** The paths a glob call names: each pattern, resolved against its `cwd` option, and the cwd itself. */
export const globPaths = (args: readonly unknown[]): string[] => {
  const options = args[1];
  const cwdArg = typeof options === 'object' && options !== null ? (options as { cwd?: unknown }).cwd : undefined;
  const cwd = cwdArg === undefined ? null : argPath(cwdArg);
  const patterns = (Array.isArray(args[0]) ? args[0] : [args[0]]).map(argPath).filter((p): p is string => p !== null);
  return [...(cwd === null ? [] : [cwd]), ...patterns.map((p) => (cwd === null ? p : path.resolve(cwd, p)))];
};

/** The paths of the first `count` arguments, in their places: an argument that is not a path is null. */
const leadingPaths = (count: number) => (args: readonly unknown[]): Array<string | null> => args.slice(0, count).map(argPath);

/** The paths of symlink(target, path): the target as the link will resolve it (a relative one from the link's folder). */
export const symlinkPaths = (args: readonly unknown[]): Array<string | null> => {
  const [target, link] = [argPath(args[0]), argPath(args[1])];
  if (target === null || link === null || path.isAbsolute(target)) return [target, link];
  return [path.resolve(path.dirname(path.resolve(link)), target), link];
};

const MARK = Symbol.for('pmux.test.homeGuard');

/** Whether the guard is on `fsModule` already: a worker that runs a second test file keeps the first install. */
export const homeGuardInstalled = (fsModule: object): boolean => Boolean((fsModule as Record<symbol, unknown>)[MARK]);

const g = globalThis as unknown as { __pmuxHomeGuardViolations?: IHomeGuardViolation[] };

/** Records one refusal in this worker's store. */
export const recordHomeGuardViolation = (violation: IHomeGuardViolation): void => {
  (g.__pmuxHomeGuardViolations ??= []).push(violation);
};

/** The refusals recorded since the last take, cleared. A test of the guard itself takes its own refusals. */
export const takeHomeGuardViolations = (): IHomeGuardViolation[] => (g.__pmuxHomeGuardViolations ?? []).splice(0);

/** The failure for `found` refusals by `who` (a test, or a file outside its tests), or null when there were none. */
export const homeGuardFailure = (found: readonly IHomeGuardViolation[], realHomes: string, who: string): string | null => {
  if (found.length === 0) return null;
  const shown = [...new Set(found.map((v) => `fs.${v.call} ${v.path}`))].slice(0, 5).join('; ');
  return `${who} called fs ${found.length} time(s) on a path under the real home ${realHomes}. The guard refused each call. `
    + `Use the worker's temporary HOME, os.tmpdir() or a mock. First: ${shown}`;
};

type TFn = (...args: unknown[]) => unknown;
type TTarget = Record<string, unknown>;
type TDeny = (v: IHomeGuardViolation, args: unknown[]) => unknown;
type TPathsOf = (args: readonly unknown[]) => Array<string | null>;

export const guardError = (call: string, p: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`EACCES: a test called fs.${call} on ${p}, under the real home (tests/setup/home-guard.ts)`), {
    code: 'EACCES', errno: -13, syscall: call, path: p,
  });

/**
 * Wraps the covered calls of `fsModule` and `promises` in place (see the header). `refused` says whether a path is
 * refused; `record` gets each refusal. A refused call throws (Sync, stream and glob iterator forms), rejects (promises)
 * or calls back with the error (callback forms); `existsSync` and `exists` answer false. A wrapper keeps no property of
 * the original: `realpath.native` and `realpathSync.native` are wrapped too. Wrapping twice is a no-op. Returns the undo.
 */
export const installHomeGuard = (
  fsModule: TTarget,
  promises: TTarget,
  refused: THomeGuardTest,
  record: (violation: IHomeGuardViolation) => void,
): (() => void) => {
  if (homeGuardInstalled(fsModule)) return () => {};
  const undo: Array<() => void> = [];
  const guarded = (original: TFn, call: string, base: string, pathsOf: TPathsOf, deny: TDeny): TFn => {
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const writes = (i: number) => (base === 'open' ? openWrites(args[1]) : !READS.has(base) && !(i === 0 && FIRST_PATH_READ.has(base)));
      const hit = pathsOf(args).find((p, i): p is string => p !== null && refused(p, writes(i)));
      if (hit === undefined) return original.apply(this, args);
      const violation = { call, path: hit };
      record(violation);
      return deny(violation, args);
    };
    Object.defineProperty(wrapped, 'name', { value: original.name });
    return wrapped;
  };
  const wrap = (target: TTarget, name: string, call: string, pathsOf: TPathsOf, deny: TDeny) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const base = name.replace(/Sync$/, '');
    const wrapped = guarded(original as TFn, call, base, pathsOf, deny) as TFn & { native?: TFn };
    const native = (original as { native?: unknown }).native;
    if (typeof native === 'function') wrapped.native = guarded(native as TFn, `${call}.native`, base, pathsOf, deny);
    target[name] = wrapped;
    undo.push(() => { target[name] = original; });
  };
  const throwIt: TDeny = (v) => { throw guardError(v.call, v.path); };
  const rejectIt: TDeny = (v) => Promise.reject(guardError(v.call, v.path));
  const callBack = (answer: (v: IHomeGuardViolation) => unknown[]): TDeny => (v, args) => {
    const cb = args.at(-1);
    if (typeof cb !== 'function') throw guardError(v.call, v.path);
    process.nextTick(() => (cb as TFn)(...answer(v)));
    return undefined;
  };
  for (const [names, count] of [[ONE_PATH, 1], [TWO_PATHS, 2]] as const) {
    for (const name of names) {
      const pathsOf = name === 'symlink' ? symlinkPaths : leadingPaths(count);
      wrap(fsModule, `${name}Sync`, `${name}Sync`, pathsOf, throwIt);
      wrap(fsModule, name, name, pathsOf, callBack((v) => [guardError(v.call, v.path)]));
      wrap(promises, name, `promises.${name}`, pathsOf, rejectIt);
    }
  }
  for (const name of STREAMS) wrap(fsModule, name, name, leadingPaths(1), throwIt);
  wrap(promises, 'watch', 'promises.watch', leadingPaths(1), throwIt);
  wrap(fsModule, 'globSync', 'globSync', globPaths, throwIt);
  wrap(fsModule, 'glob', 'glob', globPaths, callBack((v) => [guardError(v.call, v.path)]));
  wrap(promises, 'glob', 'promises.glob', globPaths, throwIt);
  wrap(fsModule, 'openAsBlob', 'openAsBlob', leadingPaths(1), rejectIt);
  wrap(fsModule, 'existsSync', 'existsSync', leadingPaths(1), () => false);
  wrap(fsModule, 'exists', 'exists', leadingPaths(1), callBack(() => [false]));
  (fsModule as Record<symbol, unknown>)[MARK] = true;
  undo.push(() => { delete (fsModule as Record<symbol, unknown>)[MARK]; });
  return () => { for (const step of undo.splice(0).reverse()) step(); };
};
