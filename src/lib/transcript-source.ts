import { StringDecoder } from 'string_decoder';
import {
  AGENT_FILE_REPLACED, AGENT_TAIL_MAX_BYTES, type IAgentFilePin, type IAgentFiles, type IAgentReadRule, type IAgentTail,
} from '@/lib/agent-side/types';
import { isAgentSideDown } from '@/lib/agent-side/refusing';
import { samePin } from '@/lib/agent-side/tail-grammar';
import { isPathConfinementError, PathConfinementError } from '@/lib/confine';

// One transcript, read through the agent side's `tail` (S5b2-2a; the consult ruling on the ticket). Every read is one
// or more bounded tails, each judged on its own opened descriptor and checked against the source's pin (dev, ino, birth)
// before a byte is read. The pin is the caller's (a client's watch: the file checked at subscribe), or else the first
// tail's. No reader of a transcript opens the file itself.

/** The bytes the rewrite check compares: the bytes just before the offset an incremental reader stopped at. */
export const REWRITE_CHECK_BYTES = 256;

/** What `next` read: the new bytes from the offset, or that the file was rewritten (re-read it from the start). */
export type TTranscriptNext =
  | { rewritten: false; data: Buffer; end: number; size: number }
  | { rewritten: true; size: number };

/** What `nextChunks` read: the end offset and size of the streamed delta, or that the file was rewritten. */
export type TTranscriptNextChunks =
  | { rewritten: false; end: number; size: number }
  | { rewritten: true; size: number };

export interface ITranscriptSource {
  /** The path the source reads, as the caller named it. */
  readonly path: string;
  /** The file this source reads: the caller's pin, or the first tail's. Null before the first tail of an unpinned source. */
  readonly pin: IAgentFilePin | null;
  /**
   * Whether a tail was refused: the path now names another file than the pin (AGENT_FILE_REPLACED) or, once pinned, no
   * file (ENOENT or ENOTDIR), or the opened file broke the rule. A reader that answers a failed read as empty still
   * leaves this set, so its caller can refuse.
   */
  readonly refused: boolean;
  /**
   * The code of the last tail when it failed for another reason than a refusal or an absent file: an unknown read,
   * never an empty transcript (later_timeline_empty_on_error). An absent file is ENOENT or ENOTDIR before a pin
   * (isAbsentRead); after a pin, either one is a refusal. Null after a tail that read, a refusal or an absence. A reader
   * that answers a failed read as empty still leaves this set, so its caller can serve an error with Retry. The code is
   * failureCode's: the error's own, or `unreadable`.
   */
  readonly failure: string | null;
  /** Forgets the pin, the refusal, the failure and the rewrite mark: the next tail reads whatever file the path names now. */
  repin(): void;
  /** Takes `pin` when the source has none yet; whether the source's pin is now `pin`. */
  adopt(pin: IAgentFilePin): boolean;
  /**
   * A new source of the same file: the same path, rule and pin, with its own rewrite mark and refusal. A one-off read
   * beside an incremental reader (a client that joins a watch, a catch-up read) goes through a fork, so it never moves
   * the mark that reader's `next` compares (#147 review r1 (1)).
   */
  fork(): ITranscriptSource;
  /** One tail of the pinned file (at most AGENT_TAIL_MAX_BYTES). */
  tail(offset: number | 'end', maxBytes: number): Promise<IAgentTail>;
  /** The file's size now (a tail of no bytes). */
  size(): Promise<number>;
  /**
   * The bytes from `from` to `to` (default: the end), cut at the size the first tail saw, read in tails of at most
   * AGENT_TAIL_MAX_BYTES. A file that shrinks during the read gives fewer bytes, never an error.
   */
  range(from: number, to?: number): Promise<{ data: Buffer; size: number }>;
  /** The file from `from` to its end as the first tail saw it, in tails of at most AGENT_TAIL_MAX_BYTES. */
  chunks(from?: number): AsyncGenerator<Buffer>;
  /**
   * The bytes past `from`, for a reader that consumed the file up to `from` (consult ruling 3). The file was rewritten
   * when it is now shorter than `from`, or when the REWRITE_CHECK_BYTES before `from` differ from the bytes this source
   * read there: a file truncated and written again under the same inode is caught even after it grows past `from`.
   */
  next(from: number): Promise<TTranscriptNext>;
  /**
   * Like `next(from)`, but streams the bytes past `from` in bounded tails (at most AGENT_TAIL_MAX_BYTES each)
   * without buffering the whole delta in memory. Keeps the same rewrite check and updates the rewrite mark once
   * all chunks are consumed.
   */
  nextChunks(from: number, onChunk: (chunk: Buffer) => void | Promise<void>): Promise<TTranscriptNextChunks>;
}

/**
 * Whether a failed read of `source` means the file is absent (S5b2-2c): ENOENT or ENOTDIR before the source held a pin.
 * Any other failure (a refusal, a file put in place of the pinned one, a pinned file gone, an agent side that is down)
 * leaves the file unreadable, which a reader never shows as empty or as zero.
 */
export const isAbsentRead = (source: ITranscriptSource, error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return !source.refused && (code === 'ENOENT' || code === 'ENOTDIR');
};

/** What one read of a transcript gave (S5b2-2c consult ruling): its value, an absent file, or an unreadable one. */
export type TTranscriptRead<T> =
  | { kind: 'read'; value: T }
  | { kind: 'absent' }
  | { kind: 'unreadable'; code: string };

/** The code a failed read names: the error's own code, or `unreadable` when it names none. */
export const failureCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code !== '' ? code : 'unreadable';
};

/**
 * Some transcripts a multi-file reader needed could not be read (S5b2-2c consult ruling): the reader gives no partial
 * figure, and nothing it computed is cached. `code` is the first failure's code.
 */
export class TranscriptsUnreadableError extends Error {
  readonly code: string;

  constructor(code: string, readonly unreadable: number, readonly total: number) {
    super(`${unreadable} of ${total} transcripts unreadable (${code})`);
    this.name = 'TranscriptsUnreadableError';
    this.code = code;
  }
}

/**
 * Runs `read` on `source` and sorts the outcome (S5b2-2c consult ruling). A file absent at the first tail is `absent`
 * (`isAbsentRead`); every other failure is `unreadable`. An agent side that is down throws a TranscriptsUnreadableError
 * at once: no other file of the list can be read either.
 */
export const readTranscript = async <T>(
  source: ITranscriptSource, read: (source: ITranscriptSource) => Promise<T>,
): Promise<TTranscriptRead<T>> => {
  try {
    return { kind: 'read', value: await read(source) };
  } catch (error) {
    if (isAgentSideDown(error)) throw new TranscriptsUnreadableError(failureCode(error), 1, 1);
    return isAbsentRead(source, error) ? { kind: 'absent' } : { kind: 'unreadable', code: failureCode(error) };
  }
};

/**
 * The values of the reads of a multi-file reader: absent files drop out; any unreadable file throws a
 * TranscriptsUnreadableError, so the caller never sums a part of the files as the whole.
 */
export const settleTranscriptReads = <T>(reads: readonly TTranscriptRead<T>[]): T[] => {
  const unreadable = reads.filter((read): read is { kind: 'unreadable'; code: string } => read.kind === 'unreadable');
  if (unreadable.length > 0) throw new TranscriptsUnreadableError(unreadable[0].code, unreadable.length, reads.length);
  return reads.flatMap((read) => (read.kind === 'read' ? [read.value] : []));
};

/** The whole file from `from` as UTF-8 text, read in bounded tails up to the size the first tail saw. */
export const transcriptText = async (source: ITranscriptSource, from = 0): Promise<string> =>
  (await source.range(from)).data.toString('utf-8');

interface IMark {
  at: number;
  bytes: Buffer;
}

/** Keeps the final REWRITE_CHECK_BYTES of `window + chunk` without copying the full delta buffer. */
const appendRewriteWindow = (window: Buffer, chunk: Buffer): Buffer => {
  if (chunk.length === 0) return window;
  if (chunk.length >= REWRITE_CHECK_BYTES) {
    return Buffer.from(chunk.subarray(chunk.length - REWRITE_CHECK_BYTES));
  }
  const keep = Math.min(window.length, REWRITE_CHECK_BYTES - chunk.length);
  return keep === 0 ? Buffer.from(chunk) : Buffer.concat([window.subarray(window.length - keep), chunk]);
};

class TranscriptSource implements ITranscriptSource {
  private currentPin: IAgentFilePin | null;
  /** The bytes before the furthest offset this source read to: the rewrite check's reference. It only moves forward. */
  private mark: IMark | null = null;
  private wasRefused = false;
  private lastFailure: string | null = null;

  constructor(
    readonly path: string,
    private readonly rule: IAgentReadRule,
    private readonly files: () => IAgentFiles,
    pin: IAgentFilePin | null,
  ) {
    this.currentPin = pin;
  }

  get pin(): IAgentFilePin | null {
    return this.currentPin;
  }

  get refused(): boolean {
    return this.wasRefused;
  }

  get failure(): string | null {
    return this.lastFailure;
  }

  repin(): void {
    this.currentPin = null;
    this.wasRefused = false;
    this.lastFailure = null;
    this.mark = null;
  }

  adopt(pin: IAgentFilePin): boolean {
    this.currentPin ??= { dev: pin.dev, ino: pin.ino, birth: pin.birth };
    return samePin(this.currentPin, pin);
  }

  fork(): ITranscriptSource {
    return new TranscriptSource(this.path, this.rule, this.files, this.currentPin);
  }

  async tail(offset: number | 'end', maxBytes: number): Promise<IAgentTail> {
    let result: IAgentTail;
    try {
      result = await this.files().tail(this.path, {
        offset, maxBytes, rule: this.rule, ...(this.currentPin ? { expect: this.currentPin } : {}),
      });
    } catch (error) {
      // A pinned file the path no longer opens (ENOENT, or ENOTDIR: a folder on the path is now a file) is gone from it,
      // as a file put in its place is.
      const code = (error as NodeJS.ErrnoException).code;
      const gone = code === 'ENOENT' || code === 'ENOTDIR';
      const refusal = code === AGENT_FILE_REPLACED || isPathConfinementError(error) || (this.currentPin !== null && gone);
      if (refusal) this.wasRefused = true;
      // An absent file (isAbsentRead) is an empty transcript; any other failure is an unknown read.
      this.lastFailure = refusal || isAbsentRead(this, error) ? null : failureCode(error);
      throw error;
    }
    this.lastFailure = null;
    this.currentPin ??= result.pin;
    return result;
  }

  async *chunks(from = 0): AsyncGenerator<Buffer> {
    const first = await this.tail(from, AGENT_TAIL_MAX_BYTES);
    if (first.data.length > 0) yield first.data;
    let end = first.end;
    while (end < first.size) {
      const more = await this.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, first.size - end));
      if (more.data.length === 0) return;
      yield more.data;
      end = more.end;
    }
  }

  async size(): Promise<number> {
    return (await this.tail(0, 0)).size;
  }

  async range(from: number, to = Number.POSITIVE_INFINITY): Promise<{ data: Buffer; size: number }> {
    const first = await this.tail(from, Math.min(AGENT_TAIL_MAX_BYTES, Math.max(0, to - from)));
    const stop = Math.min(to, first.size);
    const parts = [first.data];
    let end = first.end;
    while (end < stop) {
      const more = await this.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, stop - end));
      if (more.data.length === 0) break;
      parts.push(more.data);
      end = more.end;
    }
    const data = parts.length === 1 ? first.data : Buffer.concat(parts);
    this.remember(from, data);
    return { data, size: first.size };
  }

  async next(from: number): Promise<TTranscriptNext> {
    const k = Math.min(from, REWRITE_CHECK_BYTES);
    const first = await this.tail(from - k, AGENT_TAIL_MAX_BYTES);
    const head = first.data.subarray(0, k);
    const known = this.mark?.at === from ? this.mark.bytes : null;
    if (first.size < from || head.length < k || (known !== null && !head.equals(known))) {
      this.mark = null;
      return { rewritten: true, size: first.size };
    }
    const parts = [first.data.subarray(k)];
    let end = first.end;
    while (end < first.size) {
      const more = await this.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, first.size - end));
      if (more.data.length === 0) break;
      parts.push(more.data);
      end = more.end;
    }
    const data = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    this.rememberWindow(end, appendRewriteWindow(head, data));
    return { rewritten: false, data, end, size: first.size };
  }

  async nextChunks(
    from: number,
    onChunk: (chunk: Buffer) => void | Promise<void>,
  ): Promise<TTranscriptNextChunks> {
    const k = Math.min(from, REWRITE_CHECK_BYTES);
    const first = await this.tail(from - k, AGENT_TAIL_MAX_BYTES);
    const head = first.data.subarray(0, k);
    const known = this.mark?.at === from ? this.mark.bytes : null;
    if (first.size < from || head.length < k || (known !== null && !head.equals(known))) {
      this.mark = null;
      return { rewritten: true, size: first.size };
    }
    let tailWindow: Buffer = Buffer.from(head);
    const initial = first.data.subarray(k);
    if (initial.length > 0) {
      await onChunk(initial);
      tailWindow = appendRewriteWindow(tailWindow, initial);
    }
    let end = first.end;
    while (end < first.size) {
      const more = await this.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, first.size - end));
      if (more.data.length === 0) break;
      await onChunk(more.data);
      tailWindow = appendRewriteWindow(tailWindow, more.data);
      end = more.end;
    }
    this.rememberWindow(end, tailWindow);
    return { rewritten: false, end, size: first.size };
  }

  /** Keeps the bytes before the end of a read that starts at `start`, when it reaches at least as far as the mark. */
  private remember(start: number, data: Buffer): void {
    this.rememberWindow(start + data.length, data);
  }

  private rememberWindow(end: number, tailBytes: Buffer): void {
    const k = Math.min(end, REWRITE_CHECK_BYTES);
    if (tailBytes.length < k || (this.mark !== null && end < this.mark.at)) return;
    this.mark = { at: end, bytes: Buffer.from(tailBytes.subarray(tailBytes.length - k)) };
  }
}

/**
 * A source that reads `file` under `rule` through `files` (the agent side, or the server's own files for a file it
 * keeps itself). `pin`: the file the caller checked before; without one the first tail sets it.
 */
export const transcriptSourceWith = (
  file: string, rule: IAgentReadRule, files: () => IAgentFiles, pin: IAgentFilePin | null = null,
): ITranscriptSource => new TranscriptSource(file, rule, files, pin);

/** A source for a path no rule admits: every read rejects with a PathConfinementError, as a refused open would. */
export const refusedTranscriptSource = (file: string, root: string): ITranscriptSource => transcriptSourceWith(
  file, { root }, () => ({ tail: () => Promise.reject(new PathConfinementError('outside-root', root)) }) as unknown as IAgentFiles,
);

/**
 * The file's lines from `from`, as text, read in bounded tails (S5b2-2a): a character cut between two tails is joined,
 * and a line ends at LF or CRLF, as readline's `crlfDelay: Infinity` splits it.
 */
export async function* transcriptLines(source: ITranscriptSource, from = 0): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  let carry = '';
  for await (const chunk of source.chunks(from)) {
    const parts = (carry + decoder.write(chunk)).split('\n');
    carry = parts.pop() ?? '';
    for (const line of parts) yield line.endsWith('\r') ? line.slice(0, -1) : line;
  }
  const last = carry + decoder.end();
  if (last !== '') yield last.endsWith('\r') ? last.slice(0, -1) : last;
}
