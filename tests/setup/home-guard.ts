import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// The real-home guard (later_test_home_isolation). Every test worker runs with HOME in a temporary root
// (tests/setup/isolated-home.ts), but a module can still name a path under the real home by another route: a path
// built before a mock applied, a constant joined from a home that is not HOME, or a path that a test spells out. On
// 2026-12-04 at 15:48Z one test escaped its mock and wrote this host's live ~/.purplemux/rate-limits.json. So each
// worker wraps every fs call that names a path. A path under the real home, outside the roots a test may use, is
// refused (EACCES) and recorded, and the setup file fails the test that made the call. The refusal stops the write,
// and the record catches a caller that swallows the error.
//
// Scope: the fs module and fs/promises in the worker process, for every call that takes a path, metadata reads
// included. A child process is out of scope; it runs with the temporary HOME, which it inherits. A file descriptor
// carries no path, so a call on one is out of scope too; its open was checked.
//
// Read roots: where a host keeps node or its PATH under the home (nvm, ~/.local/bin, the node_modules/.bin folders that
// npm puts on PATH), a command lookup reads there. A read root allows reads and metadata reads only; a write is refused.

export interface IHomeGuardViolation {
  call: string;
  path: string;
}

/** One file-system path from an fs argument: a string, a Buffer or a file: URL. Anything else (a descriptor) is null. */
export const argPath = (arg: unknown): string | null => {
  if (typeof arg === 'string') return arg;
  if (Buffer.isBuffer(arg)) return arg.toString('utf-8');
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
 * The test for one path: it lies under the real home (or is the home itself), under none of the allowed roots, and,
 * for a write, or for a read outside them, under none of the read roots. A relative path is resolved against the
 * working directory, as fs resolves it.
 */
export const homeGuardTest = (realHome: string, allowedRoots: readonly string[], readRoots: readonly string[] = []): THomeGuardTest => {
  const homes = spellings(realHome);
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
  'createReadStream', 'watch', 'watchFile']);

const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;

/** Whether `open` with `flags` can write: a missing flag is 'r'; a string other than r, rs or sr writes. */
export const openWrites = (flags: unknown): boolean => {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === 'number') return (flags & WRITE_FLAGS) !== 0;
  return !['r', 'rs', 'sr'].includes(String(flags));
};

/** fs calls whose first argument is a path. */
const ONE_PATH = [
  'open', 'readFile', 'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'rm', 'rmdir', 'unlink', 'truncate', 'chmod',
  'chown', 'lchown', 'utimes', 'lutimes', 'readdir', 'opendir', 'stat', 'lstat', 'access', 'realpath', 'readlink',
  'statfs',
] as const;
/** fs calls whose first two arguments are paths. */
const TWO_PATHS = ['rename', 'copyFile', 'cp', 'link', 'symlink'] as const;
/** fs calls with neither a Sync form nor a callback: they throw at once. */
const STREAMS = ['createReadStream', 'createWriteStream', 'watch', 'watchFile'] as const;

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
export const homeGuardFailure = (found: readonly IHomeGuardViolation[], realHome: string, who: string): string | null => {
  if (found.length === 0) return null;
  const shown = [...new Set(found.map((v) => `fs.${v.call} ${v.path}`))].slice(0, 5).join('; ');
  return `${who} called fs ${found.length} time(s) on a path under the real home ${realHome}. The guard refused each call. `
    + `Use the worker's temporary HOME, os.tmpdir() or a mock. First: ${shown}`;
};

type TFn = (...args: unknown[]) => unknown;
type TTarget = Record<string, unknown>;

export const guardError = (call: string, p: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`EACCES: a test called fs.${call} on ${p}, under the real home (tests/setup/home-guard.ts)`), {
    code: 'EACCES', errno: -13, syscall: call, path: p,
  });

/**
 * Wraps the path-taking calls of `fsModule` and `promises` in place. `refused` says whether a path is refused;
 * `record` gets each refusal. A refused call throws (Sync and stream forms), rejects (promises) or calls back with the
 * error (callback forms); `existsSync` and `exists` answer false. Wrapping twice is a no-op. Returns the undo.
 */
export const installHomeGuard = (
  fsModule: TTarget,
  promises: TTarget,
  refused: THomeGuardTest,
  record: (violation: IHomeGuardViolation) => void,
): (() => void) => {
  if (homeGuardInstalled(fsModule)) return () => {};
  const undo: Array<() => void> = [];
  const firstRefused = (call: string, base: string, args: unknown[], count: number): IHomeGuardViolation | null => {
    const write = base === 'open' ? openWrites(args[1]) : !READS.has(base);
    for (const arg of args.slice(0, count)) {
      const p = argPath(arg);
      if (p !== null && refused(p, write)) return { call, path: p };
    }
    return null;
  };
  const wrap = (target: TTarget, name: string, call: string, count: number, deny: (v: IHomeGuardViolation, args: unknown[]) => unknown) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const base = name.replace(/Sync$/, '');
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const violation = firstRefused(call, base, args, count);
      if (!violation) return (original as TFn).apply(this, args);
      record(violation);
      return deny(violation, args);
    };
    // Keep the function's own properties (realpathSync.native, realpath.native) and its name.
    Object.assign(wrapped, original);
    Object.defineProperty(wrapped, 'name', { value: (original as TFn).name });
    target[name] = wrapped;
    undo.push(() => { target[name] = original; });
  };
  const throwIt = (v: IHomeGuardViolation) => { throw guardError(v.call, v.path); };
  const callBack = (answer: (v: IHomeGuardViolation) => unknown[]) => (v: IHomeGuardViolation, args: unknown[]) => {
    const cb = args.at(-1);
    if (typeof cb !== 'function') throw guardError(v.call, v.path);
    process.nextTick(() => (cb as TFn)(...answer(v)));
    return undefined;
  };
  for (const [names, count] of [[ONE_PATH, 1], [TWO_PATHS, 2]] as const) {
    for (const name of names) {
      wrap(fsModule, `${name}Sync`, `${name}Sync`, count, throwIt);
      wrap(fsModule, name, name, count, callBack((v) => [guardError(v.call, v.path)]));
      wrap(promises, name, `promises.${name}`, count, (v) => Promise.reject(guardError(v.call, v.path)));
    }
  }
  for (const name of STREAMS) wrap(fsModule, name, name, 1, throwIt);
  wrap(promises, 'watch', 'promises.watch', 1, throwIt);
  wrap(fsModule, 'existsSync', 'existsSync', 1, () => false);
  wrap(fsModule, 'exists', 'exists', 1, callBack(() => [false]));
  (fsModule as Record<symbol, unknown>)[MARK] = true;
  undo.push(() => { delete (fsModule as Record<symbol, unknown>)[MARK]; });
  return () => { for (const step of undo.splice(0).reverse()) step(); };
};
