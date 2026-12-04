import path from 'path';
import { AGENT_LIST_MAX_ENTRIES, AGENT_LIST_TOO_LARGE } from '@/lib/agent-side/types';

// The one grammar of an agent file call (S5c-2 review r1 (3)): the local side, the runner side and the wire check all
// use it, so a call refused in one mode is refused in the other, with the same code (EINVAL) and the same reason. The
// grammar judges the call's fields only; the files themselves are judged where they are (S10's checks, on the side).

/** The most bytes a file call reads or writes: an upload is at most 50 MiB. Through the runner, 64 KiB chunks carry them. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;
/** The most roots or denied folders in one confined-create rule. */
export const MAX_RULE_PATHS = 64;
/** The longest symlink target. */
export const MAX_LINK_TARGET = 4096;

/** The agent file calls (IAgentFiles). */
export const FILE_CALLS = ['read', 'write', 'stat', 'list', 'realpath', 'readlink', 'rm', 'mkdir', 'symlink', 'rename', 'chmod', 'createConfined'] as const;
export type TFileCall = (typeof FILE_CALLS)[number];

const isString = (value: unknown): value is string => typeof value === 'string';
const isBool = (value: unknown): value is boolean => typeof value === 'boolean';

/** An agent path (S5b1's `assertAgentPath`): absolute, normalized, NUL-free, with no `..` part. */
export const isAgentPath = (value: unknown): value is string =>
  isString(value) && value !== '' && !value.includes('\0') && path.isAbsolute(value) && path.normalize(value) === value
  && !value.split('/').includes('..');

/** A permission mode: `mode & 0o7777`. */
export const isMode = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 0o7777;

const isByteCount = (value: unknown, min: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= MAX_FILE_BYTES;

const isPathList = (value: unknown, min: number): value is string[] =>
  Array.isArray(value) && value.length >= min && value.length <= MAX_RULE_PATHS && value.every(isAgentPath);

/** The keys each call carries besides `op`, `call` and `path`. */
const FILE_KEYS: Record<TFileCall, { required: string[]; optional: string[] }> = {
  read: { required: ['maxBytes'], optional: [] },
  write: { required: ['size'], optional: ['mode', 'atomic', 'exclusive'] },
  stat: { required: ['follow'], optional: [] },
  list: { required: [], optional: [] },
  realpath: { required: [], optional: [] },
  readlink: { required: [], optional: [] },
  rm: { required: ['recursive', 'force', 'dir'], optional: [] },
  mkdir: { required: ['recursive'], optional: ['mode'] },
  symlink: { required: ['target'], optional: [] },
  rename: { required: ['to'], optional: [] },
  chmod: { required: ['mode'], optional: [] },
  createConfined: { required: ['size', 'roots'], optional: ['denied', 'exempt', 'mode'] },
};

const BOOL_FIELDS = ['atomic', 'exclusive', 'follow', 'recursive', 'force', 'dir'] as const;

const keysError = (fields: Record<string, unknown>, required: readonly string[], optional: readonly string[]): string | null => {
  for (const key of required) if (!Object.hasOwn(fields, key)) return `missing key ${key}`;
  for (const key of Object.keys(fields)) {
    if (!required.includes(key) && !optional.includes(key)) return `unknown key ${key.slice(0, 40)}`;
  }
  return null;
};

/**
 * Why the fields of a file call (`op`, `call`, `path` and the call's own keys, without the frame's `t` and `id`) break
 * the grammar, or null.
 */
export const fileRequestError = (fields: Record<string, unknown>): string | null => {
  if (fields.op !== 'file') return 'bad op';
  if (!isString(fields.call) || !Object.hasOwn(FILE_KEYS, fields.call)) return 'bad call';
  const keys = FILE_KEYS[fields.call as TFileCall];
  const keyError = keysError(fields, ['op', 'call', 'path', ...keys.required], keys.optional);
  if (keyError) return keyError;
  if (!isAgentPath(fields.path)) return 'bad path';
  if (fields.maxBytes !== undefined && !isByteCount(fields.maxBytes, 1)) return 'bad maxBytes';
  if (fields.size !== undefined && !isByteCount(fields.size, 0)) return 'bad size';
  if (fields.mode !== undefined && !isMode(fields.mode)) return 'bad mode';
  for (const field of BOOL_FIELDS) if (fields[field] !== undefined && !isBool(fields[field])) return `bad ${field}`;
  if (fields.atomic === true && fields.exclusive === true) return 'atomic and exclusive';
  const { target } = fields;
  if (target !== undefined && !(isString(target) && target !== '' && !target.includes('\0') && target.length <= MAX_LINK_TARGET)) {
    return 'bad target';
  }
  if (fields.to !== undefined && !isAgentPath(fields.to)) return 'bad to';
  if (fields.roots !== undefined && !isPathList(fields.roots, 1)) return 'bad roots';
  if (fields.denied !== undefined && !isPathList(fields.denied, 0)) return 'bad denied';
  if (fields.exempt !== undefined && !isAgentPath(fields.exempt)) return 'bad exempt';
  return null;
};

/** The refusal of a call that breaks the grammar: an Error (not a TypeError, the #140/#141 ruling) with code EINVAL. */
export const fileRefusal = (reason: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`EINVAL: agent-side path or field refused: ${reason}`), { code: 'EINVAL' });

/** A folder with more entries than a list answers. Both sides make it here, so the count reads the same in each mode. */
export const listTooLarge = (dir: string, count: number): NodeJS.ErrnoException =>
  Object.assign(new Error(`${dir} holds ${count} entries, more than ${AGENT_LIST_MAX_ENTRIES}`), { code: AGENT_LIST_TOO_LARGE });

/** The entry count of a `listTooLarge` refusal (its message carries it over the runner), or null for another error. */
export const listTooLargeCount = (error: unknown): number | null => {
  if ((error as NodeJS.ErrnoException | null)?.code !== AGENT_LIST_TOO_LARGE) return null;
  const match = / holds (\d+) entries, more than \d+$/.exec(String((error as Error).message));
  return match ? Number(match[1]) : AGENT_LIST_MAX_ENTRIES + 1;
};

/** Throws the EINVAL refusal unless `fields` keep the grammar. */
export const assertFileRequest = (fields: Record<string, unknown>): void => {
  const reason = fileRequestError(fields);
  if (reason) throw fileRefusal(reason);
};
