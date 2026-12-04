import { fileRefusal, isAgentPath, MAX_RULE_PATHS } from '@/lib/agent-side/file-grammar';
import { AGENT_TAIL_MAX_BYTES, type IAgentFilePin, type IAgentTailRequest } from '@/lib/agent-side/types';

// The one grammar of an agent tail (S5c-4): the local side, the server's check before it sends a tail to the runner,
// and the runner's check of the frame all use it, so a tail refused in one mode is refused in the other, with the same
// error. It judges the request's fields only; the file is judged where it is opened (the read rule, on the side).

/** The largest dev or ino: an unsigned 64-bit number. */
const U64_MAX = '18446744073709551615';

/** A dev or ino as the wire carries it: a decimal unsigned 64-bit number, with no sign and no leading zero. */
export const isPinNumber = (value: unknown): value is string =>
  typeof value === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(value) && (value.length < U64_MAX.length || value <= U64_MAX);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const keysError = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): string | null => {
  for (const key of required) if (!Object.hasOwn(value, key)) return `missing key ${key}`;
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) return `unknown key ${key.slice(0, 40)}`;
  }
  return null;
};

/** One part of a rule's `rel`: a name the side then judges (readRuleJudge refuses a part that is not one safe name). */
const isRelPart = (value: unknown): boolean => typeof value === 'string' && value !== '' && value.length <= 255 && !value.includes('\0');

const isPathList = (value: unknown): boolean => Array.isArray(value) && value.length <= MAX_RULE_PATHS && value.every(isAgentPath);

/** Why a read rule breaks the grammar, or null. */
export const readRuleError = (rule: unknown): string | null => {
  if (!isPlainObject(rule)) return 'bad rule';
  const keyError = keysError(rule, ['root'], ['rel', 'home', 'denied', 'allowed', 'linkHome']);
  if (keyError) return `rule: ${keyError}`;
  if (!isAgentPath(rule.root)) return 'bad rule root';
  const { rel } = rule;
  if (rel !== undefined && !(Array.isArray(rel) && rel.length >= 1 && rel.length <= MAX_RULE_PATHS && rel.every(isRelPart))) {
    return 'bad rule rel';
  }
  if (rule.home !== undefined && !isAgentPath(rule.home)) return 'bad rule home';
  if (rule.denied !== undefined && !isPathList(rule.denied)) return 'bad rule denied';
  if (rule.allowed !== undefined && !isPathList(rule.allowed)) return 'bad rule allowed';
  if (rule.linkHome !== undefined && !isAgentPath(rule.linkHome)) return 'bad rule linkHome';
  return null;
};

/** Why a pin breaks the grammar, or null. */
const pinError = (pin: unknown): string | null => {
  if (!isPlainObject(pin) || keysError(pin, ['dev', 'ino', 'birth'], []) !== null) return 'bad expect';
  return isPinNumber(pin.dev) && isPinNumber(pin.ino) && isPinNumber(pin.birth) ? null : 'bad expect';
};

/**
 * Whether the file now (`current`) is the file an earlier pin (`earlier`) named: the same dev and ino, and, when the
 * earlier pin holds a birth time, the same birth time. The check is one-sided (#172 r3 (b)):
 * - an earlier '0' birth (no birth time at that stat: see filePinOf) leaves the check at dev and ino;
 * - an earlier real birth against a current '0' is another file. A one-shot write gives birth == ctime, so a
 *   replacement read at once pins '0' (39 in 40 writes on ext4): a lenient check would pass it as the same file.
 * The cost: where statx is refused midway (libuv's fallback turns on for the whole process), a pin taken before the
 * switch now fails closed as replaced, once; the reader then pins again, with birth '0'.
 */
export const samePin = (earlier: IAgentFilePin, current: IAgentFilePin): boolean =>
  earlier.dev === current.dev && earlier.ino === current.ino && (earlier.birth === '0' || earlier.birth === current.birth);

const isOffset = (value: unknown): boolean => value === 'end' || (Number.isSafeInteger(value) && (value as number) >= 0);
const isMaxBytes = (value: unknown): boolean =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= AGENT_TAIL_MAX_BYTES;

/**
 * Throws unless the tail is one the side may run: a path as every agent call takes it (TypeError), the bounds
 * (RangeError: maxBytes 0 to AGENT_TAIL_MAX_BYTES, offset 'end' or from 0), then the rule and the pin (EINVAL).
 */
export const assertTailRequest = (file: unknown, request: IAgentTailRequest): void => {
  if (!isAgentPath(file)) {
    throw new TypeError(`agent-side path must be absolute, normalized and NUL-free: ${JSON.stringify(String(file)).slice(0, 80)}`);
  }
  const { offset, maxBytes } = request;
  if (!isMaxBytes(maxBytes)) {
    throw new RangeError(`tail maxBytes must be an integer from 0 to ${AGENT_TAIL_MAX_BYTES}: ${String(maxBytes)}`);
  }
  if (!isOffset(offset)) throw new RangeError(`tail offset must be 'end' or an integer from 0: ${String(offset)}`);
  const reason = readRuleError(request.rule) ?? (request.expect === undefined ? null : pinError(request.expect));
  if (reason) throw fileRefusal(reason);
};

/** Why the fields of a tail frame (`op`, `path`, `offset`, `maxBytes`, `rule`, `expect`; no `t`, `id`) break the grammar. */
export const tailRequestError = (fields: Record<string, unknown>): string | null => {
  if (fields.op !== 'tail') return 'bad op';
  const keyError = keysError(fields, ['op', 'path', 'offset', 'maxBytes', 'rule'], ['expect']);
  if (keyError) return keyError;
  if (!isAgentPath(fields.path)) return 'bad path';
  if (!isOffset(fields.offset)) return 'bad offset';
  if (!isMaxBytes(fields.maxBytes)) return 'bad maxBytes';
  return readRuleError(fields.rule) ?? (fields.expect === undefined ? null : pinError(fields.expect));
};
