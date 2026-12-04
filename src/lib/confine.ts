import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';

export type TConfineRefusal =
  | 'not-a-string' | 'empty' | 'nul' | 'absolute' | 'dot-segment' | 'outside-root' | 'symlink-escape' | 'not-a-file';

/** The `code` of a PathConfinementError; the runner protocol carries it (S5c-2). */
export const PATH_CONFINEMENT_CODE = 'path-outside-root';
const CODE = PATH_CONFINEMENT_CODE;

/**
 * A path built from request input that would leave its root. Duck-typed by `code`: server.ts and the API routes hold
 * separate module graphs (CLAUDE.md §18), so `instanceof` can fail across them.
 */
export class PathConfinementError extends Error {
  readonly code = CODE;

  constructor(readonly reason: TConfineRefusal, readonly root: string) {
    super(`path refused: ${reason}`);
    this.name = 'PathConfinementError';
  }
}

export const isPathConfinementError = (error: unknown): error is PathConfinementError =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === CODE;

const REFUSALS: ReadonlySet<string> = new Set<TConfineRefusal>([
  'not-a-string', 'empty', 'nul', 'absolute', 'dot-segment', 'outside-root', 'symlink-escape', 'not-a-file',
]);

/**
 * The reason of a PathConfinementError on either side: the local side's error carries `reason`; one that a runner sent
 * is rebuilt from its code and its message (`path refused: <reason>`), so only the message names it. Null for any other
 * error, and for a refusal that names no known reason.
 */
export const confinementReason = (error: unknown): TConfineRefusal | null => {
  if (!isPathConfinementError(error)) return null;
  const own: unknown = (error as { reason?: unknown }).reason;
  if (typeof own === 'string' && REFUSALS.has(own)) return own as TConfineRefusal;
  const named = /^path refused: ([a-z-]+)$/.exec(String((error as { message?: unknown }).message))?.[1];
  return named !== undefined && REFUSALS.has(named) ? (named as TConfineRefusal) : null;
};

// Next routes import this module, so Turbopack traces its path operations. Every root and part here is an argument
// (an argument-built path can make the tracer take the whole project into .next/standalone, which scripts/post-build.js
// refuses). The paths are runtime data, never project files, so each carries Next's own turbopackIgnore marker, as
// src/lib/mission-attachment-files.ts does. A caller with a static root and segment() ids joins them itself, so the
// tracer keeps that root (src/lib/workspace-home.ts).
const isInside = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const checkPart = (part: unknown, root: string): string => {
  if (typeof part !== 'string') throw new PathConfinementError('not-a-string', root);
  if (part.length === 0) throw new PathConfinementError('empty', root);
  if (part.includes('\0')) throw new PathConfinementError('nul', root);
  if (path.isAbsolute(part) || path.win32.isAbsolute(part)) throw new PathConfinementError('absolute', root);
  for (const segment of part.split(/[\\/]/)) {
    if (segment === '..' || segment === '.') throw new PathConfinementError('dot-segment', root);
  }
  return part;
};

/**
 * The path of `parts` under `root`, or a PathConfinementError. Each part is a relative name: no `..` or `.` segment,
 * no absolute path (POSIX or Windows), no NUL, never empty. The result is always strictly inside `root`.
 * Lexical only; use `confineReal` before opening a file a request named, so a symlink cannot lead out of the root.
 */
export const confine = (root: string, ...parts: unknown[]): string => {
  const base = path.resolve(/* turbopackIgnore: true */ root);
  if (parts.length === 0) throw new PathConfinementError('empty', base);
  const checked = parts.map((part) => checkPart(part, base));
  const target = path.resolve(/* turbopackIgnore: true */ base, ...checked);
  if (target === base || !isInside(base, target)) throw new PathConfinementError('outside-root', base);
  return target;
};

/** One path segment, as an id or a file name in a route: `confine` with exactly one level and no separator. */
export const isSafeSegment = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[\\/\0]/.test(value)
  && value !== '.' && value !== '..';

/** The value as one path segment (an id or a file name), else a PathConfinementError. */
export const segment = (value: unknown, root = ''): string => {
  if (isSafeSegment(value)) return value;
  if (typeof value !== 'string') throw new PathConfinementError('not-a-string', root);
  if (value.length === 0) throw new PathConfinementError('empty', root);
  if (value.includes('\0')) throw new PathConfinementError('nul', root);
  if (value === '.' || value === '..') throw new PathConfinementError('dot-segment', root);
  throw new PathConfinementError(value.startsWith('/') ? 'absolute' : 'outside-root', root);
};

const realOrSelf = async (target: string): Promise<string> => {
  try {
    return await fsp.realpath(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target;
    throw error;
  }
};

/** The real path of the deepest part of `target` that exists, with the rest appended. */
export const realOfDeepest = async (target: string, stop: string): Promise<string> => {
  const tail: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return tail.length ? path.join(/* turbopackIgnore: true */ real, ...tail.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (current === stop || path.dirname(current) === current) return target;
      tail.push(path.basename(current));
      current = path.dirname(current);
    }
  }
};

/**
 * `confine`, then the same check on real paths: the existing part of the target, symlinks followed, must still be
 * inside the real root. A target that does not exist yet (a write) is checked through its deepest existing parent.
 */
export const confineReal = async (root: string, ...parts: unknown[]): Promise<string> => {
  const target = confine(root, ...parts);
  const base = path.resolve(/* turbopackIgnore: true */ root);
  const realRoot = await realOrSelf(base);
  const realTarget = await realOfDeepest(target, base);
  if (realTarget === realRoot || !isInside(realRoot, realTarget)) throw new PathConfinementError('symlink-escape', base);
  return target;
};

/**
 * Whether `target`, symlinks followed, is `root` or inside it, both on real paths. An absolute path a request gives
 * (a project directory, a transcript, a job's stderr file) is checked this way, so a link cannot lead out of the root.
 * A target that does not exist yet is judged through its deepest existing parent; an unreadable root is never inside.
 */
export const realpathInside = async (root: string, target: string): Promise<boolean> => {
  if (typeof target !== 'string' || target.includes('\0') || !path.isAbsolute(target)) return false;
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(path.resolve(/* turbopackIgnore: true */ root));
  } catch {
    return false;
  }
  const resolved = path.resolve(/* turbopackIgnore: true */ target);
  const realTarget = await realOfDeepest(resolved, path.parse(resolved).root);
  return isInside(realRoot, realTarget);
};

/**
 * `realpathInside` for a synchronous caller (a hook's metadata applied in one turn of the status manager). The deepest
 * existing part is resolved; an unreadable root or a part that cannot be read is never inside.
 */
export const realpathInsideSync = (root: string, target: unknown): boolean => {
  if (typeof target !== 'string' || target.includes('\0') || !path.isAbsolute(target)) return false;
  try {
    const realRoot = fs.realpathSync(path.resolve(/* turbopackIgnore: true */ root));
    const tail: string[] = [];
    let current = path.resolve(/* turbopackIgnore: true */ target);
    for (;;) {
      try {
        const real = fs.realpathSync(current);
        return isInside(realRoot, tail.length ? path.join(/* turbopackIgnore: true */ real, ...tail.reverse()) : real);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(current) === current) return false;
        tail.push(path.basename(current));
        current = path.dirname(current);
      }
    }
  } catch {
    return false;
  }
};

/** The server's own state (`homes.ts`): tokens, keys, stores. A path a request gives for the server to read never lies in it. */
export { serverStateDir } from '@/lib/homes';

/** A file opened for a request, and what the check saw on the opened descriptor. */
export interface IVerifiedFile {
  handle: fsp.FileHandle;
  /** The real path of the opened descriptor. */
  realPath: string;
  stat: fs.Stats;
}

/**
 * The real path of an opened descriptor. On Linux it is the descriptor's own link in /proc, so a directory swapped for
 * a link between a check and the open cannot change it. Without /proc it is the real path of `file`, accepted only
 * when that path names the same inode (dev and ino) as the descriptor.
 */
const descriptorRealPath = async (handle: fsp.FileHandle, file: string, stat: fs.Stats): Promise<string | null> => {
  try {
    return await fsp.readlink(`/proc/self/fd/${handle.fd}`);
  } catch {
    try {
      const real = await fsp.realpath(file);
      const named = await fsp.stat(real);
      return named.dev === stat.dev && named.ino === stat.ino ? real : null;
    } catch {
      return null;
    }
  }
};

/**
 * Opens a file a request named, then judges the OPENED descriptor, never the path alone (S10 review r1 F3): the open
 * does not follow a link in the last component (`O_NOFOLLOW`) and does not wait on a FIFO (`O_NONBLOCK`); the
 * descriptor must be a regular file; its real path must pass `accept`. A refusal closes the descriptor and throws a
 * PathConfinementError; a missing file throws the open's own error (ENOENT).
 */
export const openChecked = async (
  file: unknown,
  accept: (realPath: string, stat: fs.Stats) => boolean | Promise<boolean>,
  root = '',
): Promise<IVerifiedFile> => {
  if (typeof file !== 'string') throw new PathConfinementError('not-a-string', root);
  if (file.includes('\0')) throw new PathConfinementError('nul', root);
  if (!path.isAbsolute(file)) throw new PathConfinementError('outside-root', root);
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new PathConfinementError('symlink-escape', root);
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new PathConfinementError('not-a-file', root);
    const realPath = await descriptorRealPath(handle, file, stat);
    if (realPath === null || !(await accept(realPath, stat))) throw new PathConfinementError('symlink-escape', root);
    return { handle, realPath, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
};

/**
 * Makes a NEW file for writing and judges the OPENED descriptor (S10 review r2 B): `O_CREAT | O_EXCL | O_NOFOLLOW`, so
 * the open never reuses or follows a file or link already at `file`; then the descriptor's real path must pass
 * `accept`. A refusal closes the descriptor, removes the file it made, and throws a PathConfinementError.
 */
export const createChecked = async (
  file: string,
  accept: (realPath: string) => boolean | Promise<boolean>,
  root = '',
  mode = 0o600,
): Promise<fsp.FileHandle> => {
  if (file.includes('\0')) throw new PathConfinementError('nul', root);
  if (!path.isAbsolute(file)) throw new PathConfinementError('outside-root', root);
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new PathConfinementError('symlink-escape', root);
    throw error;
  }
  const realPath = await descriptorRealPath(handle, file, await handle.stat());
  if (realPath !== null && (await accept(realPath))) return handle;
  await handle.close();
  await fsp.unlink(realPath ?? file).catch(() => undefined);
  throw new PathConfinementError('symlink-escape', root);
};

/** The real path of each root that exists; a root that cannot be resolved holds nothing. */
const realRoots = async (roots: readonly string[]): Promise<string[]> =>
  (await Promise.all(roots.map((root) => fsp.realpath(path.resolve(/* turbopackIgnore: true */ root)).catch(() => null))))
    .filter((root): root is string => root !== null);

/** `openChecked` with the rule every root-confined site uses: the descriptor's real path is strictly inside a root. */
export const openVerified = async (roots: readonly string[], file: unknown): Promise<IVerifiedFile> => {
  const real = await realRoots(roots);
  return openChecked(file, (realPath) => real.some((root) => realPath !== root && isInside(root, realPath)), roots[0] ?? '');
};

/**
 * Opens a file that a request named, read-only: `confineReal`, then `openVerified`, so a link or a swapped directory
 * between the check and the open is refused rather than followed.
 */
export const openConfined = async (root: string, ...parts: unknown[]): Promise<fsp.FileHandle> => {
  const target = await confineReal(root, ...parts);
  return (await openVerified([root], target)).handle;
};

export const readFileConfined = async (root: string, ...parts: unknown[]): Promise<Buffer> => {
  const handle = await openConfined(root, ...parts);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};
