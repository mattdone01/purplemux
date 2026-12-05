import {
  AGENT_PROC_ENV_NAMES,
  type IAgentProc,
  type IAgentProcFindRequest,
  type IAgentProcRequest,
  type TAgentProcField,
} from '@/lib/agent-side/types';

// The one rule for a process read the server asks the agent side for (S5b2-2b), built as signal.ts builds its rule.
// Every side refuses the same way, before any read: an Error with code EINVAL. The local side checks here; the
// runner's wire check (S5c-2) imports this module too.

/** The fields a request may name. */
export const AGENT_PROC_FIELDS: readonly TAgentProcField[] = ['state', 'ppid', 'pgid', 'startTime', 'comm', 'argv', 'cwd', 'children', 'env'];

/** The most bytes of /proc/<pid>/cmdline that `argv` comes from. */
export const AGENT_PROC_ARGV_BYTES = 64 * 1024;

/** The most children `children` lists; a process with more reads as null. */
export const AGENT_PROC_MAX_CHILDREN = 16_384;

/** The most bytes of an environ the side reads; a larger environ reads as null. */
export const AGENT_PROC_ENVIRON_BYTES = 4 * 1024 * 1024;

/** The most values `env` keeps for one name. */
export const AGENT_PROC_ENV_VALUES = 16;

/** The most bytes of one kept value; a longer value is dropped. */
export const AGENT_PROC_ENV_VALUE_BYTES = 4 * 1024;

/**
 * The most environ reads one marker `procFind` runs at one time (#223 r1 (1)): each takes the target's memory lock, so a
 * process in D state holds its pool thread. Its stat reads do not take the lock and run in batches.
 */
export const AGENT_PROC_FIND_ENVIRON_AT_ONCE = 2;

/** The most matches one `procFind` returns; more reject E2BIG. */
export const AGENT_PROC_FIND_MAX = 16_384;

/** The values a `procFind` marker may have: a tab id, never a free text. */
export const AGENT_PROC_FIND_VALUE = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * The most bytes of one `proc` record as JSON (later_runner_proc): a record past it reads as unreadable, on every side,
 * so a runner's answer stays under the 1 MiB frame. The caps above allow more in the worst case (an argv and three env
 * names of escaped bytes); a real process stays far below it.
 */
export const AGENT_PROC_ANSWER_BYTES = 768 * 1024;

const einval = (message: string): NodeJS.ErrnoException => Object.assign(new Error(`EINVAL: ${message}`), { code: 'EINVAL' });

const isProcField = (value: unknown): value is TAgentProcField =>
  typeof value === 'string' && (AGENT_PROC_FIELDS as readonly string[]).includes(value);

const isEnvName = (value: unknown): boolean =>
  typeof value === 'string' && (AGENT_PROC_ENV_NAMES as readonly string[]).includes(value);

/** A short, printable form of a refused value for the message: never more than 20 characters of it. */
const shown = (value: unknown): string => String(value).slice(0, 20);

/** Throws EINVAL unless `items` is a list of distinct values that `allowed` takes, with at least one when `need`. */
const assertList = (items: unknown, what: string, allowed: (value: unknown) => boolean): void => {
  if (!Array.isArray(items) || items.length === 0) throw einval(`agent-side proc needs a list of ${what}`);
  const seen = new Set<unknown>();
  for (const item of items) {
    if (!allowed(item)) throw einval(`agent-side proc refuses the ${what.replace(/s$/, '')} ${shown(item)}`);
    if (seen.has(item)) throw einval(`agent-side proc refuses the repeated ${what.replace(/s$/, '')} ${shown(item)}`);
    seen.add(item);
  }
};

/**
 * Throws EINVAL unless `request` names one real process (a safe integer above 1) and a closed set of fields: no empty,
 * repeated or unknown field, environ names exactly when the `env` field is asked for, each one of AGENT_PROC_ENV_NAMES.
 */
export const assertAgentProc = (request: IAgentProcRequest): void => {
  // A request from the wire may be anything: check it before it is unpacked, so a null is EINVAL, never a TypeError.
  if (request === null || typeof request !== 'object' || Array.isArray(request)) throw einval('agent-side proc needs a request');
  const { pid, fields, env, expectStart } = request;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 1) throw einval(`agent-side proc refuses pid ${shown(pid)}`);
  assertList(fields, 'fields', isProcField);
  const wantsEnv = fields.includes('env');
  if (wantsEnv !== (env !== undefined)) throw einval('agent-side proc takes environ names exactly with the env field');
  if (env !== undefined) assertList(env, 'names', isEnvName);
  if (expectStart !== undefined && (typeof expectStart !== 'string' || !/^\d{1,20}$/.test(expectStart))) {
    throw einval(`agent-side proc refuses the start time ${shown(expectStart)}`);
  }
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const keysError = (value: Record<string, unknown>, required: readonly string[], optional: readonly string[]): string | null => {
  for (const key of required) if (!Object.hasOwn(value, key)) return `missing key ${key}`;
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) return `unknown key ${key.slice(0, 40)}`;
  }
  return null;
};

/** The reason of an EINVAL that `check` throws, or null. */
const refusalOf = (check: () => void): string | null => {
  try {
    check();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'bad request';
  }
};

/**
 * Why the fields of a `proc` frame (`op`, `pid`, `fields`, `env`, `expectStart`; no `t`, `id`) break the grammar, or
 * null: the keys exactly, then `assertAgentProc`, the rule every side applies (later_runner_proc).
 */
export const procRequestError = (fields: Record<string, unknown>): string | null => {
  if (fields.op !== 'proc') return 'bad op';
  const keyError = keysError(fields, ['op', 'pid', 'fields'], ['env', 'expectStart']);
  if (keyError) return keyError;
  const { op: _op, ...request } = fields;
  return refusalOf(() => assertAgentProc(request as unknown as IAgentProcRequest));
};

/** Why the fields of a `procFind` frame (`op`, `env`, `startedAfter`; no `t`, `id`) break the grammar, or null. */
export const procFindRequestError = (fields: Record<string, unknown>): string | null => {
  if (fields.op !== 'procFind') return 'bad op';
  const keyError = keysError(fields, ['op'], ['env', 'startedAfter']);
  if (keyError) return keyError;
  if (isPlainRecord(fields.env)) {
    const envError = keysError(fields.env, ['name', 'value'], []);
    if (envError) return `env: ${envError}`;
  }
  const { op: _op, ...request } = fields;
  return refusalOf(() => assertAgentProcFind(request as IAgentProcFindRequest));
};

/**
 * Throws EINVAL unless the find's marker, when given, is PMUX_TAB_ID with a value AGENT_PROC_FIND_VALUE takes, and its
 * `startedAfter`, when given, is a decimal start time with a marker.
 */
export const assertAgentProcFind = (request: IAgentProcFindRequest): void => {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) throw einval('agent-side procFind needs a request');
  const { env, startedAfter } = request;
  if (startedAfter !== undefined) {
    if (typeof startedAfter !== 'string' || !/^\d{1,20}$/.test(startedAfter)) throw einval(`agent-side procFind refuses the start time ${shown(startedAfter)}`);
    if (env === undefined) throw einval('agent-side procFind: a start bound needs a marker');
  }
  if (env === undefined) return;
  if (env === null || typeof env !== 'object' || env.name !== 'PMUX_TAB_ID') {
    throw einval(`agent-side procFind refuses the name ${shown((env as { name?: unknown } | null)?.name)}`);
  }
  if (typeof env.value !== 'string' || !AGENT_PROC_FIND_VALUE.test(env.value)) {
    throw einval('agent-side procFind refuses the marker value');
  }
};

/** The record of a process the side cannot read: every asked field null, and not gone (S5b2-2b ruling). */
export const unreadableProc = (request: IAgentProcRequest): IAgentProc => {
  const record: IAgentProc = { pid: request.pid, gone: false };
  for (const field of request.fields) (record as unknown as Record<string, null>)[field] = null;
  return record;
};

/**
 * The record, or the unreadable record when its JSON is over AGENT_PROC_ANSWER_BYTES (later_runner_proc): the same on
 * the local side and through the runner, so a record that hits the bound reads as unknown, never as gone.
 */
export const boundedProc = (request: IAgentProcRequest, record: IAgentProc): IAgentProc =>
  (Buffer.byteLength(JSON.stringify(record), 'utf-8') > AGENT_PROC_ANSWER_BYTES ? unreadableProc(request) : record);

/**
 * `side.proc(request)`, where any rejection (the runner does not serve it yet, the runner is down or lost, a timeout)
 * reads as unreadable, never as gone. A caller that must tell a refusal apart calls the side itself.
 */
export const procOrUnreadable = async (
  read: (request: IAgentProcRequest) => Promise<IAgentProc>,
  request: IAgentProcRequest,
): Promise<IAgentProc> => {
  try {
    return await read(request);
  } catch {
    return unreadableProc(request);
  }
};
