import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';

export type TConfineRefusal = 'not-a-string' | 'empty' | 'nul' | 'absolute' | 'dot-segment' | 'outside-root' | 'symlink-escape';

const CODE = 'path-outside-root';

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
  const base = path.resolve(root);
  if (parts.length === 0) throw new PathConfinementError('empty', base);
  const checked = parts.map((part) => checkPart(part, base));
  const target = path.resolve(base, ...checked);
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
const realOfDeepest = async (target: string, stop: string): Promise<string> => {
  const tail: string[] = [];
  let current = target;
  for (;;) {
    try {
      const real = await fsp.realpath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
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
  const base = path.resolve(root);
  const realRoot = await realOrSelf(base);
  const realTarget = await realOfDeepest(target, base);
  if (realTarget === realRoot || !isInside(realRoot, realTarget)) throw new PathConfinementError('symlink-escape', base);
  return target;
};

/**
 * Opens a file that a request named, read-only: `confineReal`, then `O_NOFOLLOW`, so a symlink put in place of the
 * last component between the check and the open is refused (ELOOP) rather than followed.
 */
export const openConfined = async (root: string, ...parts: unknown[]): Promise<fsp.FileHandle> => {
  const target = await confineReal(root, ...parts);
  try {
    return await fsp.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new PathConfinementError('symlink-escape', path.resolve(root));
    throw error;
  }
};

export const readFileConfined = async (root: string, ...parts: unknown[]): Promise<Buffer> => {
  const handle = await openConfined(root, ...parts);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
};
