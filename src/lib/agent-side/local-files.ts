import { randomBytes } from 'crypto';
import type { Dirent, Stats } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { createChecked, realOfDeepest } from '@/lib/confine';
import { deniedReason } from '@/lib/job-file-policy';
import {
  AGENT_FILE_TOO_LARGE, AGENT_READ_MAX_BYTES,
  type IAgentConfinedRule, type IAgentDirEntry, type IAgentFiles, type IAgentStat, type IAgentWriteOptions, type TAgentFileKind,
} from '@/lib/agent-side/types';

// The local agent side's files (S5b1): the fs calls the agent-home writers made before, behind IAgentFiles. Every path
// is absolute and NUL-free; the callers keep their S10 checks (`segment`, `confine`) on how they build a path.

/**
 * Throws unless `file` is an absolute, normalized path with no NUL byte and no `..` part (S5b1 review r1 F4): the path
 * the side opens is the path the caller judged. The runner side applies the same rule (S5c).
 */
export const assertAgentPath = (file: unknown): string => {
  if (typeof file !== 'string' || file === '' || file.includes('\0') || !path.isAbsolute(file)
    || path.normalize(file) !== file || file.split('/').includes('..')) {
    throw new TypeError(`agent-side path must be absolute, normalized and NUL-free: ${JSON.stringify(String(file)).slice(0, 80)}`);
  }
  return file;
};

/** Throws unless `name` is one path segment: a directory entry is never `.`, `..`, empty, or a name with `/` or NUL. */
export const assertEntryName = (name: string): string => {
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
    throw new TypeError(`agent-side entry name must be one segment: ${JSON.stringify(name).slice(0, 80)}`);
  }
  return name;
};

/** A file larger than the bound a read names (`code` `agent-file-too-large`). */
const tooLarge = (file: string, maxBytes: number): NodeJS.ErrnoException =>
  Object.assign(new Error(`${file} holds more than ${maxBytes} bytes`), { code: AGENT_FILE_TOO_LARGE });

/** The file as UTF-8, read up to one byte past `maxBytes`, so a file that grows while it is read is still refused. */
const read = async (file: string, options: { maxBytes?: number } = {}): Promise<string> => {
  const maxBytes = options.maxBytes ?? AGENT_READ_MAX_BYTES;
  const handle = await fs.open(assertAgentPath(file), 'r');
  try {
    const buffer = Buffer.alloc(Math.min(maxBytes + 1, Math.max((await handle.stat()).size + 1, 1)));
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw tooLarge(file, maxBytes);
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks).toString('utf-8');
  } finally {
    await handle.close();
  }
};

/** The real path of `file`, or of its deepest existing part with the rest appended (handoff-path's `realOf`). */
const realOf = (file: string): Promise<string> => {
  const resolved = path.resolve(/* turbopackIgnore: true */ file);
  return realOfDeepest(resolved, path.parse(resolved).root);
};

const isStrictlyInside = (root: string, target: string): boolean =>
  target !== root && target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** Why the real path `realPath` breaks `rule`, or null: strictly inside a real root, and in no denied folder. */
export const confinedRefusal = async (realPath: string, rule: IAgentConfinedRule): Promise<string | null> => {
  const realRoots = await Promise.all(rule.roots.map(realOf));
  if (!realRoots.some((root) => isStrictlyInside(root, realPath))) return 'it is in none of the given roots';
  return deniedReason(realPath, rule.denied ?? [], rule.exempt);
};

const createConfined = async (file: string, data: string | Buffer, rule: IAgentConfinedRule): Promise<void> => {
  assertAgentPath(file);
  const accept = async (realPath: string) => (await confinedRefusal(realPath, rule)) === null;
  const handle = await createChecked(file, accept, rule.roots[0] ?? '', rule.mode ?? 0o600);
  try {
    await handle.writeFile(data);
  } catch (error) {
    await handle.close();
    await fs.unlink(file).catch(() => undefined);
    throw error;
  }
  await handle.close();
};

const kindOf = (entry: Stats | Dirent): TAgentFileKind => {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isFile()) return 'file';
  if (entry.isDirectory()) return 'dir';
  return 'other';
};

/**
 * The temporary of an atomic write: a dot file beside the target, its own per write (pid + random). A dot name keeps a
 * reader that lists the folder (the hook spool drain) from taking a half-written file for a finished one.
 */
export const atomicTemporaryOf = (file: string): string =>
  path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);

const writeAtomic = async (file: string, data: string | Buffer, mode: number | undefined): Promise<void> => {
  const tmp = atomicTemporaryOf(file);
  try {
    await fs.writeFile(tmp, data, { mode, flag: 'wx' }); // 'wx': the temporary is new, never a file or link already there
    if (mode !== undefined) await fs.chmod(tmp, mode);
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
};

const write = async (file: string, data: string | Buffer, options: IAgentWriteOptions = {}): Promise<void> => {
  assertAgentPath(file);
  if (options.atomic && options.exclusive) throw new TypeError('an atomic write cannot be exclusive');
  if (options.atomic) return writeAtomic(file, data, options.mode);
  await fs.writeFile(file, data, { mode: options.mode, flag: options.exclusive ? 'wx' : 'w' });
};

const stat = async (file: string, options: { follow?: boolean } = {}): Promise<IAgentStat> => {
  const st = options.follow === false ? await fs.lstat(assertAgentPath(file)) : await fs.stat(assertAgentPath(file));
  return { kind: kindOf(st), size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs };
};

const list = async (dir: string): Promise<IAgentDirEntry[]> =>
  (await fs.readdir(assertAgentPath(dir), { withFileTypes: true }))
    .map((entry) => ({ name: assertEntryName(entry.name), kind: kindOf(entry) }));

const rm = async (target: string, options: { recursive?: boolean; force?: boolean; dir?: boolean } = {}): Promise<void> => {
  assertAgentPath(target);
  if (!options.dir) return fs.rm(target, { recursive: options.recursive ?? false, force: options.force ?? false });
  try {
    await fs.rmdir(target);
  } catch (error) {
    if (!(options.force && (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error;
  }
};

export const LOCAL_AGENT_FILES: IAgentFiles = {
  read,
  write,
  stat,
  list,
  rm,
  mkdir: async (dir, options = {}) => {
    await fs.mkdir(assertAgentPath(dir), { recursive: options.recursive ?? false, mode: options.mode });
  },
  symlink: async (target, link) => fs.symlink(target, assertAgentPath(link)),
  rename: async (from, to) => fs.rename(assertAgentPath(from), assertAgentPath(to)),
  chmod: async (target, mode) => fs.chmod(assertAgentPath(target), mode),
  createConfined,
};
