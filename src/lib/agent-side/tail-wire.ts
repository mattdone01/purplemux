import { assertTailRequest, isPinNumber, samePin } from '@/lib/agent-side/tail-grammar';
import { ProtocolError, type ITailWire } from '@/lib/agent-side/protocol';
import type { IAgentFilePin, IAgentReadRule, IAgentTail, IAgentTailRequest } from '@/lib/agent-side/types';

// The agent tail over the runner protocol (S5c-4). The server sends a tail as one `tail` request; the runner runs it on
// its own local side, where the read rule judges the OPENED file (S5b2-2a), and answers the bytes as `out` frames (fd 1,
// 64 KiB each, at most maxBytes in all), then `res` ok with the read's facts. Everything the runner answers is
// untrusted: an answer that is not exactly the read this request asked for is a lie, and the server drops the runner.

/** The fields of a tail request, without its frame keys (t, id). */
export type TTailRequest = Omit<ITailWire, 't' | 'id'>;

/** The facts of a tail's answer, beside its bytes: the read's place, the file's size and time, and its identity. */
export interface ITailAnswer {
  offset: number;
  end: number;
  size: number;
  mtimeMs: number;
  dev: string;
  ino: string;
  birth: string;
}

const ruleOf = (rule: IAgentReadRule): IAgentReadRule => ({
  root: rule.root,
  ...(rule.rel === undefined ? {} : { rel: [...rule.rel] }),
  ...(rule.home === undefined ? {} : { home: rule.home }),
  ...(rule.denied === undefined ? {} : { denied: [...rule.denied] }),
  ...(rule.allowed === undefined ? {} : { allowed: [...rule.allowed] }),
  ...(rule.linkHome === undefined ? {} : { linkHome: rule.linkHome }),
});

/** The server's half: the request for `files.tail(file, request)`, after the shared grammar (it throws as the local side). */
export const tailRequestOf = (file: string, request: IAgentTailRequest): TTailRequest => {
  assertTailRequest(file, request);
  return {
    op: 'tail', path: file, offset: request.offset, maxBytes: request.maxBytes, rule: ruleOf(request.rule),
    ...(request.expect === undefined ? {} : { expect: { dev: request.expect.dev, ino: request.expect.ino, birth: request.expect.birth } }),
  };
};

/** The runner's half: the facts of a tail its side read, as the `res` value carries them. */
export const tailAnswerOf = (tail: IAgentTail): ITailAnswer => ({
  offset: tail.offset, end: tail.end, size: tail.size, mtimeMs: tail.mtimeMs, dev: tail.pin.dev, ino: tail.pin.ino,
  birth: tail.pin.birth,
});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const ANSWER_KEYS = ['offset', 'end', 'size', 'mtimeMs', 'dev', 'ino', 'birth'];

/**
 * The tail from the runner's answer to `request`: its bytes and its facts, each checked against the request, as the
 * local side reads (local-files.ts tail). Throws a ProtocolError for an answer the request cannot have:
 * - the size is a count; the offset is the request's, or for 'end' the size less maxBytes (at least 0);
 * - the bytes are at most maxBytes and never pass the size, and end is the offset plus their length;
 * - the time is finite; dev, ino and birth are decimal 64-bit numbers, and equal `expect` when the request pinned the file.
 */
export const tailResultOf = (request: TTailRequest, answer: { hasValue: boolean; value: unknown; bytes: Buffer }): IAgentTail => {
  // An ok answer with no value key carries `value: undefined` here: not an object.
  if (!isPlainObject(answer.value)) throw new ProtocolError('a tail answer with no facts');
  const value = answer.value;
  if (Object.keys(value).length !== ANSWER_KEYS.length || !ANSWER_KEYS.every((key) => Object.hasOwn(value, key))) {
    throw new ProtocolError('bad tail answer keys');
  }
  const { offset, end, size, mtimeMs, dev, ino, birth } = value;
  if (!Number.isSafeInteger(size) || (size as number) < 0) throw new ProtocolError('bad tail size');
  const want = request.offset === 'end' ? Math.max(0, (size as number) - request.maxBytes) : request.offset;
  if (offset !== want) throw new ProtocolError(`a tail answer at offset ${String(offset).slice(0, 20)}, not ${want}`);
  const length = answer.bytes.length;
  if (length > request.maxBytes || length > Math.max(0, (size as number) - want)) {
    throw new ProtocolError(`a tail answer of ${length} bytes, past its bound`);
  }
  if (end !== want + length) throw new ProtocolError('a tail answer whose end is not its offset plus its bytes');
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) throw new ProtocolError('bad tail mtimeMs');
  if (!isPinNumber(dev) || !isPinNumber(ino) || !isPinNumber(birth)) throw new ProtocolError('bad tail pin');
  const pin: IAgentFilePin = { dev, ino, birth };
  // The runner refuses another file with AGENT_FILE_REPLACED before it reads: an answer for another file is a lie.
  if (request.expect && !samePin(request.expect, pin)) {
    throw new ProtocolError('a tail answer for another file than the one pinned');
  }
  return { data: answer.bytes, offset: want, end: want + length, size: size as number, mtimeMs, pin };
};
