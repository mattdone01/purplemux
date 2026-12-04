import { describe, expect, it } from 'vitest';
import { LOCAL_PROC } from '@/lib/agent-side/local-proc';
import {
  AGENT_PROC_ANSWER_BYTES,
  AGENT_PROC_ARGV_BYTES,
  AGENT_PROC_ENV_VALUE_BYTES,
  AGENT_PROC_FIND_MAX,
  AGENT_PROC_MAX_CHILDREN,
  boundedProc,
  procFindRequestError,
  procRequestError,
  unreadableProc,
} from '@/lib/agent-side/proc';
import {
  agentProcFindRequestOf,
  agentProcRequestOf,
  procFindRequestOf,
  procFindResultOf,
  procRequestOf,
  procResultOf,
  type TProcRequest,
} from '@/lib/agent-side/proc-wire';
import { AGENT_PROC_BUDGET_FULL, checkServerMessage, FILE_ERROR_CODES, isWireErrorCode, ProtocolError } from '@/lib/agent-side/protocol';
import type { IAgentProcRequest, TAgentProcField } from '@/lib/agent-side/types';

// later_runner_proc: the proc ops on the wire. The request is the shared rule's (assertAgentProc), copied; the runner's
// answer is untrusted, and one the request cannot have is a lie that names its field and its rule, never its value.

const ALL: TAgentProcField[] = ['state', 'ppid', 'pgid', 'startTime', 'comm', 'argv', 'cwd', 'children', 'env'];
const FULL: TProcRequest = { op: 'proc', pid: 4242, fields: ALL, env: ['PMUX_TAB_ID', 'TMUX'] };

/** A true record for FULL. */
const record = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  pid: 4242, gone: false, state: 'S', ppid: 1, pgid: 4242, startTime: '123456', comm: 'node', argv: ['node', 'x.js'],
  cwd: '/home/agent/work', children: [4243, 5000], env: { PMUX_TAB_ID: ['tab-1'], TMUX: [] }, ...patch,
});

const lieOf = (call: () => unknown): string => {
  try {
    call();
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolError);
    return (error as Error).message;
  }
  throw new Error('no lie found');
};

describe('a proc request on the wire', () => {
  it('is the shared rule\'s request, copied, with no key it does not give', () => {
    const fields: TAgentProcField[] = ['state', 'env'];
    const env: IAgentProcRequest['env'] = ['TMUX'];
    const wire = procRequestOf({ pid: 77, fields, env, expectStart: '9' });
    expect(wire).toEqual({ op: 'proc', pid: 77, fields: ['state', 'env'], env: ['TMUX'], expectStart: '9' });
    fields.push('comm');
    expect(wire.fields).toEqual(['state', 'env']);
    expect(Object.keys(procRequestOf({ pid: 77, fields: ['state'] }))).toEqual(['op', 'pid', 'fields']);
    expect(procFindRequestOf({})).toEqual({ op: 'procFind' });
    expect(procFindRequestOf({ env: { name: 'PMUX_TAB_ID', value: 'tab-1' } })).toEqual({ op: 'procFind', env: { name: 'PMUX_TAB_ID', value: 'tab-1' } });
  });

  it.each([
    ['pid 1', { pid: 1, fields: ['state'] }],
    ['no fields', { pid: 7, fields: [] }],
    ['an unknown field', { pid: 7, fields: ['uid'] }],
    ['a repeated field', { pid: 7, fields: ['state', 'state'] }],
    ['env names with no env field', { pid: 7, fields: ['state'], env: ['TMUX'] }],
    ['an env field with no names', { pid: 7, fields: ['env'] }],
    ['an env name not in the list', { pid: 7, fields: ['env'], env: ['HOME'] }],
    ['a start time that is not decimal', { pid: 7, fields: ['state'], expectStart: '1e3' }],
  ])('refuses %s with EINVAL before anything is sent', (_name, request) => {
    expect(() => procRequestOf(request as unknown as IAgentProcRequest)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
  });

  it('the runner checks a frame with the same rule, its keys exact', () => {
    const frame = { t: 'req', id: 3, ...procRequestOf({ pid: 77, fields: ['argv'] }) };
    expect(checkServerMessage(frame)).toEqual(frame);
    expect(agentProcRequestOf(frame as never)).toEqual({ pid: 77, fields: ['argv'] });
    const find = { t: 'req', id: 4, op: 'procFind', env: { name: 'PMUX_TAB_ID', value: 'tab-1' } };
    expect(checkServerMessage(find)).toEqual(find);
    expect(agentProcFindRequestOf(find as never)).toEqual({ env: { name: 'PMUX_TAB_ID', value: 'tab-1' } });
    expect(procRequestError({ op: 'proc', pid: 77, fields: ['argv'], uid: 0 })).toBe('unknown key uid');
    expect(procRequestError({ op: 'proc', fields: ['argv'] })).toBe('missing key pid');
    expect(procRequestError({ op: 'proc', pid: 1, fields: ['argv'] })).toMatch(/^EINVAL: agent-side proc refuses pid 1/);
    expect(procFindRequestError({ op: 'procFind', env: { name: 'PMUX_TAB_ID', value: 'a', also: 1 } })).toBe('env: unknown key also');
    expect(procFindRequestError({ op: 'procFind', env: { name: 'HOME', value: 'a' } })).toMatch(/refuses the name HOME/);
    expect(procFindRequestError({ op: 'procFind', all: true })).toBe('unknown key all');
    expect(() => checkServerMessage({ t: 'req', id: 5, op: 'proc', pid: 77, fields: ['argv'], extra: 1 })).toThrow(ProtocolError);
    expect(() => checkServerMessage({ t: 'req', id: 5, op: 'procFind', env: null })).toThrow(ProtocolError);
  });

  it('the budget refusal crosses the wire as a code', () => {
    expect(isWireErrorCode(AGENT_PROC_BUDGET_FULL)).toBe(true);
    expect(FILE_ERROR_CODES.has(AGENT_PROC_BUDGET_FULL)).toBe(true);
  });
});

describe('a proc answer is exactly a record the request can have (procResultOf)', () => {
  it('takes a true record, a record of nulls, and a gone record, as copies', () => {
    const value = record();
    const read = procResultOf(FULL, value);
    expect(read).toEqual(value);
    (value.argv as string[]).push('changed');
    expect(read.argv).toEqual(['node', 'x.js']);
    const nulls = Object.fromEntries(ALL.map((field) => [field, null]));
    expect(procResultOf(FULL, { pid: 4242, gone: false, ...nulls })).toEqual(unreadableProc({ pid: 4242, fields: ALL, env: ['PMUX_TAB_ID', 'TMUX'] }));
    expect(procResultOf(FULL, { pid: 4242, gone: true, ...nulls }).gone).toBe(true);
    // a ppid of 0 (a process whose parent is outside its pid namespace) and an empty argv (a kernel thread)
    expect(procResultOf(FULL, record({ ppid: 0, argv: [], children: [] })).ppid).toBe(0);
    expect(procResultOf({ ...FULL, expectStart: '123456' }, record()).startTime).toBe('123456');
  });

  it.skipIf(process.platform !== 'linux')('takes what the local side reads of this process', async () => {
    const request: IAgentProcRequest = { pid: process.pid, fields: ALL, env: ['PMUX_TAB_ID', 'PMUX_URL', 'TMUX'] };
    const local = await LOCAL_PROC.proc(request);
    expect(local.gone).toBe(false);
    expect(procResultOf(procRequestOf(request), JSON.parse(JSON.stringify(local)))).toEqual(local);
  });

  const SECRET = 'value-that-must-not-reach-a-log';
  it.each([
    ['no object', FULL, null, 'record: not an object'],
    ['a list', FULL, [], 'record: not an object'],
    ['a field it did not ask', { ...FULL, fields: ['state'] as TAgentProcField[] }, { pid: 4242, gone: false, state: 'S', comm: SECRET }, 'record: not the fields asked'],
    ['a field it asked left out', FULL, (() => { const { cwd: _cwd, ...rest } = record(); return rest; })(), 'record: not the fields asked'],
    ['another pid', FULL, record({ pid: 4243 }), 'pid: not the pid asked'],
    ['gone not a boolean', FULL, record({ gone: 0 }), 'gone: not a boolean'],
    ['a value in a gone record', FULL, record({ gone: true, comm: SECRET }), 'state: a value in a gone record'],
    ['a state of two letters', FULL, record({ state: 'SS' }), 'state: not one letter'],
    ['a state that is a digit', FULL, record({ state: '1' }), 'state: not one letter'],
    ['a negative ppid', FULL, record({ ppid: -1 }), 'ppid: not a count'],
    ['a fractional pgid', FULL, record({ pgid: 1.5 }), 'pgid: not a count'],
    ['a start time with a sign', FULL, record({ startTime: '-1' }), 'startTime: not a decimal start time'],
    ['a start time past 20 digits', FULL, record({ startTime: '1'.repeat(21) }), 'startTime: not a decimal start time'],
    ['another start time than expected', { ...FULL, expectStart: '999' }, record(), 'startTime: not the start time expected'],
    ['a long comm', FULL, record({ comm: SECRET.repeat(3) }), 'comm: not a short name'],
    ['a comm with NUL', FULL, record({ comm: `a\0${SECRET}` }), 'comm: not a short name'],
    ['an argv that is text', FULL, record({ argv: SECRET }), 'argv: not a list'],
    ['an empty argv part', FULL, record({ argv: [SECRET, ''] }), 'argv: a part that is not a word'],
    ['an argv part with NUL', FULL, record({ argv: [`${SECRET}\0x`] }), 'argv: a part that is not a word'],
    ['an argv past its bound', FULL, record({ argv: ['x'.repeat(AGENT_PROC_ARGV_BYTES), SECRET] }), 'argv: past its bound'],
    ['a cwd with NUL', FULL, record({ cwd: `/a\0${SECRET}` }), 'cwd: not a path'],
    ['a cwd past 4096', FULL, record({ cwd: `/${'a'.repeat(4096)}${SECRET}` }), 'cwd: not a path'],
    ['children not ascending', FULL, record({ children: [5000, 4243] }), 'children: not ascending pids'],
    ['a child repeated', FULL, record({ children: [4243, 4243] }), 'children: not ascending pids'],
    ['a child of 0', FULL, record({ children: [0] }), 'children: not ascending pids'],
    ['children past their bound', FULL, record({ children: Array.from({ length: AGENT_PROC_MAX_CHILDREN + 1 }, (_, i) => i + 2) }), 'children: past its bound'],
    ['env as a list', FULL, record({ env: [SECRET] }), 'env: not a record'],
    ['an env name not asked', FULL, record({ env: { PMUX_TAB_ID: [], TMUX: [], PMUX_URL: [SECRET] } }), 'env: not the names asked'],
    ['an env name asked left out', FULL, record({ env: { TMUX: [] } }), 'env: not the names asked'],
    ['an env value of a number', FULL, record({ env: { PMUX_TAB_ID: [7], TMUX: [] } }), 'env: a value that is not a short text'],
    ['an env value past its bound', FULL, record({ env: { PMUX_TAB_ID: ['x'.repeat(AGENT_PROC_ENV_VALUE_BYTES + 1)], TMUX: [] } }), 'env: a value that is not a short text'],
    ['17 env values', FULL, record({ env: { PMUX_TAB_ID: Array(17).fill(SECRET), TMUX: [] } }), 'env: a name whose values are not a short list'],
  ])('%s is a lie', (_name, request, value, message) => {
    const lie = lieOf(() => procResultOf(request, value));
    expect(lie).toBe(`proc answer: ${message}`);
    expect(lie).not.toContain(SECRET);
  });

  it('a record past AGENT_PROC_ANSWER_BYTES as JSON is a lie, and the local side reads it as unreadable', () => {
    // 3 names of 16 values of 4,096 control bytes: each byte is 6 bytes of JSON (\u0001), so 1.2 MB in all
    const values = Array(16).fill('\u0001'.repeat(AGENT_PROC_ENV_VALUE_BYTES));
    const request: TProcRequest = { op: 'proc', pid: 4242, fields: ['env'], env: ['PMUX_TAB_ID', 'PMUX_URL', 'TMUX'] };
    const big = { pid: 4242, gone: false, env: { PMUX_TAB_ID: values, PMUX_URL: values, TMUX: values } };
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(AGENT_PROC_ANSWER_BYTES);
    expect(lieOf(() => procResultOf(request, big))).toBe('proc answer: record: past its bound');
    const asked = agentProcRequestOf({ t: 'req', id: 1, ...request });
    expect(boundedProc(asked, big)).toEqual({ pid: 4242, gone: false, env: null });
    const small = { pid: 4242, gone: false, env: { PMUX_TAB_ID: ['tab-1'], PMUX_URL: [], TMUX: [] } };
    expect(boundedProc(asked, small)).toBe(small);
  });
});

describe('a procFind answer (procFindResultOf)', () => {
  it('takes a list of pids above 1 in ascending order, each with a decimal start time', () => {
    expect(procFindResultOf([])).toEqual([]);
    expect(procFindResultOf([{ pid: 2, startTime: '1' }, { pid: 90_000, startTime: '18446744073709551615' }]))
      .toEqual([{ pid: 2, startTime: '1' }, { pid: 90_000, startTime: '18446744073709551615' }]);
  });

  it.each([
    ['no list', { matches: [] }, 'matches: not a list'],
    ['past the bound', Array.from({ length: AGENT_PROC_FIND_MAX + 1 }, (_, i) => ({ pid: i + 2, startTime: '1' })), 'matches: past their bound'],
    ['pid 1', [{ pid: 1, startTime: '1' }], 'match pid: not ascending pids above 1'],
    ['pids out of order', [{ pid: 9, startTime: '1' }, { pid: 8, startTime: '1' }], 'match pid: not ascending pids above 1'],
    ['a pid twice', [{ pid: 9, startTime: '1' }, { pid: 9, startTime: '2' }], 'match pid: not ascending pids above 1'],
    ['a start time that is a number', [{ pid: 9, startTime: 1 }], 'match startTime: not a decimal start time'],
    ['an extra key', [{ pid: 9, startTime: '1', comm: 'x' }], 'match: not a pid and a start time'],
    ['a match that is a list', [[9, '1']], 'match: not a pid and a start time'],
  ])('%s is a lie', (_name, value, message) => {
    expect(lieOf(() => procFindResultOf(value))).toBe(`proc answer: ${message}`);
  });
});
