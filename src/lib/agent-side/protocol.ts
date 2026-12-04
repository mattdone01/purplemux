import os from 'os';
import path from 'path';
import { fileRequestError, isAgentPath, MAX_FILE_BYTES, type TFileCall } from '@/lib/agent-side/file-grammar';
import { procFindRequestError, procRequestError } from '@/lib/agent-side/proc';
import { isAgentSignal } from '@/lib/agent-side/signal';
import { tailRequestError } from '@/lib/agent-side/tail-grammar';
import {
  AGENT_FILE_REPLACED, AGENT_FILE_TOO_LARGE, AGENT_HOME_CWD, AGENT_LIST_MAX_ENTRIES, AGENT_LIST_TOO_LARGE, AGENT_NOT_REGULAR,
  AGENT_UNKNOWN_CODE,
} from '@/lib/agent-side/types';
import { PATH_CONFINEMENT_CODE } from '@/lib/confine';
import type {
  IAgentFilePin, IAgentReadRule, IAgentSignalRequest, TAgentEnv, TAgentEnvBase, TAgentProcEnvName, TAgentProcField,
} from '@/lib/agent-side/types';

// The runner protocol (service-user mode, S5c; design §R2-D1 "Runner protocol limits (F10)"). The server and the
// runner exchange frames over one unix socket: a 4-byte big-endian length, then that many bytes of one JSON object.
// Each side checks every frame it reads against the exact shapes below. A frame that breaks a limit or a shape is a
// protocol error: the reader drops the connection and logs it, and never acts on any part of that frame.

/** The most bytes in one frame's body. */
export const MAX_FRAME_BYTES = 1024 * 1024;
/** The deepest nesting of objects and arrays in one frame. */
export const MAX_FRAME_DEPTH = 32;
/** The most bytes of output in one `out` frame, and in one stream `data` or `sin` frame. */
export const MAX_CHUNK_BYTES = 64 * 1024;
/** The most requests one side may have open at the other. */
export const MAX_IN_FLIGHT = 64;
/** The most pty and process streams at one time (S5d). */
export const MAX_STREAMS = 256;
/**
 * Flow control per stream (§R2-D1 F10): the server gives credit in steps of this many bytes, and the runner sends no
 * more stream bytes than it was given. With no credit left the runner stops its reads, and the pty (tmux) holds the
 * output. A stream opens with one step.
 */
export const STREAM_CREDIT_STEP = 256 * 1024;
/** The largest terminal, in columns or rows. */
export const MAX_TERMINAL_SIZE = 10_000;
/** Each side sends a heartbeat this often. */
export const HEARTBEAT_MS = 5_000;
/** A side that sent nothing for this long is dead, and its connection is dropped. */
export const DEAD_AFTER_MS = 15_000;
/** How often each side checks for a silent peer, so a dead one is dropped within a second of DEAD_AFTER_MS. */
export const DEAD_CHECK_MS = 1_000;
/**
 * The runner's exec bound (review r1 F1): at the request's timeout it sends SIGTERM to the child's process group, this
 * long after it SIGKILL, and then it answers ETIMEDOUT. So every exec is answered by timeoutMs plus this.
 */
export const KILL_GRACE_MS = 2_000;
/** The runner sends its hello this soon after it connects, or the server drops it. */
export const HELLO_WITHIN_MS = 5_000;
/** The largest `maxBuffer` an exec may ask for: the runner buffers it whole. */
export const MAX_EXEC_BUFFER = 64 * 1024 * 1024;
/** The longest timeout an exec may ask for (one hour). */
export const MAX_EXEC_TIMEOUT_MS = 60 * 60 * 1000;
// The file-call bounds and grammar are shared with the local side (S5c-2 review r1 (3)).
export { FILE_CALLS, isAgentPath, MAX_FILE_BYTES, MAX_LINK_TARGET, MAX_RULE_PATHS, type TFileCall } from '@/lib/agent-side/file-grammar';
/**
 * The most bytes of writes (and confined creates) in flight to the runner at one time: sent and not yet answered
 * (review #146 r1 gate). The runner buffers a write whole before it runs it, so without a total, 64 writes of 64 MiB
 * hold 4 GiB. Two of the largest writes fit, so one large write never waits for a small one to end. The server queues a
 * write past the total; the runner refuses one that the server sends past it anyway (AGENT_UPLOAD_BUDGET_FULL).
 */
export const MAX_UPLOAD_BYTES_IN_FLIGHT = 2 * MAX_FILE_BYTES;
/** The code of the runner's refusal of a write past MAX_UPLOAD_BYTES_IN_FLIGHT: that write only, never the connection. */
export const AGENT_UPLOAD_BUDGET_FULL = 'agent-upload-budget-full';
/** A file call is answered within this. */
export const FILE_ANSWER_MS = 30_000;
/**
 * The most entries in one `ent` frame of a list answer. A name is at most 255 characters, 1,530 bytes of JSON at worst
 * (each a \uXXXX escape), so 512 entries stay under the 1 MiB frame.
 */
export const MAX_LIST_CHUNK = 512;
/** After an exec's own timeout, the server waits this long for the answer; then the runner is broken. */
export const ANSWER_GRACE_MS = 10_000;
/** A signal is answered within this. */
export const SIGNAL_ANSWER_MS = 5_000;
/**
 * The most watches armed on one connection (S5 Q2 ruling (a) 2), apart from the 256 streams. A watch past it is refused
 * with ELIMIT.
 */
export const MAX_WATCHES = 512;
/** The runner sends at most one `chg` for a watch in each tick of this length: one pending bit per watch (Q2 3). */
export const WATCH_TICK_MS = 10;
/**
 * The most tails one connection holds at the runner at one time (S5c-4): sent and not yet answered, a tail the server
 * gave up on at its deadline included. With AGENT_TAIL_MAX_BYTES each, a connection carries at most 4 MiB of tail bytes
 * at once. The server holds a further tail in its queue; a runner that is sent one more drops the connection.
 */
export const MAX_TAILS = 8;
/**
 * The most tails one runner process reads at one time, across its connections (#172 F4, as #164 bounds writes). A read
 * that hangs keeps its buffer after its connection ends; two connections' worth fit, so a new connection runs a full set
 * while the hung reads of the one before it end. The runner refuses a tail past it (AGENT_TAIL_BUDGET_FULL).
 */
export const MAX_PROCESS_TAILS = 2 * MAX_TAILS;
/** The code of the runner's refusal of a tail past MAX_PROCESS_TAILS: that tail only, never the connection. */
export const AGENT_TAIL_BUDGET_FULL = 'agent-tail-budget-full';
/**
 * The most `proc` reads one connection holds at the runner at one time (later_runner_proc): sent and not yet answered,
 * one the server gave up on at its deadline included. The server holds a further read in its queue; a runner that is
 * sent one more drops the connection.
 */
export const MAX_PROCS = 32;
/** The most `procFind` scans one connection holds at the runner at one time, as MAX_PROCS. */
export const MAX_FINDS = 2;
/** A `proc` read is answered within this. A read of a process in D state can hang on its memory lock; it then stays held. */
export const PROC_ANSWER_MS = 5_000;
/** A `procFind` scan is answered within this: a busy host has thousands of processes. */
export const FIND_ANSWER_MS = 15_000;
/**
 * The code of the runner's refusal of a `proc` or `procFind` past its process budget (runner-budgets.ts): that call
 * only, never the connection.
 */
export const AGENT_PROC_BUDGET_FULL = 'agent-proc-budget-full';
/**
 * The protocol version in the hello. 2: the tail op (S5c-4), with the birth time in its pin. 3: the file call `realpath`
 * (S5b2-2d part 5). 4: the read rule's `linkHome` (S5b2-2d): a runner of 3 would read a rule with it as one without, so
 * the server refuses it at the hello. 5: the file call `readlink` (S5b2-2d part 7c-3). 6: the `proc` and `procFind` ops
 * (later_runner_proc).
 */
export const PROTOCOL_VERSION = 6;
/** The longest error message a runner may send; the runner cuts a longer one. */
export const MAX_ERROR_MESSAGE = 8 * 1024;

/** A broken limit or shape. The connection is dropped with this reason in the log line. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

// --- frames -------------------------------------------------------------------------------------------------------

/**
 * The nesting depth of a JSON text, counted before it is parsed, so a deep text never reaches the parser. Brackets
 * inside strings do not count.
 */
export const jsonDepth = (text: string): number => {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i += 1; // a backslash: the next character is escaped
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      depth += 1;
      if (depth > max) max = depth;
    } else if (c === 0x7d || c === 0x5d) depth -= 1;
  }
  return max;
};

/** One frame for `message`. Throws a ProtocolError when the frame would break a limit: the caller refuses the call. */
export const encodeFrame = (message: object): Buffer => {
  const text = JSON.stringify(message);
  const body = Buffer.from(text, 'utf-8');
  if (body.length > MAX_FRAME_BYTES) throw new ProtocolError(`frame of ${body.length} bytes is over ${MAX_FRAME_BYTES}`);
  if (jsonDepth(text) > MAX_FRAME_DEPTH) throw new ProtocolError(`frame nests deeper than ${MAX_FRAME_DEPTH}`);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
};

/**
 * Reads frames from a byte stream. `push` returns every whole frame the bytes complete, as parsed JSON objects, or
 * throws a ProtocolError: a length of 0 or over the limit (read from the 4-byte head, before any body is kept), text
 * that is not UTF-8 JSON, a top level that is not an object, or nesting past the limit.
 */
export class FrameReader {
  private readonly head = Buffer.alloc(4);
  private headFill = 0;
  /** The body of the frame being read: allocated whole when its head is in, so a drip of small chunks costs no more. */
  private body: Buffer | null = null;
  private bodyFill = 0;

  push(chunk: Buffer): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    let at = 0;
    while (at < chunk.length) {
      if (this.body === null) {
        const count = Math.min(4 - this.headFill, chunk.length - at);
        chunk.copy(this.head, this.headFill, at, at + count);
        this.headFill += count;
        at += count;
        if (this.headFill < 4) break;
        this.headFill = 0;
        const length = this.head.readUInt32BE(0);
        if (length === 0 || length > MAX_FRAME_BYTES) throw new ProtocolError(`frame length ${length} is outside 1..${MAX_FRAME_BYTES}`);
        this.body = Buffer.allocUnsafe(length);
        this.bodyFill = 0;
      }
      const count = Math.min(this.body.length - this.bodyFill, chunk.length - at);
      chunk.copy(this.body, this.bodyFill, at, at + count);
      this.bodyFill += count;
      at += count;
      if (this.bodyFill < this.body.length) break;
      const body = this.body;
      this.body = null;
      out.push(parseBody(body));
    }
    return out;
  }
}

const UTF8 = new TextDecoder('utf-8', { fatal: true });

const parseBody = (body: Buffer): Record<string, unknown> => {
  let text: string;
  try {
    text = UTF8.decode(body);
  } catch {
    throw new ProtocolError('frame is not UTF-8');
  }
  if (jsonDepth(text) > MAX_FRAME_DEPTH) throw new ProtocolError(`frame nests deeper than ${MAX_FRAME_DEPTH}`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError('frame is not JSON');
  }
  if (!isPlainObject(value)) throw new ProtocolError('frame is not an object');
  return value;
};

// --- shapes -------------------------------------------------------------------------------------------------------

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The keys of `value` are all in `required` plus `optional`, and every required key is there. */
const exactKeys = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void => {
  for (const key of required) if (!Object.hasOwn(value, key)) throw new ProtocolError(`missing key ${key}`);
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) throw new ProtocolError(`unknown key ${key.slice(0, 40)}`);
  }
};

const isId = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isBool = (value: unknown): value is boolean => typeof value === 'boolean';
const isString = (value: unknown): value is string => typeof value === 'string';
/** A signal the runner reports (an exit, an error): any the kernel knows. A request takes only AGENT_SIGNALS. */
const isSignalName = (value: unknown): value is NodeJS.Signals => isString(value) && Object.hasOwn(os.constants.signals, value);
const isPositiveInt = (value: unknown, max: number): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) <= max;

/** An absolute, normalized path with no NUL, or AGENT_HOME_CWD. */
const isCwd = (value: unknown): value is string =>
  isString(value) && (value === AGENT_HOME_CWD || (path.isAbsolute(value) && path.normalize(value) === value && !value.includes('\0')));

/** One directory entry name, as the local side's `assertEntryName` takes it. */
const isEntryName = (value: unknown): value is string =>
  isString(value) && value !== '' && value !== '.' && value !== '..' && !value.includes('/') && !value.includes('\0');

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The bytes of a base64 field; throws for text that is not canonical base64. */
export const bytesOfBase64 = (value: unknown): Buffer => {
  if (!isString(value) || value.length % 4 !== 0 || !BASE64.test(value)) throw new ProtocolError('not base64');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) throw new ProtocolError('not canonical base64');
  return bytes;
};

// --- server to runner ---------------------------------------------------------------------------------------------

export interface IExecWire {
  t: 'req';
  id: number;
  op: 'exec';
  file: string;
  args: string[];
  cwd?: string;
  envBase?: TAgentEnvBase;
  env?: TAgentEnv;
  input?: string;
  inputB64?: string;
  timeoutMs: number;
  maxBuffer: number;
  encoding: 'utf-8' | 'buffer';
}

export interface ISignalWire extends IAgentSignalRequest {
  t: 'req';
  id: number;
  op: 'signal';
  group: boolean;
}

/**
 * A file call. `path` is the file it acts on (for `symlink`, the link; for `rename`, the source). `write` and
 * `createConfined` name `size`, and that many bytes follow in `win` frames of at most 64 KiB, in order.
 */
export interface IFileWire {
  t: 'req';
  id: number;
  op: 'file';
  call: TFileCall;
  path: string;
  maxBytes?: number;
  size?: number;
  mode?: number;
  atomic?: boolean;
  exclusive?: boolean;
  follow?: boolean;
  recursive?: boolean;
  force?: boolean;
  dir?: boolean;
  target?: string;
  to?: string;
  roots?: string[];
  denied?: string[];
  exempt?: string;
}

/** A chunk of a file call's bytes. */
export interface IFileChunkWire {
  t: 'win';
  id: number;
  b64: string;
}

interface IOpenWireBase {
  t: 'open';
  /** The stream id: the server's, unique among the open streams. */
  s: number;
  file: string;
  args: string[];
  cwd?: string;
  envBase?: TAgentEnvBase;
  env?: TAgentEnv;
}

export interface IPtyOpenWire extends IOpenWireBase {
  kind: 'pty';
  cols: number;
  rows: number;
  name?: string;
}

export interface IProcOpenWire extends IOpenWireBase {
  kind: 'proc';
  detached: boolean;
  stdin: 'pipe' | 'ignore';
}

export type TOpenWire = IPtyOpenWire | IProcOpenWire;

/** What the server sends to an open stream: input, a resize, credit, a signal, the end of stdin, a release, a close. */
export type TStreamWire =
  | { t: 'sin'; s: number; b64: string }
  | { t: 'resize'; s: number; cols: number; rows: number }
  | { t: 'credit'; s: number; n: number }
  | { t: 'kill'; s: number; signal: NodeJS.Signals | null }
  | { t: 'end' | 'release' | 'close'; s: number };

/**
 * Arm a watch (S5 Q2 ruling (a)): `w` is the server's id for it, never used again on the connection. The answer is `res`
 * ok when it is armed, or an error (ENOENT, EACCES, ELIMIT). After the ok, and only then, the runner sends `chg` and
 * `lost` for `w`.
 */
export interface IWatchWire {
  t: 'req';
  id: number;
  op: 'watch';
  w: number;
  path: string;
  kind: 'file' | 'dir';
  name?: string;
}

/** End the watch `w`, armed or still arming. After its answer the runner sends nothing more for `w`. */
export interface IUnwatchWire {
  t: 'req';
  id: number;
  op: 'unwatch';
  w: number;
}

/**
 * One bounded read of an agent file (S5c-4; IAgentFiles.tail). The answer is the bytes as `out` frames on fd 1, at most
 * `maxBytes` in all, then `res` ok with the read's facts (tail-wire.ts), or an error (ENOENT, `path-outside-root`,
 * `agent-file-replaced`, ...).
 */
export interface ITailWire {
  t: 'req';
  id: number;
  op: 'tail';
  path: string;
  offset: number | 'end';
  maxBytes: number;
  rule: IAgentReadRule;
  expect?: IAgentFilePin;
}

/**
 * One read of an agent process's /proc fields (later_runner_proc; IAgentSide.proc). The answer is `res` ok with the
 * record (proc-wire.ts), or an error (EINVAL, ENOSYS, AGENT_PROC_BUDGET_FULL).
 */
export interface IProcWire {
  t: 'req';
  id: number;
  op: 'proc';
  pid: number;
  fields: TAgentProcField[];
  env?: TAgentProcEnvName[];
  expectStart?: string;
}

/**
 * One scan of the agents' processes (IAgentSide.procFind). The answer is `res` ok with `{ matches, unread }`, or an
 * error (E2BIG).
 */
export interface IProcFindWire {
  t: 'req';
  id: number;
  op: 'procFind';
  env?: { name: 'PMUX_TAB_ID'; value: string };
  /** With `env` only: the start time an unread process must reach to count (IAgentProcFindRequest.startedAfter). */
  startedAfter?: string;
}

export type TServerMessage =
  | { t: 'hb' } | IExecWire | ISignalWire | IFileWire | IFileChunkWire | IWatchWire | IUnwatchWire | ITailWire | IProcWire
  | IProcFindWire | TOpenWire | TStreamWire;

const checkEnvBase = (value: unknown): TAgentEnvBase => {
  if (value === 'own' || value === 'shell') return value;
  if (isPlainObject(value)) {
    exactKeys(value, ['only']);
    if (Array.isArray(value.only) && value.only.every(isString)) return { only: value.only as string[] };
  }
  throw new ProtocolError('bad envBase');
};

const checkEnv = (value: unknown): TAgentEnv => {
  if (!isPlainObject(value)) throw new ProtocolError('bad env');
  for (const [name, entry] of Object.entries(value)) {
    if (!name || name.includes('=') || name.includes('\0')) throw new ProtocolError('bad env name');
    if (entry !== null && (!isString(entry) || entry.includes('\0'))) throw new ProtocolError('bad env value');
  }
  return value as TAgentEnv;
};

const checkCommand = (message: Record<string, unknown>): void => {
  if (!isString(message.file) || !message.file || message.file.includes('\0')) throw new ProtocolError('bad file');
  if (!Array.isArray(message.args) || !message.args.every((arg) => isString(arg) && !arg.includes('\0'))) throw new ProtocolError('bad args');
  if (message.cwd !== undefined && !isCwd(message.cwd)) throw new ProtocolError('bad cwd');
  if (message.envBase !== undefined) checkEnvBase(message.envBase);
  if (message.env !== undefined) checkEnv(message.env);
};

const checkSize = (message: Record<string, unknown>): void => {
  if (!isPositiveInt(message.cols, MAX_TERMINAL_SIZE) || !isPositiveInt(message.rows, MAX_TERMINAL_SIZE)) throw new ProtocolError('bad size');
};

/** A TERM name. */
const TERM_NAME = /^[A-Za-z0-9._+-]{1,64}$/;

/** A stream frame's bytes: canonical base64 of 1 to 64 KiB. */
const streamBytes = (value: unknown): Buffer => {
  const bytes = bytesOfBase64(value);
  if (bytes.length === 0 || bytes.length > MAX_CHUNK_BYTES) throw new ProtocolError(`chunk of ${bytes.length} bytes`);
  return bytes;
};

const checkOpen = (message: Record<string, unknown>): TOpenWire => {
  if (message.kind === 'pty') {
    exactKeys(message, ['t', 's', 'kind', 'file', 'args', 'cols', 'rows'], ['cwd', 'envBase', 'env', 'name']);
    checkCommand(message);
    checkSize(message);
    if (message.name !== undefined && !(isString(message.name) && TERM_NAME.test(message.name))) throw new ProtocolError('bad name');
    return message as unknown as IPtyOpenWire;
  }
  if (message.kind === 'proc') {
    exactKeys(message, ['t', 's', 'kind', 'file', 'args', 'detached', 'stdin'], ['cwd', 'envBase', 'env']);
    checkCommand(message);
    if (!isBool(message.detached)) throw new ProtocolError('bad detached');
    if (message.stdin !== 'pipe' && message.stdin !== 'ignore') throw new ProtocolError('bad stdin');
    return message as unknown as IProcOpenWire;
  }
  throw new ProtocolError('bad kind');
};

const STREAM_FRAMES = new Set(['sin', 'resize', 'credit', 'kill', 'end', 'release', 'close']);

const checkStreamFrame = (message: Record<string, unknown>): TStreamWire => {
  switch (message.t) {
    case 'sin':
      exactKeys(message, ['t', 's', 'b64']);
      streamBytes(message.b64);
      break;
    case 'resize':
      exactKeys(message, ['t', 's', 'cols', 'rows']);
      checkSize(message);
      break;
    case 'credit':
      exactKeys(message, ['t', 's', 'n']);
      if (message.n !== STREAM_CREDIT_STEP) throw new ProtocolError('bad credit');
      break;
    case 'kill':
      exactKeys(message, ['t', 's', 'signal']);
      // The closed set, as for the signal op; null is the pty's own default (node-pty: SIGHUP).
      if (message.signal !== null && !isAgentSignal(message.signal)) throw new ProtocolError('bad signal');
      break;
    default:
      exactKeys(message, ['t', 's']);
  }
  return message as unknown as TStreamWire;
};

const checkFile = (message: Record<string, unknown>): IFileWire => {
  const { t: _t, id: _id, ...fields } = message;
  const reason = fileRequestError(fields);
  if (reason) throw new ProtocolError(reason);
  return message as unknown as IFileWire;
};

/** A chunk of file bytes: canonical base64 of 1 to 64 KiB. */
export const fileChunkBytes = (value: unknown): Buffer => streamBytes(value);

/** A frame the server sent, checked by the runner. */
export const checkServerMessage = (message: Record<string, unknown>): TServerMessage => {
  if (message.t === 'hb') {
    exactKeys(message, ['t']);
    return { t: 'hb' };
  }
  if (message.t === 'open' || (isString(message.t) && STREAM_FRAMES.has(message.t))) {
    if (!isId(message.s)) throw new ProtocolError('bad stream id');
    return message.t === 'open' ? checkOpen(message) : checkStreamFrame(message);
  }
  if (message.t === 'win') {
    exactKeys(message, ['t', 'id', 'b64']);
    if (!isId(message.id)) throw new ProtocolError('bad id');
    fileChunkBytes(message.b64);
    return message as unknown as IFileChunkWire;
  }
  if (message.t !== 'req') throw new ProtocolError('unknown frame type');
  if (!isId(message.id)) throw new ProtocolError('bad id');
  if (message.op === 'file') return checkFile(message);
  if (message.op === 'exec') {
    exactKeys(message, ['t', 'id', 'op', 'file', 'args', 'timeoutMs', 'maxBuffer', 'encoding'], ['cwd', 'envBase', 'env', 'input', 'inputB64']);
    checkCommand(message);
    if (message.input !== undefined && !isString(message.input)) throw new ProtocolError('bad input');
    if (message.inputB64 !== undefined) bytesOfBase64(message.inputB64);
    if (message.input !== undefined && message.inputB64 !== undefined) throw new ProtocolError('two inputs');
    if (!isPositiveInt(message.timeoutMs, MAX_EXEC_TIMEOUT_MS)) throw new ProtocolError('bad timeoutMs');
    if (!isPositiveInt(message.maxBuffer, MAX_EXEC_BUFFER)) throw new ProtocolError('bad maxBuffer');
    if (message.encoding !== 'utf-8' && message.encoding !== 'buffer') throw new ProtocolError('bad encoding');
    return message as unknown as IExecWire;
  }
  if (message.op === 'tail') {
    const { t: _t, id: _id, ...fields } = message;
    const reason = tailRequestError(fields);
    if (reason) throw new ProtocolError(reason);
    return message as unknown as ITailWire;
  }
  if (message.op === 'proc' || message.op === 'procFind') {
    const { t: _t, id: _id, ...fields } = message;
    const reason = message.op === 'proc' ? procRequestError(fields) : procFindRequestError(fields);
    if (reason) throw new ProtocolError(reason);
    return message as unknown as IProcWire | IProcFindWire;
  }
  if (message.op === 'watch') {
    exactKeys(message, ['t', 'id', 'op', 'w', 'path', 'kind'], ['name']);
    if (!isId(message.w)) throw new ProtocolError('bad watch id');
    if (!isAgentPath(message.path)) throw new ProtocolError('bad path');
    if (message.kind !== 'file' && message.kind !== 'dir') throw new ProtocolError('bad kind');
    if (message.name !== undefined && !(message.kind === 'dir' && isEntryName(message.name))) throw new ProtocolError('bad name');
    return message as unknown as IWatchWire;
  }
  if (message.op === 'unwatch') {
    exactKeys(message, ['t', 'id', 'op', 'w']);
    if (!isId(message.w)) throw new ProtocolError('bad watch id');
    return message as unknown as IUnwatchWire;
  }
  if (message.op === 'signal') {
    exactKeys(message, ['t', 'id', 'op', 'pid', 'signal', 'group']);
    if (!Number.isSafeInteger(message.pid) || (message.pid as number) <= 1) throw new ProtocolError('bad pid');
    if (!isAgentSignal(message.signal)) throw new ProtocolError('bad signal');
    if (!isBool(message.group)) throw new ProtocolError('bad group');
    return message as unknown as ISignalWire;
  }
  throw new ProtocolError('unknown op');
};

// --- runner to server ---------------------------------------------------------------------------------------------

export interface IWireError {
  message: string;
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  /** Set by this server's decoder only, never on the wire: the runner's own code when `code` is AGENT_UNKNOWN_CODE. */
  runnerCode?: string;
}

/** The fields of a runner's error that an Error built from it carries besides its message and code. */
export const runnerCodeOf = (wire: IWireError): { runnerCode?: string } => (wire.runnerCode === undefined ? {} : { runnerCode: wire.runnerCode });

export type TRunnerMessage =
  | { t: 'hello'; v: number }
  | { t: 'hb' }
  | { t: 'out'; id: number; fd: 1 | 2; bytes: Buffer }
  | { t: 'res'; id: number; ok: true; value?: unknown }
  | { t: 'ls'; id: number; count: number }
  | { t: 'ent'; id: number; entries: unknown[] }
  | { t: 'res'; id: number; ok: false; err: IWireError }
  | { t: 'opened'; s: number; pid: number }
  | { t: 'data'; s: number; fd: 1 | 2; bytes: Buffer }
  | { t: 'exit'; s: number; code: number | null; signal: number | NodeJS.Signals | null }
  | { t: 'perr'; s: number; err: IWireError }
  /** A watch event (Q2 ruling (a) 3): exactly the watch id, no content. */
  | { t: 'chg'; w: number }
  | { t: 'lost'; w: number };

/** An errno name or a Node error code: what a caller compares `code` with. */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * The codes of the file calls that are not errno names: a read past its bound, a list past its bound, a confined create
 * or a tail refused by its rule, a read or write of a file that is not regular, a write past the runner's total of write
 * bytes in flight, a tail of another file than the one pinned (S5c-4), and a tail past the runner's total of tails.
 */
export const FILE_ERROR_CODES: ReadonlySet<string> = new Set([
  AGENT_FILE_TOO_LARGE, AGENT_LIST_TOO_LARGE, PATH_CONFINEMENT_CODE, AGENT_NOT_REGULAR, AGENT_UPLOAD_BUDGET_FULL, AGENT_FILE_REPLACED,
  AGENT_TAIL_BUDGET_FULL, AGENT_PROC_BUDGET_FULL,
]);

/**
 * The shape of a code a newer runner may send that this server does not know: a word of letters, digits, '-' and '_'
 * that starts with a letter, never a path. A code in no such shape is still a lie.
 */
const UNKNOWN_CODE_SHAPE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** A `code` the protocol carries. */
export const isWireErrorCode = (code: unknown): code is number | string =>
  Number.isSafeInteger(code) || (isString(code) && (ERROR_CODE.test(code) || FILE_ERROR_CODES.has(code)));

const checkWireError = (value: unknown): IWireError => {
  if (!isPlainObject(value)) throw new ProtocolError('bad err');
  exactKeys(value, ['message'], ['code', 'signal', 'killed']);
  if (!isString(value.message) || value.message.length > MAX_ERROR_MESSAGE) throw new ProtocolError('bad err.message');
  const { code, signal, killed } = value;
  const known = code === undefined || code === null || isWireErrorCode(code);
  if (!known && !(isString(code) && UNKNOWN_CODE_SHAPE.test(code))) throw new ProtocolError('bad err.code');
  if (signal !== undefined && signal !== null && !isSignalName(signal)) throw new ProtocolError('bad err.signal');
  if (killed !== undefined && !isBool(killed)) throw new ProtocolError('bad err.killed');
  // A code a newer runner knows and this server does not (later_wire_code_skew): the call fails with a generic error
  // that carries the runner's code, and the connection stays.
  if (!known) return { ...(value as unknown as IWireError), code: AGENT_UNKNOWN_CODE, runnerCode: code as string };
  return value as unknown as IWireError;
};

/** A frame the runner sent, checked by the server. Ids are checked against the open requests by the caller. */
export const checkRunnerMessage = (message: Record<string, unknown>): TRunnerMessage => {
  switch (message.t) {
    case 'hello':
      exactKeys(message, ['t', 'v']);
      if (message.v !== PROTOCOL_VERSION) throw new ProtocolError(`protocol version ${String(message.v).slice(0, 20)}`);
      return { t: 'hello', v: PROTOCOL_VERSION };
    case 'hb':
      exactKeys(message, ['t']);
      return { t: 'hb' };
    case 'out': {
      exactKeys(message, ['t', 'id', 'fd', 'b64']);
      if (!isId(message.id)) throw new ProtocolError('bad id');
      if (message.fd !== 1 && message.fd !== 2) throw new ProtocolError('bad fd');
      return { t: 'out', id: message.id, fd: message.fd, bytes: streamBytes(message.b64) };
    }
    case 'res':
      if (!isId(message.id)) throw new ProtocolError('bad id');
      if (message.ok === true) {
        // A file call's answer (stat, list) carries a value; the caller checks it against the call (§R3-5).
        exactKeys(message, ['t', 'id', 'ok'], ['value']);
        return Object.hasOwn(message, 'value') ? { t: 'res', id: message.id, ok: true, value: message.value } : { t: 'res', id: message.id, ok: true };
      }
      if (message.ok === false) {
        exactKeys(message, ['t', 'id', 'ok', 'err']);
        return { t: 'res', id: message.id, ok: false, err: checkWireError(message.err) };
      }
      throw new ProtocolError('bad ok');
    case 'ls':
      // A list answer declares its count first; its entries follow in `ent` frames (review r1 (2)).
      exactKeys(message, ['t', 'id', 'count']);
      if (!isId(message.id)) throw new ProtocolError('bad id');
      if (!(Number.isSafeInteger(message.count) && (message.count as number) >= 0 && (message.count as number) <= AGENT_LIST_MAX_ENTRIES)) {
        throw new ProtocolError('bad list count');
      }
      return { t: 'ls', id: message.id, count: message.count as number };
    case 'ent':
      exactKeys(message, ['t', 'id', 'entries']);
      if (!isId(message.id)) throw new ProtocolError('bad id');
      if (!Array.isArray(message.entries) || message.entries.length === 0 || message.entries.length > MAX_LIST_CHUNK) {
        throw new ProtocolError('bad list chunk');
      }
      return { t: 'ent', id: message.id, entries: message.entries };
    case 'opened':
      exactKeys(message, ['t', 's', 'pid']);
      if (!isId(message.s)) throw new ProtocolError('bad stream id');
      if (!isId(message.pid)) throw new ProtocolError('bad pid');
      return { t: 'opened', s: message.s, pid: message.pid };
    case 'data': {
      exactKeys(message, ['t', 's', 'fd', 'b64']);
      if (!isId(message.s)) throw new ProtocolError('bad stream id');
      if (message.fd !== 1 && message.fd !== 2) throw new ProtocolError('bad fd');
      return { t: 'data', s: message.s, fd: message.fd, bytes: streamBytes(message.b64) };
    }
    case 'exit': {
      exactKeys(message, ['t', 's', 'code', 'signal']);
      if (!isId(message.s)) throw new ProtocolError('bad stream id');
      const { code, signal } = message;
      if (code !== null && !Number.isSafeInteger(code)) throw new ProtocolError('bad exit code');
      if (signal !== null && !(Number.isSafeInteger(signal) && (signal as number) >= 0) && !isSignalName(signal)) {
        throw new ProtocolError('bad exit signal');
      }
      return { t: 'exit', s: message.s, code: code as number | null, signal: signal as number | NodeJS.Signals | null };
    }
    case 'chg':
    case 'lost':
      exactKeys(message, ['t', 'w']);
      if (!isId(message.w)) throw new ProtocolError('bad watch id');
      return message.t === 'chg' ? { t: 'chg', w: message.w } : { t: 'lost', w: message.w };
    case 'perr':
      exactKeys(message, ['t', 's', 'err']);
      if (!isId(message.s)) throw new ProtocolError('bad stream id');
      return { t: 'perr', s: message.s, err: checkWireError(message.err) };
    default:
      throw new ProtocolError('unknown frame type');
  }
};
