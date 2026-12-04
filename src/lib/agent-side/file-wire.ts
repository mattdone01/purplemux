import { assertFileRequest, isAgentPath, MAX_FILE_BYTES, MAX_LINK_TARGET, type TFileCall } from '@/lib/agent-side/file-grammar';
import { ProtocolError, type IFileWire } from '@/lib/agent-side/protocol';
import {
  AGENT_READ_MAX_BYTES,
  type IAgentConfinedRule, type IAgentDirEntry, type IAgentFiles, type IAgentStat, type IAgentWriteOptions, type TAgentFileKind,
} from '@/lib/agent-side/types';

// The agent file calls over the runner protocol (S5c-2; design §2.3, §R3-5). The server sends a call as one `file`
// request, and the bytes of a write as `win` chunks after it. The runner runs it on its own local side, where S10's
// descriptor checks run (the Q4 ruling). Everything the runner answers is untrusted: a name, a kind or a number that
// breaks the call's grammar is a lie, and the server drops the runner.

/** The fields of a file request, without its frame keys (t, id). */
export type TFileRequest = Omit<IFileWire, 't' | 'id'>;

/** A request and the bytes it carries (write, createConfined): text is sent as its UTF-8 bytes. */
export interface IFileCallWire {
  request: TFileRequest;
  data?: string | Buffer;
}

/** The request after the shared grammar (file-grammar.ts): a call that breaks it throws EINVAL here, on both sides. */
const checked = (call: IFileCallWire): IFileCallWire => {
  assertFileRequest(call.request as unknown as Record<string, unknown>);
  return call;
};

/** Copies the fields of `from` that are set: the wire carries no undefined key. */
const defined = <T extends object>(from: T): Partial<T> =>
  Object.fromEntries(Object.entries(from).filter(([, value]) => value !== undefined)) as Partial<T>;

/** The server's half: each IAgentFiles call as a request and its bytes. */
export const fileCalls = {
  read: (file: string, options: { maxBytes?: number } = {}): IFileCallWire =>
    checked({ request: { op: 'file', call: 'read', path: file, maxBytes: options.maxBytes ?? AGENT_READ_MAX_BYTES } }),
  write: (file: string, data: string | Buffer, options: IAgentWriteOptions = {}): IFileCallWire => checked({
    request: {
      op: 'file', call: 'write', path: file, size: Buffer.byteLength(data),
      ...defined({ mode: options.mode, atomic: options.atomic, exclusive: options.exclusive }),
    },
    data,
  }),
  stat: (file: string, options: { follow?: boolean } = {}): IFileCallWire =>
    checked({ request: { op: 'file', call: 'stat', path: file, follow: options.follow ?? true } }),
  list: (dir: string): IFileCallWire => checked({ request: { op: 'file', call: 'list', path: dir } }),
  realpath: (file: string): IFileCallWire => checked({ request: { op: 'file', call: 'realpath', path: file } }),
  readlink: (file: string): IFileCallWire => checked({ request: { op: 'file', call: 'readlink', path: file } }),
  rm: (target: string, options: { recursive?: boolean; force?: boolean; dir?: boolean } = {}): IFileCallWire => checked({
    request: { op: 'file', call: 'rm', path: target, recursive: options.recursive ?? false, force: options.force ?? false, dir: options.dir ?? false },
  }),
  mkdir: (dir: string, options: { recursive?: boolean; mode?: number } = {}): IFileCallWire =>
    checked({ request: { op: 'file', call: 'mkdir', path: dir, recursive: options.recursive ?? false, ...defined({ mode: options.mode }) } }),
  symlink: (target: string, link: string): IFileCallWire => checked({ request: { op: 'file', call: 'symlink', path: link, target } }),
  rename: (from: string, to: string): IFileCallWire => checked({ request: { op: 'file', call: 'rename', path: from, to } }),
  chmod: (target: string, mode: number): IFileCallWire => checked({ request: { op: 'file', call: 'chmod', path: target, mode } }),
  createConfined: (file: string, data: string | Buffer, rule: IAgentConfinedRule): IFileCallWire => checked({
    request: {
      op: 'file', call: 'createConfined', path: file, size: Buffer.byteLength(data), roots: [...rule.roots],
      ...defined({ denied: rule.denied ? [...rule.denied] : undefined, exempt: rule.exempt, mode: rule.mode }),
    },
    data,
  }),
} satisfies Record<TFileCall, (...args: never[]) => IFileCallWire>;

/** The runner's half: runs `request` on `files`. A read answers its text; stat and list answer their value. */
export const runFileCall = async (files: IAgentFiles, request: IFileWire, data: Buffer): Promise<unknown> => {
  switch (request.call) {
    case 'read':
      return files.read(request.path, { maxBytes: request.maxBytes });
    case 'write':
      return files.write(request.path, data, defined({ mode: request.mode, atomic: request.atomic, exclusive: request.exclusive }));
    case 'stat':
      return files.stat(request.path, { follow: request.follow });
    case 'list':
      return files.list(request.path);
    case 'realpath':
      return files.realpath(request.path);
    case 'readlink':
      return files.readlink(request.path);
    case 'rm':
      return files.rm(request.path, { recursive: request.recursive, force: request.force, dir: request.dir });
    case 'mkdir':
      return files.mkdir(request.path, defined({ recursive: request.recursive, mode: request.mode }));
    case 'symlink':
      return files.symlink(request.target!, request.path);
    case 'rename':
      return files.rename(request.path, request.to!);
    case 'chmod':
      return files.chmod(request.path, request.mode!);
    case 'createConfined':
      return files.createConfined(request.path, data, defined({ roots: request.roots!, denied: request.denied, exempt: request.exempt, mode: request.mode }) as IAgentConfinedRule);
    default:
      throw new ProtocolError('unknown file call');
  }
};

// --- the server's checks of an answer (§R3-5) ------------------------------------------------------------------------

const KINDS: ReadonlySet<string> = new Set<TAgentFileKind>(['file', 'dir', 'symlink', 'other']);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** One path segment: never empty, `.`, `..`, or a name with `/` or NUL (S5b1's `assertEntryName`). */
export const isEntryName = (name: unknown): name is string =>
  typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0') && name.length <= 255;

const checkStat = (value: unknown, follow: boolean): IAgentStat => {
  if (!isPlainObject(value) || !hasExactKeys(value, ['kind', 'size', 'mode', 'mtimeMs'])) throw new ProtocolError('bad stat answer');
  const { kind, size, mode, mtimeMs } = value;
  if (typeof kind !== 'string' || !KINDS.has(kind)) throw new ProtocolError('bad stat kind');
  // A stat that follows links never ends on one.
  if (follow && kind === 'symlink') throw new ProtocolError('a followed stat answered a link');
  if (!Number.isSafeInteger(size) || (size as number) < 0) throw new ProtocolError('bad stat size');
  if (!Number.isSafeInteger(mode) || (mode as number) < 0 || (mode as number) > 0o7777) throw new ProtocolError('bad stat mode');
  // Any finite time: a file may carry a time before 1970 (review r1 (1)).
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) throw new ProtocolError('bad stat mtimeMs');
  return { kind: kind as TAgentFileKind, size: size as number, mode: mode as number, mtimeMs };
};

/** A realpath answer: one absolute, normalized path with no `..` part, at most MAX_LINK_TARGET long. */
const checkRealPath = (value: unknown): string => {
  if (!isAgentPath(value) || value.length > MAX_LINK_TARGET) throw new ProtocolError('bad realpath answer');
  return value;
};

/** A readlink answer: the link's text, never empty, with no NUL, at most MAX_LINK_TARGET long (the symlink call's bound). */
const checkLinkText = (value: unknown): string => {
  if (typeof value !== 'string' || value === '' || value.includes('\0') || value.length > MAX_LINK_TARGET) {
    throw new ProtocolError('bad readlink answer');
  }
  return value;
};

/**
 * One entry of a list answer. A name that leaves the folder (`..`, a path, an absolute path) is a lie, never a file to
 * open (probe 26). Two names may be the same text: names that are not UTF-8 decode alike, on both sides (review r1 (1)).
 */
export const checkListEntry = (entry: unknown): IAgentDirEntry => {
  if (!isPlainObject(entry) || !hasExactKeys(entry, ['name', 'kind'])) throw new ProtocolError('bad list entry');
  if (!isEntryName(entry.name)) throw new ProtocolError(`bad list name ${JSON.stringify(String(entry.name)).slice(0, 80)}`);
  if (typeof entry.kind !== 'string' || !KINDS.has(entry.kind)) throw new ProtocolError('bad list kind');
  return { name: entry.name, kind: entry.kind as TAgentFileKind };
};

/** A list answer as it arrives: the declared count, then the entries, each checked. */
export interface IListAnswer {
  count: number;
  entries: IAgentDirEntry[];
}

/**
 * The result of a file call from the runner's answer: a read's bytes as text, a stat or a list checked, or nothing.
 * Throws a ProtocolError for an answer the call cannot have.
 */
export const fileResultOf = (
  request: TFileRequest,
  answer: { hasValue: boolean; value: unknown; bytes: Buffer; list?: IListAnswer },
): unknown => {
  if (request.call !== 'read' && answer.bytes.length > 0) throw new ProtocolError(`output for a ${request.call} call`);
  if (request.call !== 'list' && answer.list) throw new ProtocolError(`a list answer for a ${request.call} call`);
  if (request.call === 'stat') {
    if (!answer.hasValue) throw new ProtocolError('a stat answer with no value');
    return checkStat(answer.value, request.follow !== false);
  }
  if (request.call === 'realpath') {
    if (!answer.hasValue) throw new ProtocolError('a realpath answer with no value');
    return checkRealPath(answer.value);
  }
  if (request.call === 'readlink') {
    if (!answer.hasValue) throw new ProtocolError('a readlink answer with no value');
    return checkLinkText(answer.value);
  }
  if (answer.hasValue) throw new ProtocolError(`a value for a ${request.call} call`);
  if (request.call === 'list') {
    if (!answer.list) throw new ProtocolError('a list answer with no count');
    if (answer.list.entries.length !== answer.list.count) {
      throw new ProtocolError(`a list answer of ${answer.list.entries.length} entries, short of its count ${answer.list.count}`);
    }
    return answer.list.entries;
  }
  return request.call === 'read' ? answer.bytes.toString('utf-8') : undefined;
};

/** The most bytes a read's answer may carry: its bound, as UTF-8 of the decoded text (a bad byte is three). */
export const readLimitOf = (request: TFileRequest): number =>
  request.call === 'read' ? Math.min((request.maxBytes ?? AGENT_READ_MAX_BYTES) * 3, 3 * MAX_FILE_BYTES) : 0;
