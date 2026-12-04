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

/** The most matches one `procFind` returns; more reject E2BIG. */
export const AGENT_PROC_FIND_MAX = 16_384;

/** The values a `procFind` marker may have: a tab id, never a free text. */
export const AGENT_PROC_FIND_VALUE = /^[A-Za-z0-9_.-]{1,128}$/;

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

/** Throws EINVAL unless the find's marker, when given, is PMUX_TAB_ID with a value AGENT_PROC_FIND_VALUE takes. */
export const assertAgentProcFind = (request: IAgentProcFindRequest): void => {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) throw einval('agent-side procFind needs a request');
  const { env } = request;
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
