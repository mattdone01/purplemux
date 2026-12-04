import { MAX_FILE_BYTES, ProtocolError, type IFileWire, type TFileCall } from '@/lib/agent-side/protocol';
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

/** A request and the bytes it carries (write, createConfined). */
export interface IFileCallWire {
  request: TFileRequest;
  data?: Buffer;
}

const bytesOf = (data: string | Buffer): Buffer => (Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf-8'));

/** Copies the fields of `from` that are set: the wire carries no undefined key. */
const defined = <T extends object>(from: T): Partial<T> =>
  Object.fromEntries(Object.entries(from).filter(([, value]) => value !== undefined)) as Partial<T>;

/** The server's half: each IAgentFiles call as a request and its bytes. */
export const fileCalls = {
  read: (file: string, options: { maxBytes?: number } = {}): IFileCallWire =>
    ({ request: { op: 'file', call: 'read', path: file, maxBytes: options.maxBytes ?? AGENT_READ_MAX_BYTES } }),
  write: (file: string, data: string | Buffer, options: IAgentWriteOptions = {}): IFileCallWire => {
    const bytes = bytesOf(data);
    return {
      request: { op: 'file', call: 'write', path: file, size: bytes.length, ...defined({ mode: options.mode, atomic: options.atomic, exclusive: options.exclusive }) },
      data: bytes,
    };
  },
  stat: (file: string, options: { follow?: boolean } = {}): IFileCallWire =>
    ({ request: { op: 'file', call: 'stat', path: file, follow: options.follow ?? true } }),
  list: (dir: string): IFileCallWire => ({ request: { op: 'file', call: 'list', path: dir } }),
  rm: (target: string, options: { recursive?: boolean; force?: boolean; dir?: boolean } = {}): IFileCallWire => ({
    request: { op: 'file', call: 'rm', path: target, recursive: options.recursive ?? false, force: options.force ?? false, dir: options.dir ?? false },
  }),
  mkdir: (dir: string, options: { recursive?: boolean; mode?: number } = {}): IFileCallWire =>
    ({ request: { op: 'file', call: 'mkdir', path: dir, recursive: options.recursive ?? false, ...defined({ mode: options.mode }) } }),
  symlink: (target: string, link: string): IFileCallWire => ({ request: { op: 'file', call: 'symlink', path: link, target } }),
  rename: (from: string, to: string): IFileCallWire => ({ request: { op: 'file', call: 'rename', path: from, to } }),
  chmod: (target: string, mode: number): IFileCallWire => ({ request: { op: 'file', call: 'chmod', path: target, mode } }),
  createConfined: (file: string, data: string | Buffer, rule: IAgentConfinedRule): IFileCallWire => {
    const bytes = bytesOf(data);
    return {
      request: {
        op: 'file', call: 'createConfined', path: file, size: bytes.length, roots: [...rule.roots],
        ...defined({ denied: rule.denied ? [...rule.denied] : undefined, exempt: rule.exempt, mode: rule.mode }),
      },
      data: bytes,
    };
  },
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
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs < 0) throw new ProtocolError('bad stat mtimeMs');
  return { kind: kind as TAgentFileKind, size: size as number, mode: mode as number, mtimeMs };
};

const checkList = (value: unknown): IAgentDirEntry[] => {
  if (!Array.isArray(value)) throw new ProtocolError('bad list answer');
  const names = new Set<string>();
  return value.map((entry) => {
    if (!isPlainObject(entry) || !hasExactKeys(entry, ['name', 'kind'])) throw new ProtocolError('bad list entry');
    // A name that leaves the folder (`..`, a path, an absolute path) is a lie, never a file to open (probe 26).
    if (!isEntryName(entry.name)) throw new ProtocolError(`bad list name ${JSON.stringify(String(entry.name)).slice(0, 80)}`);
    if (names.has(entry.name)) throw new ProtocolError('a list name twice');
    names.add(entry.name);
    if (typeof entry.kind !== 'string' || !KINDS.has(entry.kind)) throw new ProtocolError('bad list kind');
    return { name: entry.name, kind: entry.kind as TAgentFileKind };
  });
};

/**
 * The result of a file call from the runner's answer: a read's bytes as text, a stat or a list checked, or nothing.
 * Throws a ProtocolError for an answer the call cannot have.
 */
export const fileResultOf = (request: TFileRequest, answer: { hasValue: boolean; value: unknown; bytes: Buffer }): unknown => {
  if (request.call !== 'read' && answer.bytes.length > 0) throw new ProtocolError(`output for a ${request.call} call`);
  if (request.call === 'stat' || request.call === 'list') {
    if (!answer.hasValue) throw new ProtocolError(`a ${request.call} answer with no value`);
    return request.call === 'stat' ? checkStat(answer.value, request.follow !== false) : checkList(answer.value);
  }
  if (answer.hasValue) throw new ProtocolError(`a value for a ${request.call} call`);
  return request.call === 'read' ? answer.bytes.toString('utf-8') : undefined;
};

/** The most bytes a read's answer may carry: its bound, as UTF-8 of the decoded text (a bad byte is three). */
export const readLimitOf = (request: TFileRequest): number =>
  request.call === 'read' ? Math.min((request.maxBytes ?? AGENT_READ_MAX_BYTES) * 3, 3 * MAX_FILE_BYTES) : 0;
