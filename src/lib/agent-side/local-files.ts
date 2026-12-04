import { randomBytes } from 'crypto';
import { constants as fsConstants, type BigIntStats, type Dirent, type Stats } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { createChecked, isSafeSegment, openChecked, PathConfinementError, realOfDeepest } from '@/lib/confine';
import { isInsideOrSame } from '@/lib/homes';
import { deniedReason } from '@/lib/job-file-policy';
import { LISTS_ENTRY_TYPES, sharedMountTable } from '@/lib/mount-table';
import { listTooLarge } from '@/lib/agent-side/file-grammar';
import { assertTailRequest, samePin } from '@/lib/agent-side/tail-grammar';
import { fileCalls } from '@/lib/agent-side/file-wire';
import {
  AGENT_FILE_REPLACED, AGENT_NOT_REGULAR, AGENT_FILE_TOO_LARGE, AGENT_LIST_MAX_ENTRIES, AGENT_READ_MAX_BYTES,
  type IAgentConfinedRule, type IAgentDirEntry, type IAgentFilePin, type IAgentFiles, type IAgentListOptions, type IAgentReadRule, type IAgentStat,
  type IAgentTail,
  type IAgentTailRequest, type IAgentWriteOptions, type TAgentFileKind,
} from '@/lib/agent-side/types';

// The local agent side's files (S5b1): the fs calls the agent-home writers made before, behind IAgentFiles. Every path
// is absolute and NUL-free; the callers keep their S10 checks (`segment`, `confine`) on how they build a path. Each
// call first passes the grammar the runner side uses (file-grammar.ts through `fileCalls`, S5c-2 review r1 (3)), so
// a call refused in one mode is refused in the other, with code EINVAL.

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

/** A file that is not a regular file: a folder keeps EISDIR; a FIFO, a socket or a device gets AGENT_NOT_REGULAR. */
const notRegular = (file: string, isDirectory: boolean): NodeJS.ErrnoException =>
  isDirectory
    ? Object.assign(new Error(`EISDIR: illegal operation on a directory: ${file}`), { code: 'EISDIR' })
    : Object.assign(new Error(`${file} is not a regular file`), { code: AGENT_NOT_REGULAR });

/**
 * Opens an agent file for a read or a write that waits for nothing (#146 r1 gate): `O_NONBLOCK`, so a FIFO never holds
 * a threadpool thread (a read open with no writer, a write open with no reader), then the descriptor must be a regular
 * file before any byte moves. A FIFO with no reader refuses a write open (ENXIO): that is the same refusal. A link is
 * still followed, as before. On a regular file with a lease, `O_NONBLOCK` gives EAGAIN at once (no wait for the break).
 * `O_NOCTTY`: a tty never becomes the controlling terminal of a session leader (a service), so no hangup ends it.
 */
const openRegular = async (file: string, flags: number, mode?: number): Promise<{ handle: fs.FileHandle; st: Stats }> => {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, flags | fsConstants.O_NONBLOCK | fsConstants.O_NOCTTY, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENXIO') throw notRegular(file, false);
    throw error;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw notRegular(file, st.isDirectory());
    return { handle, st };
  } catch (error) {
    await handle.close();
    throw error;
  }
};

/** The file as UTF-8, read up to one byte past `maxBytes`, so a file that grows while it is read is still refused. */
const read = async (file: string, options: { maxBytes?: number } = {}): Promise<string> => {
  fileCalls.read(file, options);
  const maxBytes = options.maxBytes ?? AGENT_READ_MAX_BYTES;
  const { handle, st } = await openRegular(assertAgentPath(file), fsConstants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(Math.min(maxBytes + 1, Math.max(st.size + 1, 1)));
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

/**
 * `call` on each item, one after the other: one file call of the agent side holds at most one threadpool thread at a
 * time, so the runner's mount lanes (runner-fs-lanes.ts) count its threads, and a failure settles the call only when
 * nothing it started is still on the pool (#219 r1 (2)). The lists are a rule's few folders.
 */
const eachInTurn = async <T, R>(items: readonly T[], call: (item: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = [];
  for (const item of items) out.push(await call(item));
  return out;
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
  const realRoots = await eachInTurn(rule.roots, realOf);
  if (!realRoots.some((root) => isStrictlyInside(root, realPath))) return 'it is in none of the given roots';
  return deniedReason(realPath, rule.denied ?? [], rule.exempt);
};

const createConfined = async (file: string, data: string | Buffer, rule: IAgentConfinedRule): Promise<void> => {
  fileCalls.createConfined(file, data, rule);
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

const realOrSelf = async (p: string): Promise<string> => fs.realpath(p).catch(() => path.resolve(/* turbopackIgnore: true */ p));

/**
 * The judge of a read rule (S5b2-2a): a predicate on a real path, with the rule's real paths resolved once. The one
 * judge of `tail` and of path-validation's check of a transcript not written yet. A root that cannot be resolved, a
 * root outside `home`, or a `rel` part that is not one safe name admits nothing.
 */
export const readRuleJudge = (rule: IAgentReadRule): Promise<(realPath: string) => boolean> => ruleJudgeWith(rule, LOCAL_RULE_REALS);

/** How a judge resolves the real paths of a rule's folders: `strict` gives null when it cannot, `orSelf` the path itself. */
export interface IRuleReals {
  strict(p: string): Promise<string | null>;
  orSelf(p: string): Promise<string>;
}

const LOCAL_RULE_REALS: IRuleReals = { strict: (p) => fs.realpath(p).catch(() => null), orSelf: realOrSelf };

/**
 * `readRuleJudge` with the rule's real paths resolved by `reals` (S5b2-2d part 7c-2): the server's check of a transcript
 * not written yet asks the agent side, so it judges as the side's own tail does.
 */
export const ruleJudgeWith = async (rule: IAgentReadRule, reals: IRuleReals): Promise<(realPath: string) => boolean> => {
  const refuseAll = () => false;
  if (rule.rel && !rule.rel.every((part) => isSafeSegment(part))) return refuseAll;
  const realRoot = await reals.strict(rule.root);
  if (realRoot === null) return refuseAll;
  if (rule.home !== undefined && !isInsideOrSame(await reals.orSelf(rule.home), realRoot)) return refuseAll;
  const isDenied = await deniedJudge(rule, reals);
  const exact = rule.rel ? path.join(realRoot, ...rule.rel) : null;
  return (realPath) => {
    const placed = exact !== null ? realPath === exact : isStrictlyInside(realRoot, realPath);
    return placed && !isDenied(realPath);
  };
};

/** Whether a real path is in a denied folder of `rule` and in none of its allowed folders. */
const deniedJudge = async (rule: IAgentReadRule, reals: IRuleReals): Promise<(realPath: string) => boolean> => {
  const denied = await eachInTurn(rule.denied ?? [], (p) => reals.orSelf(p));
  const allowed = await eachInTurn(rule.allowed ?? [], (p) => reals.orSelf(p));
  return (realPath) => denied.some((root) => isInsideOrSame(root, realPath)) && !allowed.some((root) => isInsideOrSame(root, realPath));
};

/**
 * The file a tail opens, and its judge (S5b2-2d). With `linkHome`, a link is followed when the link itself sits where
 * the rule places a file: its final target, through any chain of links, is then judged by `accept`, or by being
 * strictly inside `linkHome` and in no denied folder (openChecked judges the opened descriptor's real path). A link placed elsewhere, or a target out of both, is refused as before (`symlink-escape`). A
 * link with no target gives ENOENT, as an absent file does.
 */
const tailTarget = async (
  file: string,
  rule: IAgentReadRule,
  accept: (realPath: string) => boolean,
): Promise<{ target: string; judge: (realPath: string) => boolean }> => {
  const plain = { target: file, judge: accept };
  if (rule.linkHome === undefined) return plain;
  const link = await fs.lstat(file);
  if (!link.isSymbolicLink()) return plain;
  const location = path.join(await fs.realpath(path.dirname(file)), path.basename(file));
  if (!accept(location)) throw new PathConfinementError('symlink-escape', rule.root);
  const target = await fs.realpath(file);
  const linkHome = await realOrSelf(rule.linkHome);
  const isDenied = await deniedJudge(rule, LOCAL_RULE_REALS);
  return {
    target,
    judge: (realPath) => accept(realPath) || (isStrictlyInside(linkHome, realPath) && !isDenied(realPath)),
  };
};

/**
 * The pin of an opened file: the one place a pin is made. A bigint stat keeps dev and ino as signed 64-bit numbers, so
 * one at 2^63 or more reads negative; BigInt.asUintN gives it back as the unsigned number the kernel holds (#172 F2).
 * The birth time is statx btime (F6). It is '0' where the stat gives no birth time: 0, or a birth equal to the ctime,
 * which is what Node fills in when statx is refused (a seccomp profile, ENOSYS, or libuv's fallback once switched on
 * for the process, #172 r2 R2-1). A file never changed since its birth also pins '0'; it loses only the extra check.
 */
export const filePinOf = (st: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>): IAgentFilePin => ({
  dev: BigInt.asUintN(64, st.dev).toString(),
  ino: BigInt.asUintN(64, st.ino).toString(),
  birth: st.birthtimeNs === st.ctimeNs ? '0' : BigInt.asUintN(64, st.birthtimeNs).toString(),
});

/**
 * A file too large for a tail's numbers (#172 F1): its size passes Number.MAX_SAFE_INTEGER (a sparse file can), so no
 * offset or size of it is exact. That call is refused before any byte is read (`code` EOVERFLOW, the errno name).
 */
const overflow = (file: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`EOVERFLOW: ${file} is larger than ${Number.MAX_SAFE_INTEGER} bytes`), { code: 'EOVERFLOW' });

/** The file a tail opened is not the one the caller pinned (`code` AGENT_FILE_REPLACED). */
const replaced = (file: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`${file} is no longer the file read before`), { code: AGENT_FILE_REPLACED });

const tail = async (file: string, request: IAgentTailRequest): Promise<IAgentTail> => {
  // The one tail grammar (tail-grammar.ts): the runner side applies it before it sends (S5c-4).
  assertTailRequest(file, request);
  const { target, judge } = await tailTarget(file, request.rule, await readRuleJudge(request.rule));
  const { handle } = await openChecked(target, (realPath) => judge(realPath), request.rule.root);
  try {
    const st = await handle.stat({ bigint: true });
    const pin = filePinOf(st);
    if (request.expect && !samePin(request.expect, pin)) throw replaced(file);
    if (st.size > BigInt(Number.MAX_SAFE_INTEGER)) throw overflow(file);
    const size = Number(st.size);
    const start = request.offset === 'end' ? Math.max(0, size - request.maxBytes) : request.offset;
    const want = Math.max(0, Math.min(request.maxBytes, size - start));
    const data = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await handle.read(data, got, want - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { data: data.subarray(0, got), offset: start, end: start + got, size, mtimeMs: Number(st.mtimeMs), pin };
  } finally {
    await handle.close();
  }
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
  fileCalls.write(file, data, options);
  assertAgentPath(file);
  if (options.atomic && options.exclusive) throw new TypeError('an atomic write cannot be exclusive');
  if (options.atomic) return writeAtomic(file, data, options.mode);
  // 'wx' makes a new file and never opens one already there; 'w' opens what is there, so it must be a regular file,
  // checked before the truncate.
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | (options.exclusive ? fsConstants.O_EXCL : 0);
  const { handle } = await openRegular(file, flags, options.mode ?? 0o666);
  try {
    if (!options.exclusive) await handle.truncate(0);
    await handle.writeFile(data);
  } finally {
    await handle.close();
  }
};

const stat = async (file: string, options: { follow?: boolean } = {}): Promise<IAgentStat> => {
  fileCalls.stat(file, options);
  const st = options.follow === false ? await fs.lstat(assertAgentPath(file)) : await fs.stat(assertAgentPath(file));
  return { kind: kindOf(st), size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtimeMs };
};

/**
 * A folder's entries (later_list_dirent_fanout). Node's readdir with types starts one lstat per entry whose type the
 * listing does not name, all at once, in one call: on a mount that hangs, one lane slot would then hold many pool
 * threads. So the types come from the listing only on a file system that names them and cannot hang
 * (LISTS_ENTRY_TYPES, by the type the mount table gives). Elsewhere, or with no type known, the names come first, then
 * one lstat at a time, as the rm walk does (#219): an entry gone on the way is skipped, and the first other error ends
 * the call with nothing of it still running.
 */
const list = async (dir: string, options: IAgentListOptions = {}): Promise<IAgentDirEntry[]> => {
  fileCalls.list(dir);
  const target = assertAgentPath(dir);
  const fsType = options.fsType === undefined ? sharedMountTable().typeOf(target) : options.fsType;
  if (fsType !== null && LISTS_ENTRY_TYPES.has(fsType)) {
    const entries = await fs.readdir(target, { withFileTypes: true });
    // More entries than a list answers (S5c-2 review r1 (2)); the runner side refuses the same.
    if (entries.length > AGENT_LIST_MAX_ENTRIES) throw listTooLarge(dir, entries.length);
    return entries.map((entry) => ({ name: assertEntryName(entry.name), kind: kindOf(entry) }));
  }
  const names = await fs.readdir(target);
  if (names.length > AGENT_LIST_MAX_ENTRIES) throw listTooLarge(dir, names.length);
  const entries: IAgentDirEntry[] = [];
  for (const name of names) {
    let entry: Stats;
    try {
      entry = await fs.lstat(path.join(target, assertEntryName(name)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    entries.push({ name, kind: kindOf(entry) });
  }
  return entries;
};

/**
 * A recursive rm as a walk of one call at a time (#219 r1 (2)). Node's own recursive rm starts a call per entry at once
 * and settles at the first error while its siblings still run, so one lane slot could hold many pool threads and free
 * itself early. Here a link is removed, never followed; an entry that is gone on the way is skipped, as Node's rm does;
 * and the first other error ends the walk with nothing of it still running.
 */
const removeTree = async (target: string): Promise<void> => {
  let isDir: boolean;
  try {
    isDir = (await fs.lstat(target)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (isDir) {
    let names: string[];
    try {
      names = await fs.readdir(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const name of names) await removeTree(path.join(target, name));
  }
  try {
    await (isDir ? fs.rmdir(target) : fs.unlink(target));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
};

const rm = async (target: string, options: { recursive?: boolean; force?: boolean; dir?: boolean } = {}): Promise<void> => {
  fileCalls.rm(target, options);
  assertAgentPath(target);
  if (!options.dir && options.recursive) {
    // The root missing is ENOENT unless `force`, as fs.rm says it; below the root, gone is gone.
    if (!options.force) await fs.lstat(target);
    return removeTree(target);
  }
  if (!options.dir) return fs.rm(target, { recursive: false, force: options.force ?? false });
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
    fileCalls.mkdir(dir, options);
    await fs.mkdir(assertAgentPath(dir), { recursive: options.recursive ?? false, mode: options.mode });
  },
  symlink: async (target, link) => {
    fileCalls.symlink(target, link);
    return fs.symlink(target, assertAgentPath(link));
  },
  rename: async (from, to) => {
    fileCalls.rename(from, to);
    return fs.rename(assertAgentPath(from), assertAgentPath(to));
  },
  chmod: async (target, mode) => {
    fileCalls.chmod(target, mode);
    return fs.chmod(assertAgentPath(target), mode);
  },
  realpath: async (file) => {
    fileCalls.realpath(file);
    return fs.realpath(assertAgentPath(file));
  },
  readlink: async (file) => {
    fileCalls.readlink(file);
    return fs.readlink(assertAgentPath(file));
  },
  createConfined,
  tail,
};
