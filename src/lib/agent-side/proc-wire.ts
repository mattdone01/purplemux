import {
  AGENT_PROC_ANSWER_BYTES,
  AGENT_PROC_ARGV_BYTES,
  AGENT_PROC_ENV_VALUE_BYTES,
  AGENT_PROC_ENV_VALUES,
  AGENT_PROC_FIND_MAX,
  AGENT_PROC_MAX_CHILDREN,
  assertAgentProc,
  assertAgentProcFind,
} from '@/lib/agent-side/proc';
import { ProtocolError, type IProcFindWire, type IProcWire } from '@/lib/agent-side/protocol';
import type {
  IAgentProc,
  IAgentProcFindRequest,
  IAgentProcFindResult,
  IAgentProcMatch,
  IAgentProcRequest,
  TAgentProcEnvName,
  TAgentProcField,
} from '@/lib/agent-side/types';

// The agent proc reads over the runner protocol (later_runner_proc). The server sends one `proc` or `procFind` request;
// the runner runs it on its own local side (local-proc.ts) as the agents' user and answers `res` ok with the record or
// the matches. Everything the runner answers is untrusted: an answer that the request cannot have is a lie, and the
// server drops the runner. The error names the field and the rule that failed, never the value: a value can be the
// text of another user's process.

/** The fields of a proc request, without its frame keys (t, id). */
export type TProcRequest = Omit<IProcWire, 't' | 'id'>;

/** The fields of a procFind request, without its frame keys (t, id). */
export type TProcFindRequest = Omit<IProcFindWire, 't' | 'id'>;

/** The longest `comm` a record may carry: the kernel keeps 15 bytes, and a decoded byte is at most one character. */
export const AGENT_PROC_COMM_CHARS = 64;

/** The longest `cwd` a record may carry: the kernel answers a longer one with ENAMETOOLONG. */
export const AGENT_PROC_CWD_CHARS = 4096;

/** The most pids a Linux host can have (PID_MAX_LIMIT on 64 bits): a scan's unread count is never more. */
export const AGENT_PROC_PID_LIMIT = 4_194_304;

const START_TIME = /^\d{1,20}$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The server's half: the request for `side.proc(request)`, after the shared rule (it throws EINVAL as the local side).
 * With `expectStart`, the wire asks `startTime` too, so the server checks the runner's answer against it (#223 r1 (7));
 * the side drops the field again when the caller did not ask it (withoutUnasked).
 */
export const procRequestOf = (request: IAgentProcRequest): TProcRequest => {
  assertAgentProc(request);
  const asked = request.expectStart !== undefined && !request.fields.includes('startTime');
  return {
    op: 'proc',
    pid: request.pid,
    fields: asked ? [...request.fields, 'startTime'] : [...request.fields],
    ...(request.env === undefined ? {} : { env: [...request.env] }),
    ...(request.expectStart === undefined ? {} : { expectStart: request.expectStart }),
  };
};

/** The server's half: the request for `side.procFind(request)`, after the shared rule. */
export const procFindRequestOf = (request: IAgentProcFindRequest): TProcFindRequest => {
  assertAgentProcFind(request);
  return {
    op: 'procFind',
    ...(request.env === undefined ? {} : { env: { name: request.env.name, value: request.env.value } }),
    ...(request.startedAfter === undefined ? {} : { startedAfter: request.startedAfter }),
  };
};

/** The runner's half: the local side's request from a checked frame (checkServerMessage ran procRequestError on it). */
export const agentProcRequestOf = (wire: IProcWire): IAgentProcRequest => ({
  pid: wire.pid,
  fields: [...wire.fields],
  ...(wire.env === undefined ? {} : { env: [...wire.env] }),
  ...(wire.expectStart === undefined ? {} : { expectStart: wire.expectStart }),
});

/** The runner's half: the local side's request from a checked procFind frame. */
export const agentProcFindRequestOf = (wire: IProcFindWire): IAgentProcFindRequest => ({
  ...(wire.env === undefined ? {} : { env: { name: wire.env.name, value: wire.env.value } }),
  ...(wire.startedAfter === undefined ? {} : { startedAfter: wire.startedAfter }),
});

const lie = (field: string, rule: string): ProtocolError => new ProtocolError(`proc answer: ${field}: ${rule}`);

const hasNul = (text: string): boolean => text.includes('\0');

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Each field's rule for a value that is not null: the reason it breaks, or null. */
const FIELD_RULES: Record<Exclude<TAgentProcField, 'env'>, (value: unknown) => string | null> = {
  state: (value) => (typeof value === 'string' && /^[A-Za-z]$/.test(value) ? null : 'not one letter'),
  ppid: (value) => (isCount(value) ? null : 'not a count'),
  pgid: (value) => (isCount(value) ? null : 'not a count'),
  startTime: (value) => (typeof value === 'string' && START_TIME.test(value) ? null : 'not a decimal start time'),
  comm: (value) => (typeof value === 'string' && value.length <= AGENT_PROC_COMM_CHARS && !hasNul(value) ? null : 'not a short name'),
  argv: (value) => {
    if (!Array.isArray(value)) return 'not a list';
    let total = 0;
    for (const part of value) {
      if (typeof part !== 'string' || part.length === 0 || hasNul(part)) return 'a part that is not a word';
      total += part.length;
    }
    return total <= AGENT_PROC_ARGV_BYTES ? null : 'past its bound';
  },
  cwd: (value) => (typeof value === 'string' && value.startsWith('/') && value.length <= AGENT_PROC_CWD_CHARS && !hasNul(value) ? null : 'not an absolute path'),
  children: (value) => {
    if (!Array.isArray(value)) return 'not a list';
    if (value.length > AGENT_PROC_MAX_CHILDREN) return 'past its bound';
    let last = 0;
    for (const child of value) {
      if (!Number.isSafeInteger(child) || (child as number) <= last) return 'not ascending pids';
      last = child as number;
    }
    return null;
  },
};

const envRule = (value: unknown, names: readonly TAgentProcEnvName[]): string | null => {
  if (!isPlainObject(value)) return 'not a record';
  const keys = Object.keys(value);
  if (keys.length !== names.length || !names.every((name) => Object.hasOwn(value, name))) return 'not the names asked';
  for (const name of names) {
    const values = value[name];
    if (!Array.isArray(values) || values.length > AGENT_PROC_ENV_VALUES) return 'a name whose values are not a short list';
    if (!values.every((item) => typeof item === 'string' && item.length <= AGENT_PROC_ENV_VALUE_BYTES && !hasNul(item))) {
      return 'a value that is not a short text';
    }
  }
  return null;
};

/**
 * The record from the runner's answer to `request`, each part checked against the request, as the local side reads it
 * (local-proc.ts). Throws a ProtocolError for an answer the request cannot have:
 * - an object with exactly `pid`, `gone` and the fields asked; the pid is the request's; `gone` is a boolean;
 * - a gone record has every field null; any field may be null (it cannot be read);
 * - each value keeps its field's rule (FIELD_RULES, the env names asked);
 * - with `expectStart` (the wire then asks startTime), a record that is not gone has that start time, or is unreadable:
 *   every field null;
 * - the record's JSON is at most AGENT_PROC_ANSWER_BYTES (the runner's side reads a larger one as unreadable).
 */
export const procResultOf = (request: TProcRequest, value: unknown): IAgentProc => {
  if (!isPlainObject(value)) throw lie('record', 'not an object');
  const keys = Object.keys(value);
  const expected = ['pid', 'gone', ...request.fields];
  if (keys.length !== expected.length || !expected.every((key) => Object.hasOwn(value, key))) throw lie('record', 'not the fields asked');
  if (value.pid !== request.pid) throw lie('pid', 'not the pid asked');
  if (typeof value.gone !== 'boolean') throw lie('gone', 'not a boolean');
  for (const field of request.fields) {
    const item = value[field];
    if (item === null) continue;
    if (value.gone) throw lie(field, 'a value in a gone record');
    const reason = field === 'env' ? envRule(item, request.env ?? []) : FIELD_RULES[field](item);
    if (reason) throw lie(field, reason);
    if (field === 'startTime' && request.expectStart !== undefined && item !== request.expectStart) {
      throw lie(field, 'not the start time expected');
    }
  }
  if (request.expectStart !== undefined && !value.gone && value.startTime === null && request.fields.some((field) => value[field] !== null)) {
    throw lie('startTime', 'unread in a record that is not unreadable');
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf-8') > AGENT_PROC_ANSWER_BYTES) throw lie('record', 'past its bound');
  return structuredClone(value) as unknown as IAgentProc;
};

/** The record for a caller that did not ask `startTime`: the field the wire asked for its check, dropped. */
export const withoutUnasked = (request: IAgentProcRequest, record: IAgentProc): IAgentProc => {
  if (request.fields.includes('startTime') || !Object.hasOwn(record, 'startTime')) return record;
  const { startTime: _asked, ...rest } = record;
  return rest;
};

/**
 * The runner's answer to a procFind: exactly `matches` and `unread`. The matches are a list of at most
 * AGENT_PROC_FIND_MAX, each exactly `pid` and `startTime`, pids above 1 in strictly ascending order, start times decimal;
 * `unread` is a count of at most AGENT_PROC_PID_LIMIT. Throws a ProtocolError for anything else.
 */
export const procFindResultOf = (answer: unknown): IAgentProcFindResult => {
  if (!isPlainObject(answer) || Object.keys(answer).length !== 2 || !Object.hasOwn(answer, 'matches') || !Object.hasOwn(answer, 'unread')) {
    throw lie('scan', 'not matches and an unread count');
  }
  const { matches: value, unread } = answer;
  if (!isCount(unread) || unread > AGENT_PROC_PID_LIMIT) throw lie('unread', 'not a count of processes');
  if (!Array.isArray(value)) throw lie('matches', 'not a list');
  if (value.length > AGENT_PROC_FIND_MAX) throw lie('matches', 'past their bound');
  let last = 1;
  const matches = value.map((match): IAgentProcMatch => {
    if (!isPlainObject(match) || Object.keys(match).length !== 2) throw lie('match', 'not a pid and a start time');
    const { pid, startTime } = match;
    if (!Number.isSafeInteger(pid) || (pid as number) <= last) throw lie('match pid', 'not ascending pids above 1');
    if (typeof startTime !== 'string' || !START_TIME.test(startTime)) throw lie('match startTime', 'not a decimal start time');
    last = pid as number;
    return { pid: pid as number, startTime };
  });
  return { matches, unread };
};
