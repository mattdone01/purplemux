import { randomBytes } from 'crypto';
import type { Dirent, Stats } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import type { IAgentDirEntry, IAgentFiles, IAgentStat, IAgentWriteOptions, TAgentFileKind } from '@/lib/agent-side/types';

// The local agent side's files (S5b1): the fs calls the agent-home writers made before, behind IAgentFiles. Every path
// is absolute and NUL-free; the callers keep their S10 checks (`segment`, `confine`) on how they build a path.

/** Throws unless `file` is an absolute path with no NUL byte; the runner side applies the same rule (S5c). */
export const assertAgentPath = (file: unknown): string => {
  if (typeof file !== 'string' || file === '' || file.includes('\0') || !path.isAbsolute(file)) {
    throw new TypeError(`agent-side path must be absolute and NUL-free: ${JSON.stringify(String(file)).slice(0, 80)}`);
  }
  return file;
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
    await fs.writeFile(tmp, data, { mode, flag: 'wx' });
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
  (await fs.readdir(assertAgentPath(dir), { withFileTypes: true })).map((entry) => ({ name: entry.name, kind: kindOf(entry) }));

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
  read: async (file) => fs.readFile(assertAgentPath(file), 'utf-8'),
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
};
