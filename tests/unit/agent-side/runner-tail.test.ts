import { EventEmitter } from 'events';
import fs from 'fs';
import fsp from 'fs/promises';
import net from 'net';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { filePinOf } from '@/lib/agent-side/local-files';
import {
  AGENT_TAIL_BUDGET_FULL, checkServerMessage, encodeFrame, FILE_ERROR_CODES, FrameReader, isWireErrorCode, MAX_CHUNK_BYTES,
  MAX_PROCESS_TAILS, MAX_TAILS, ProtocolError, PROTOCOL_VERSION,
} from '@/lib/agent-side/protocol';
import { runRunnerSession, startRunner } from '@/lib/agent-side/runner';
// The unit's pool, so the tail and write budgets are the table's, not scaled to this test process's pool.
import { RUNNER_POOL_ENV, RUNNER_THREAD_BUDGETS } from '@/lib/agent-side/runner-budgets';
import { FsLanes } from '@/lib/agent-side/runner-fs-lanes';
import { MAX_VERSION_REFUSED_PIDS, startRunnerServer } from '@/lib/agent-side/runner-server';
import { RUNNER_TIMINGS, RunnerConnection, type IRunnerSocket, type IRunnerTimings } from '@/lib/agent-side/runner-side';
import { assertTailRequest, isPinNumber, tailRequestError } from '@/lib/agent-side/tail-grammar';
import { tailRequestOf, tailResultOf, type TTailRequest } from '@/lib/agent-side/tail-wire';
import {
  AGENT_FILE_REPLACED, AGENT_TAIL_MAX_BYTES, type IAgentFiles, type IAgentReadRule, type IAgentSide, type IAgentTail, type IAgentTailRequest,
} from '@/lib/agent-side/types';
import { isPathConfinementError, PATH_CONFINEMENT_CODE } from '@/lib/confine';
import { transcriptSourceWith } from '@/lib/transcript-source';
import { withBigintStat } from '../lib/bigint-stat-stub';

// S5c-4: the agent tail over the runner protocol (S5b2-2a's `files.tail`, with #153's watch op as the pattern). The
// server sends one `tail` request; the runner reads on its own side and answers the bytes as `out` frames, then the
// read's facts. Every answer is checked against its request, and a lie drops the runner. A connection holds at most
// MAX_TAILS tails at the runner; one more waits in the server's queue.

const cleanups: Array<() => unknown> = [];

/** Waits, at most 10 s, until `check` holds. */
const waitFor = async (check: () => boolean): Promise<void> => {
  const until = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// --- the grammar --------------------------------------------------------------------------------------------------

const RULE: IAgentReadRule = { root: '/home/agent/.claude/projects' };
const REQUEST: IAgentTailRequest = { offset: 0, maxBytes: 16, rule: RULE };
const FILE = '/home/agent/.claude/projects/p/s.jsonl';

/** Each bad request and the error class the local side, the runner side and the wire refuse it with. */
const BAD_REQUESTS: Array<[string, string, IAgentTailRequest, 'TypeError' | 'RangeError' | 'EINVAL']> = [
  ['a relative path', 'rel/s.jsonl', REQUEST, 'TypeError'],
  ['a path with ..', '/home/agent/../etc/passwd', REQUEST, 'TypeError'],
  ['maxBytes past the bound', FILE, { ...REQUEST, maxBytes: AGENT_TAIL_MAX_BYTES + 1 }, 'RangeError'],
  ['a negative maxBytes', FILE, { ...REQUEST, maxBytes: -1 }, 'RangeError'],
  ['a fractional offset', FILE, { ...REQUEST, offset: 1.5 }, 'RangeError'],
  ['a negative offset', FILE, { ...REQUEST, offset: -1 }, 'RangeError'],
  ['no rule', FILE, { ...REQUEST, rule: null as unknown as IAgentReadRule }, 'EINVAL'],
  ['a relative root', FILE, { ...REQUEST, rule: { root: 'projects' } }, 'EINVAL'],
  ['an unknown rule key', FILE, { ...REQUEST, rule: { ...RULE, follow: true } as unknown as IAgentReadRule }, 'EINVAL'],
  ['an empty rel', FILE, { ...REQUEST, rule: { ...RULE, rel: [] } }, 'EINVAL'],
  ['a rel with an empty part', FILE, { ...REQUEST, rule: { ...RULE, rel: ['p', ''] } }, 'EINVAL'],
  ['a rel part with NUL', FILE, { ...REQUEST, rule: { ...RULE, rel: ['a\0b'] } }, 'EINVAL'],
  ['a relative home', FILE, { ...REQUEST, rule: { ...RULE, home: 'agent' } }, 'EINVAL'],
  ['a denied list with a relative path', FILE, { ...REQUEST, rule: { ...RULE, denied: ['x'] } }, 'EINVAL'],
  ['an allowed list that is no list', FILE, { ...REQUEST, rule: { ...RULE, allowed: '/x' as unknown as string[] } }, 'EINVAL'],
  ['a pin with a leading zero', FILE, { ...REQUEST, expect: { dev: '01', ino: '2', birth: '0' } }, 'EINVAL'],
  ['a pin past 64 bits', FILE, { ...REQUEST, expect: { dev: '18446744073709551616', ino: '2', birth: '0' } }, 'EINVAL'],
  ['a pin with no birth time', FILE, { ...REQUEST, expect: { dev: '1', ino: '2' } as unknown as IAgentTailRequest['expect'] }, 'EINVAL'],
  ['a pin with a negative birth time', FILE, { ...REQUEST, expect: { dev: '1', ino: '2', birth: '-1' } }, 'EINVAL'],
  ['a pin with an extra key', FILE, { ...REQUEST, expect: { dev: '1', ino: '2', birth: '0', size: '3' } as unknown as IAgentTailRequest['expect'] }, 'EINVAL'],
];

const errorClass = async (call: () => Promise<unknown>): Promise<string> => {
  try {
    await call();
    return 'ok';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EINVAL') return 'EINVAL';
    return (error as Error).constructor.name;
  }
};

describe('the tail grammar: one for the local side, the server and the runner', () => {
  it.each(BAD_REQUESTS)('%s is refused alike on each side, before any read', async (_name, file, request, refusal) => {
    expect(await errorClass(async () => assertTailRequest(file, request))).toBe(refusal);
    expect(await errorClass(() => LOCAL_AGENT_SIDE.files.tail(file, request))).toBe(refusal);
    // The runner side refuses before it looks for a runner: with none connected, the refusal is the grammar's.
    const { connection, socket } = connect();
    expect(await errorClass(async () => connection.tail(tailRequestOf(file, request)))).toBe(refusal);
    expect(socket.sentRequests()).toEqual([]);
  });

  it('a pin is a decimal unsigned 64-bit number', () => {
    for (const ok of ['0', '1', '18446744073709551615', '9007199254740993']) expect(isPinNumber(ok), ok).toBe(true);
    for (const bad of ['', '01', '-1', '1.0', '18446744073709551616', '99999999999999999999', ' 1', 1]) expect(isPinNumber(bad), String(bad)).toBe(false);
  });

  it('every request the server builds passes the runner\'s own check of the frame', () => {
    const requests: Array<[string, IAgentTailRequest]> = [
      [FILE, REQUEST],
      [FILE, { offset: 'end', maxBytes: AGENT_TAIL_MAX_BYTES, rule: { ...RULE, rel: ['p', 's.jsonl'], home: '/home/agent', denied: ['/home/agent/.purplemux'], allowed: [] } }],
      [FILE, { offset: 9_000_000_000, maxBytes: 0, rule: RULE, expect: { dev: '2049', ino: '18446744073709551615', birth: '1796397180088473554' } }],
      [FILE, { offset: 0, maxBytes: 8, rule: { ...RULE, rel: ['p', 's.jsonl'], home: '/home/agent', linkHome: '/home/agent' } }],
    ];
    for (const [file, request] of requests) {
      const wire = tailRequestOf(file, request);
      expect(checkServerMessage({ t: 'req', id: 1, ...wire })).toEqual({ t: 'req', id: 1, ...wire });
    }
  });

  it('the request carries every field of the rule and the pin, and nothing else', () => {
    const rule: IAgentReadRule = {
      root: RULE.root, rel: ['p', 's.jsonl'], home: '/home/agent', denied: ['/home/agent/.purplemux'], allowed: ['/srv/x'], linkHome: '/home/agent',
    };
    const extra = { ...rule, follow: true } as unknown as IAgentReadRule;
    expect(tailRequestOf(FILE, { offset: 'end', maxBytes: 3, rule, expect: { dev: '1', ino: '2', birth: '3' } })).toEqual({
      op: 'tail', path: FILE, offset: 'end', maxBytes: 3, rule, expect: { dev: '1', ino: '2', birth: '3' },
    });
    expect(() => tailRequestOf(FILE, { ...REQUEST, rule: extra })).toThrow(expect.objectContaining({ code: 'EINVAL' }));
  });

  it('an answer is checked against its request alone, whatever frames carried it', () => {
    const request = wire({ maxBytes: 2 });
    const facts3 = { offset: 0, end: 3, size: 10, mtimeMs: 1, dev: '1', ino: '2', birth: '0' };
    // more bytes than maxBytes, though the file holds them
    expect(() => tailResultOf(request, { hasValue: true, value: facts3, bytes: Buffer.from('abc') }))
      .toThrow(new ProtocolError('a tail answer of 3 bytes, past its bound'));
    // a time no JSON frame can carry, from a caller that is no frame
    for (const mtimeMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => tailResultOf(request, { hasValue: true, value: { ...facts3, end: 0, mtimeMs }, bytes: Buffer.alloc(0) }))
        .toThrow(new ProtocolError('bad tail mtimeMs'));
    }
  });

  it.each([
    ['an unknown key', { follow: true }, 'unknown key follow'],
    ['no rule', { rule: undefined }, 'missing key rule'],
    ['offset as text', { offset: '0' }, 'bad offset'],
    ['maxBytes past the bound', { maxBytes: AGENT_TAIL_MAX_BYTES + 1 }, 'bad maxBytes'],
    ['a path with NUL', { path: '/a\0b' }, 'bad path'],
    ['a rule root that is relative', { rule: { root: 'x' } }, 'bad rule root'],
    ['a bad pin', { expect: { dev: 'x', ino: '1', birth: '0' } }, 'bad expect'],
    ['a pin with no birth time', { expect: { dev: '1', ino: '1' } }, 'bad expect'],
  ])('the runner drops a tail frame with %s', (_name, change, reason) => {
    const frame: Record<string, unknown> = { t: 'req', id: 1, op: 'tail', path: FILE, offset: 0, maxBytes: 1, rule: RULE, ...change };
    for (const [key, value] of Object.entries(change)) if (value === undefined) delete frame[key];
    expect(() => checkServerMessage(frame)).toThrow(new ProtocolError(reason));
    const { t: _t, id: _id, ...fields } = frame;
    expect(tailRequestError(fields)).toBe(reason);
  });

  it('the refusal codes of a tail cross the wire', () => {
    for (const code of [AGENT_FILE_REPLACED, PATH_CONFINEMENT_CODE, 'ENOENT', 'ELOOP', 'EOVERFLOW', AGENT_TAIL_BUDGET_FULL]) {
      expect(isWireErrorCode(code), code).toBe(true);
    }
    expect(FILE_ERROR_CODES.has(AGENT_FILE_REPLACED)).toBe(true);
    expect(FILE_ERROR_CODES.has(AGENT_TAIL_BUDGET_FULL)).toBe(true);
  });
});

// --- a fake runner ------------------------------------------------------------------------------------------------

class FakeSocket extends EventEmitter implements IRunnerSocket {
  readonly sent: Record<string, unknown>[] = [];
  destroyed = false;
  private readonly reader = new FrameReader();

  write(data: Buffer): boolean {
    this.sent.push(...this.reader.push(data));
    return true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }

  feed(message: object): void {
    this.emit('data', encodeFrame(message));
  }

  sentRequests(): Record<string, unknown>[] {
    return this.sent.filter((frame) => frame.t === 'req');
  }
}

type TLogLine = [string, Record<string, unknown>];

const connect = (timings: Partial<IRunnerTimings> = {}) => {
  const socket = new FakeSocket();
  const logs: TLogLine[] = [];
  const connection = new RunnerConnection(socket, 4242, (event, fields) => logs.push([event, fields]), { ...RUNNER_TIMINGS, ...timings });
  cleanups.push(() => connection.close('test end'));
  socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
  return { socket, connection, logs };
};

const dropReason = (logs: TLogLine[]): unknown => logs.find(([event]) => event === 'runner-dropped')?.[1].reason;

/** A birth time past 2^53 ns (2026): it is exact only as a string. */
const BIRTH = '1796397180088473554';
const wire = (request: Partial<TTailRequest> = {}): TTailRequest => ({ op: 'tail', path: FILE, offset: 0, maxBytes: 8, rule: RULE, ...request });
const facts = (value: Record<string, unknown> = {}) => ({ offset: 0, end: 3, size: 10, mtimeMs: 1_700_000_000_000, dev: '2049', ino: '77', birth: BIRTH, ...value });
const out = (id: number, bytes: Buffer, fd = 1) => ({ t: 'out', id, fd, b64: bytes.toString('base64') });

describe('a fake runner: a tail answer is exactly the read it asked for', () => {
  it('the request goes out as one frame; the bytes and the facts come back as the read', async () => {
    const { socket, connection } = connect();
    const request = wire({ expect: { dev: '2049', ino: '77', birth: BIRTH } });
    const call = connection.tail(request);
    expect(socket.sentRequests()).toEqual([{ t: 'req', id: 1, ...request }]);
    socket.feed(out(1, Buffer.from('abc')));
    socket.feed({ t: 'res', id: 1, ok: true, value: facts() });
    expect(await call).toEqual({ data: Buffer.from('abc'), offset: 0, end: 3, size: 10, mtimeMs: 1_700_000_000_000, pin: { dev: '2049', ino: '77', birth: BIRTH } });
    expect(connection.tailsInFlight).toBe(0);
  });

  it('true answers: the end of a file, a read with no bytes, an offset past the size, a time before 1970', async () => {
    const cases: Array<[Partial<TTailRequest>, Buffer, Record<string, unknown>]> = [
      [{ offset: 'end', maxBytes: 4 }, Buffer.from('ghij'), facts({ offset: 6, end: 10 })],
      [{ offset: 'end', maxBytes: 64 }, Buffer.from('0123456789'), facts({ offset: 0, end: 10 })],
      [{ offset: 0, maxBytes: 0 }, Buffer.alloc(0), facts({ end: 0 })],
      [{ offset: 50 }, Buffer.alloc(0), facts({ offset: 50, end: 50 })],
      // a file cut shorter between its size and its read: fewer bytes than the size allows
      [{ offset: 2 }, Buffer.from('c'), facts({ offset: 2, end: 3 })],
      [{ offset: 0 }, Buffer.from('abc'), facts({ mtimeMs: -1_000 })],
    ];
    for (const [request, bytes, value] of cases) {
      const { socket, connection, logs } = connect();
      const call = connection.tail(wire(request));
      if (bytes.length) socket.feed(out(1, bytes));
      socket.feed({ t: 'res', id: 1, ok: true, value });
      const tail = await call;
      expect(tail.data, JSON.stringify(request)).toEqual(bytes);
      expect(tail.offset).toBe(value.offset);
      expect(dropReason(logs)).toBeUndefined();
    }
  });

  it.each([
    ['no facts', [{ t: 'res', id: 1, ok: true }], 'a tail answer with no facts'],
    ['facts that are a list', [{ t: 'res', id: 1, ok: true, value: [] }], 'a tail answer with no facts'],
    ['an extra fact', [{ t: 'res', id: 1, ok: true, value: facts({ path: '/etc/shadow' }) }], 'bad tail answer keys'],
    ['a missing fact', [{ t: 'res', id: 1, ok: true, value: { offset: 0, end: 0, size: 10, mtimeMs: 1, dev: '1' } }], 'bad tail answer keys'],
    ['another offset', [{ t: 'res', id: 1, ok: true, value: facts({ offset: 5, end: 5 }) }], 'a tail answer at offset 5, not 0'],
    ['a negative size', [{ t: 'res', id: 1, ok: true, value: facts({ size: -1 }) }], 'bad tail size'],
    ['a fractional size', [{ t: 'res', id: 1, ok: true, value: facts({ size: 1.5 }) }], 'bad tail size'],
    ['bytes past the size', [out(1, Buffer.from('abc')), { t: 'res', id: 1, ok: true, value: facts({ size: 2 }) }], 'a tail answer of 3 bytes, past its bound'],
    ['an end that is not the offset plus the bytes', [out(1, Buffer.from('abc')), { t: 'res', id: 1, ok: true, value: facts({ end: 4 }) }],
      'a tail answer whose end is not its offset plus its bytes'],
    ['a time that is text', [{ t: 'res', id: 1, ok: true, value: facts({ end: 0, mtimeMs: '1' }) }], 'bad tail mtimeMs'],
    ['a dev with a leading zero', [{ t: 'res', id: 1, ok: true, value: facts({ end: 0, dev: '0049' }) }], 'bad tail pin'],
    ['an ino as a number', [{ t: 'res', id: 1, ok: true, value: facts({ end: 0, ino: 77 }) }], 'bad tail pin'],
    ['a negative birth time', [{ t: 'res', id: 1, ok: true, value: facts({ end: 0, birth: '-1' }) }], 'bad tail pin'],
    ['bytes past maxBytes', [out(1, Buffer.alloc(9))], 'output past maxBuffer for request 1'],
    ['bytes on stderr', [out(1, Buffer.from('a'), 2)], 'stderr for a tail call 1'],
    ['bytes, then a refusal', [out(1, Buffer.from('a')), { t: 'res', id: 1, ok: false, err: { message: 'm', code: PATH_CONFINEMENT_CODE } }],
      'bytes for a refused tail 1'],
    ['a list count', [{ t: 'ls', id: 1, count: 1 }], 'a list count for tail request 1'],
  ])('a lie: %s drops the runner, and the tail rejects', async (_name, frames, reason) => {
    const { socket, connection, logs } = connect();
    const call = connection.tail(wire());
    for (const frame of frames) socket.feed(frame);
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe(reason);
    expect(socket.destroyed).toBe(true);
    expect(connection.tailsInFlight).toBe(0);
  });

  it('the "end" offset is the size less maxBytes: any other is a lie', async () => {
    const { socket, connection, logs } = connect();
    const call = connection.tail(wire({ offset: 'end', maxBytes: 4 }));
    socket.feed({ t: 'res', id: 1, ok: true, value: facts({ offset: 0, end: 0 }) });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe('a tail answer at offset 0, not 6');
  });

  it.each([
    ['another ino', { dev: '2049', ino: '78', birth: BIRTH }],
    ['another dev', { dev: '2050', ino: '77', birth: BIRTH }],
    // the same inode given to a new file (#172 F6): only the birth time tells them apart
    ['another birth time under the same dev and ino', { dev: '2049', ino: '77', birth: '1796397180088473555' }],
  ])('an answer for another file than the pinned one is a lie (%s): the runner refuses that file before it reads', async (_name, expectPin) => {
    const { socket, connection, logs } = connect();
    const call = connection.tail(wire({ expect: expectPin }));
    socket.feed({ t: 'res', id: 1, ok: true, value: facts({ end: 0 }) });
    await expect(call).rejects.toMatchObject({ code: 'ERUNNERLOST' });
    expect(dropReason(logs)).toBe('a tail answer for another file than the one pinned');
  });

  it('a refusal keeps its code: another file, a path outside the rule, a missing file, a file too large, a full runner', async () => {
    const refusals = [
      [AGENT_FILE_REPLACED, 'another file'], [PATH_CONFINEMENT_CODE, 'outside'], ['ENOENT', 'gone'],
      ['EOVERFLOW', 'too large for a tail'], [AGENT_TAIL_BUDGET_FULL, 'the runner reads 16 tails now'],
    ];
    for (const [code, message] of refusals) {
      const { socket, connection, logs } = connect();
      const call = connection.tail(wire());
      socket.feed({ t: 'res', id: 1, ok: false, err: { message, code } });
      const error = await call.then(() => null, (e: NodeJS.ErrnoException) => e);
      expect(error).toMatchObject({ code, message });
      expect(isPathConfinementError(error)).toBe(code === PATH_CONFINEMENT_CODE);
      expect(dropReason(logs)).toBeUndefined();
    }
  });
});

describe(`a connection holds at most ${MAX_TAILS} tails at the runner`, () => {
  it(`the tail past ${MAX_TAILS} waits in the queue; other calls pass it; an answer sends it`, async () => {
    const { socket, connection } = connect();
    const tails = Array.from({ length: MAX_TAILS + 1 }, (_, i) => connection.tail(wire({ path: `${FILE}.${i}` })));
    expect(socket.sentRequests().map((frame) => frame.op)).toEqual(Array(MAX_TAILS).fill('tail'));
    expect(connection.tailsInFlight).toBe(MAX_TAILS);
    const stat = connection.signal({ pid: 4242, signal: 'SIGTERM' });
    expect(socket.sentRequests().at(-1)).toMatchObject({ op: 'signal', id: MAX_TAILS + 1 });
    socket.feed({ t: 'res', id: MAX_TAILS + 1, ok: true });
    await stat;
    socket.feed({ t: 'res', id: 1, ok: true, value: facts({ end: 0 }) });
    await tails[0];
    expect(socket.sentRequests().at(-1)).toMatchObject({ op: 'tail', id: MAX_TAILS + 2, path: `${FILE}.${MAX_TAILS}` });
    expect(connection.tailsInFlight).toBe(MAX_TAILS);
    connection.close('test end');
    expect(connection.tailsInFlight).toBe(0);
    await Promise.all(tails.map((tail) => tail.catch(() => {})));
  });

  it(`calls queued before the hello: after it, ${MAX_TAILS} tails go, the next waits, and a signal behind it still goes`, async () => {
    const socket = new FakeSocket();
    const connection = new RunnerConnection(socket, 4242, () => {}, RUNNER_TIMINGS);
    cleanups.push(() => connection.close('test end'));
    const tails = Array.from({ length: MAX_TAILS + 1 }, (_, i) => connection.tail(wire({ path: `${FILE}.${i}` })));
    const signal = connection.signal({ pid: 4242, signal: 'SIGTERM' });
    expect(socket.sentRequests()).toEqual([]);
    socket.feed({ t: 'hello', v: PROTOCOL_VERSION });
    expect(socket.sentRequests().map((frame) => frame.op)).toEqual([...Array(MAX_TAILS).fill('tail'), 'signal']);
    expect(socket.sentRequests().some((frame) => frame.path === `${FILE}.${MAX_TAILS}`)).toBe(false);
    socket.feed({ t: 'res', id: MAX_TAILS + 1, ok: true });
    await signal;
    socket.feed({ t: 'res', id: 1, ok: true, value: facts({ end: 0 }) });
    await tails[0];
    expect(socket.sentRequests().at(-1)).toMatchObject({ op: 'tail', path: `${FILE}.${MAX_TAILS}` });
    connection.close('test end');
    await Promise.all(tails.map((tail) => tail.catch(() => {})));
  });

  it('a tail past its deadline keeps its tail slot until the runner answers it: the runner still reads it', async () => {
    const { socket, connection, logs } = connect({ fileAnswerMs: 20 });
    const late = Array.from({ length: MAX_TAILS }, () => connection.tail(wire()).catch((e: NodeJS.ErrnoException) => e.code));
    expect(await Promise.all(late)).toEqual(Array(MAX_TAILS).fill('ETIMEDOUT'));
    expect(connection.tailsInFlight).toBe(MAX_TAILS);
    const next = connection.tail(wire({ path: `${FILE}.next` }));
    expect(socket.sentRequests()).toHaveLength(MAX_TAILS);
    // the late answer, bytes and all, is discarded; it frees the slot, and the waiting tail goes out
    socket.feed(out(3, Buffer.from('abc')));
    socket.feed({ t: 'res', id: 3, ok: true, value: facts() });
    expect(connection.tailsInFlight).toBe(MAX_TAILS);
    expect(socket.sentRequests().at(-1)).toMatchObject({ op: 'tail', id: MAX_TAILS + 1, path: `${FILE}.next` });
    socket.feed({ t: 'res', id: MAX_TAILS + 1, ok: true, value: facts({ end: 0 }) });
    expect((await next).end).toBe(0);
    expect(dropReason(logs)).toBeUndefined();
  });

  it('a tail that waits in the queue past its deadline leaves it unsent, and holds no slot', async () => {
    const { socket, connection } = connect({ fileAnswerMs: 20 });
    const held = Array.from({ length: MAX_TAILS }, () => connection.tail(wire()).catch(() => {}));
    const waiting = connection.tail(wire({ path: `${FILE}.w` }));
    await expect(waiting).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    for (let id = 1; id <= MAX_TAILS; id += 1) socket.feed({ t: 'res', id, ok: true, value: facts({ end: 0 }) });
    await Promise.all(held);
    expect(socket.sentRequests().filter((frame) => frame.path === `${FILE}.w`)).toEqual([]);
    expect(connection.tailsInFlight).toBe(0);
  });
});

// --- the runner's own bound ---------------------------------------------------------------------------------------

let pairSeq = 0;
const socketPair = async (): Promise<{ serverEnd: net.Socket; runnerEnd: net.Socket }> => {
  pairSeq += 1;
  const where = `\0pmux-s5c4-pair-${process.pid}-${pairSeq}`;
  const listener = net.createServer();
  const accepted = new Promise<net.Socket>((resolve) => listener.once('connection', resolve));
  await new Promise<void>((resolve) => listener.listen(where, resolve));
  const runnerEnd = net.createConnection(where);
  const serverEnd = await accepted;
  cleanups.push(() => {
    serverEnd.destroy();
    runnerEnd.destroy();
    listener.close();
  });
  return { serverEnd, runnerEnd };
};

const tailFrame = (id: number, request: Partial<TTailRequest> = {}) => encodeFrame({ t: 'req', id, ...wire(request) });

/** The frames a fake server reads from a runner until `until` holds. */
const readFrames = (socket: net.Socket, until: (frames: Record<string, unknown>[]) => boolean): Promise<Record<string, unknown>[]> =>
  new Promise((resolve) => {
    const reader = new FrameReader();
    const frames: Record<string, unknown>[] = [];
    socket.on('data', (chunk: Buffer) => {
      frames.push(...reader.push(chunk));
      if (until(frames)) resolve(frames);
    });
  });

describe.skipIf(process.platform !== 'linux')('the runner reads a tail on its own side', () => {
  it(`a server that sends a tail past ${MAX_TAILS} at once is dropped by the runner`, async () => {
    const pair = await socketPair();
    const logs: TLogLine[] = [];
    const stuck: IAgentSide = { ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, tail: () => new Promise(() => {}) } };
    const done = runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side: stuck });
    for (let id = 1; id <= MAX_TAILS; id += 1) pair.serverEnd.write(tailFrame(id));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(logs).toEqual([]);
    pair.serverEnd.write(tailFrame(MAX_TAILS + 1));
    await done;
    expect(logs).toEqual([['runner-protocol-error', { reason: `more than ${MAX_TAILS} tails in flight` }]]);
  });

  it(`the process reads at most ${MAX_PROCESS_TAILS} tails across its sessions: one more is refused, never the connection (#172 F4)`, async () => {
    // Each read hangs until the test ends it: a session that ends keeps its reads, and their buffers, in the process.
    const reads: Array<() => void> = [];
    const answered: IAgentTail = { data: Buffer.alloc(0), offset: 0, end: 0, size: 0, mtimeMs: 5, pin: { dev: '1', ino: '2', birth: '0' } };
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: { ...LOCAL_AGENT_SIDE.files, tail: () => new Promise<IAgentTail>((resolve) => reads.push(() => resolve(answered))) },
    };
    const tailBudget = { held: 0 };
    const logs: TLogLine[] = [];
    // The process's lanes, shared by its sessions; the mount bound is lifted to the tails row: this test is of the row.
    const lanes = new FsLanes({ budgets: RUNNER_THREAD_BUDGETS, laneMax: MAX_PROCESS_TAILS, stuckMs: 600_000 });
    const session = async () => {
      const pair = await socketPair();
      const done = runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side, tailBudget, lanes });
      return { pair, done };
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
    // two sessions hold MAX_TAILS each; the first one ends with its reads still running
    const first = await session();
    const second = await session();
    for (let id = 1; id <= MAX_TAILS; id += 1) {
      first.pair.serverEnd.write(tailFrame(id));
      second.pair.serverEnd.write(tailFrame(id));
    }
    await settle();
    expect(tailBudget.held).toBe(MAX_PROCESS_TAILS);
    first.pair.serverEnd.destroy();
    await first.done;
    expect(tailBudget.held).toBe(MAX_PROCESS_TAILS);
    // a third session: its tail is refused with its code, and the session stays
    const third = await session();
    const refused = readFrames(third.pair.serverEnd, (seen) => seen.some((frame) => frame.t === 'res'));
    third.pair.serverEnd.write(tailFrame(1));
    expect((await refused).find((frame) => frame.t === 'res')).toEqual({
      t: 'res', id: 1, ok: false, err: { message: `the runner reads ${MAX_PROCESS_TAILS} tails now`, code: AGENT_TAIL_BUDGET_FULL },
    });
    expect(logs.filter(([event]) => event === 'runner-tail-refused')).toEqual([
      ['runner-tail-refused', { id: 1, held: MAX_PROCESS_TAILS, max: MAX_PROCESS_TAILS }],
    ]);
    expect(tailBudget.held).toBe(MAX_PROCESS_TAILS);
    // a read of the ended session ends: its place is free, and the third session's next tail runs
    reads[0]();
    await settle();
    expect(tailBudget.held).toBe(MAX_PROCESS_TAILS - 1);
    const read = readFrames(third.pair.serverEnd, (seen) => seen.some((frame) => frame.t === 'res' && frame.id === 2));
    third.pair.serverEnd.write(tailFrame(2));
    await settle();
    expect(tailBudget.held).toBe(MAX_PROCESS_TAILS);
    reads.at(-1)?.();
    expect((await read).find((frame) => frame.t === 'res' && frame.id === 2)).toMatchObject({ ok: true });
    expect(logs.filter(([event]) => event === 'runner-protocol-error')).toEqual([]);
    for (const end of reads) end();
    await settle();
    expect(tailBudget.held).toBe(0);
  });

  it('an answered tail frees its slot at the runner; the bytes go in 64 KiB frames, then the facts', async () => {
    const pair = await socketPair();
    const data = Buffer.alloc(AGENT_TAIL_MAX_BYTES, 7);
    const answered: IAgentTail = { data, offset: 0, end: data.length, size: data.length, mtimeMs: 5, pin: { dev: '1', ino: '2', birth: '3' } };
    const side: IAgentSide = { ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, tail: async () => answered } };
    const logs: TLogLine[] = [];
    void runRunnerSession(pair.runnerEnd, { log: (event, fields) => logs.push([event, fields]), side });
    const count = 3 * MAX_TAILS;
    const frames = readFrames(pair.serverEnd, (seen) => seen.filter((frame) => frame.t === 'res').length === count);
    // never more than MAX_TAILS at once: each next tail goes after an answer
    let sent = 0;
    const send = () => { sent += 1; pair.serverEnd.write(tailFrame(sent, { maxBytes: AGENT_TAIL_MAX_BYTES })); };
    for (let i = 0; i < MAX_TAILS; i += 1) send();
    const reader = new FrameReader();
    pair.serverEnd.on('data', (chunk: Buffer) => {
      for (const frame of reader.push(chunk)) if (frame.t === 'res' && sent < count) send();
    });
    const seen = await frames;
    expect(logs).toEqual([]);
    const ofFirst = seen.filter((frame) => frame.id === 1);
    expect(ofFirst.map((frame) => frame.t)).toEqual([...Array(AGENT_TAIL_MAX_BYTES / MAX_CHUNK_BYTES).fill('out'), 'res']);
    expect(ofFirst.at(-1)).toEqual({ t: 'res', id: 1, ok: true, value: { offset: 0, end: data.length, size: data.length, mtimeMs: 5, dev: '1', ino: '2', birth: '3' } });
  });

  it('a refused tail sends no byte, only its code', async () => {
    const pair = await socketPair();
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: { ...LOCAL_AGENT_SIDE.files, tail: () => Promise.reject(Object.assign(new Error('replaced'), { code: AGENT_FILE_REPLACED })) },
    };
    void runRunnerSession(pair.runnerEnd, { log: () => {}, side });
    const frames = readFrames(pair.serverEnd, (seen) => seen.some((frame) => frame.t === 'res'));
    pair.serverEnd.write(tailFrame(1));
    expect((await frames).filter((frame) => frame.t !== 'hello' && frame.t !== 'hb'))
      .toEqual([{ t: 'res', id: 1, ok: false, err: { message: 'replaced', code: AGENT_FILE_REPLACED } }]);
  });
});

// --- a real runner: the same answers as the local side ------------------------------------------------------------

const UID = process.getuid?.() ?? 0;
let serverSeq = 0;

const runnerFiles = async (home?: string): Promise<IAgentFiles> => {
  serverSeq += 1;
  const socketPath = `\0pmux-s5c4-test-${process.pid}-${serverSeq}`;
  const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid: 70_000 + serverSeq, uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS });
  await server.listening;
  cleanups.push(() => server.close());
  const handle = startRunner({ socketPath, log: () => {}, side: LOCAL_AGENT_SIDE, retryMs: 20, env: RUNNER_POOL_ENV, ...(home === undefined ? {} : { home }) });
  cleanups.push(() => handle.stop());
  const until = Date.now() + 5_000;
  while (server.side.live === null) {
    if (Date.now() > until) throw new Error('no runner');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return server.side.files;
};

const LOCAL = LOCAL_AGENT_SIDE.files;
const outcome = (call: Promise<IAgentTail>): Promise<unknown> =>
  call.then((tail) => ({ ...tail, data: tail.data.toString('base64') }), (error: NodeJS.ErrnoException) => ({ code: error.code ?? error.constructor.name }));

describe.skipIf(process.platform !== 'linux')('agent tails through a real runner answer as the local side does', () => {
  let dir: string;
  let root: string;
  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-s5c4-')));
    root = path.join(dir, 'root');
    await fsp.mkdir(root);
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  });

  it('reads, refusals and pins: each answer equals the local side\'s', async () => {
    const files = await runnerFiles();
    const file = path.join(root, 'p', 's.jsonl');
    await fsp.mkdir(path.dirname(file));
    await fsp.writeFile(file, Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251)));
    await fsp.writeFile(path.join(dir, 'outside.jsonl'), 'secret');
    await fsp.symlink(path.join(dir, 'outside.jsonl'), path.join(root, 'link.jsonl'));
    const st = await fsp.stat(file, { bigint: true });
    // the pin the side gives (filePinOf): a file written in the tick of its birth pins birth '0'
    const pin = filePinOf(st);
    const rule = { root };
    const cases: Array<[string, IAgentTailRequest]> = [
      [file, { offset: 0, maxBytes: 100, rule }],
      [file, { offset: 1_000, maxBytes: AGENT_TAIL_MAX_BYTES, rule }],
      [file, { offset: 'end', maxBytes: 4_096, rule }],
      [file, { offset: 'end', maxBytes: AGENT_TAIL_MAX_BYTES, rule }],
      [file, { offset: 0, maxBytes: 0, rule }],
      [file, { offset: 999_999, maxBytes: 10, rule }],
      [file, { offset: 10, maxBytes: 10, rule, expect: pin }],
      [file, { offset: 10, maxBytes: 10, rule, expect: { ...pin, ino: String(BigInt(pin.ino) + BigInt(1)) } }],
      [file, { offset: 10, maxBytes: 10, rule, expect: { ...pin, birth: String(BigInt(pin.birth) + BigInt(1)) } }],
      [file, { offset: 0, maxBytes: 10, rule: { root, rel: ['p', 's.jsonl'] } }],
      [file, { offset: 0, maxBytes: 10, rule: { root, rel: ['p', 'other.jsonl'] } }],
      [file, { offset: 0, maxBytes: 10, rule: { root, denied: [path.join(root, 'p')] } }],
      [path.join(root, 'link.jsonl'), { offset: 0, maxBytes: 10, rule }],
      [path.join(dir, 'outside.jsonl'), { offset: 0, maxBytes: 10, rule }],
      [path.join(root, 'missing.jsonl'), { offset: 0, maxBytes: 10, rule }],
      [root, { offset: 0, maxBytes: 10, rule: { root: dir } }],
    ];
    for (const [target, request] of cases) {
      const label = `${path.relative(dir, target)} ${JSON.stringify({ ...request, rule: undefined })}`;
      expect(await outcome(files.tail(target, request)), label).toEqual(await outcome(LOCAL.tail(target, request)));
    }
    const codes = await Promise.all(cases.map(([target, request]) => outcome(files.tail(target, request))));
    // the cases reach each outcome: a read, another file, a path outside the rule, a missing file
    expect(codes.map((c) => (c as { code?: string }).code ?? 'read')).toEqual(expect.arrayContaining(['read', AGENT_FILE_REPLACED, PATH_CONFINEMENT_CODE, 'ENOENT']));
  });

  it('a file past Number.MAX_SAFE_INTEGER bytes: one refused call in both modes, and the runner stays (#172 F1)', async () => {
    const files = await runnerFiles();
    const file = path.join(root, 'sparse.jsonl');
    await fsp.writeFile(file, 'sparse');
    const request: IAgentTailRequest = { offset: 0, maxBytes: 0, rule: { root } };
    await withBigintStat(() => ({ size: BigInt(10) * BigInt(2) ** BigInt(50) }), async () => {
      expect(await outcome(files.tail(file, request))).toEqual({ code: 'EOVERFLOW' });
      expect(await outcome(LOCAL.tail(file, request))).toEqual({ code: 'EOVERFLOW' });
    });
    // the same connection reads the next tail
    expect(await outcome(files.tail(file, { ...request, maxBytes: 6 }))).toMatchObject({ data: Buffer.from('sparse').toString('base64') });
  });

  it('tails that hang past two reconnects still count: the third session refuses one more and keeps its connection (#172 F4)', async () => {
    const hung: Array<() => void> = [];
    const answered: IAgentTail = { data: Buffer.alloc(0), offset: 0, end: 0, size: 0, mtimeMs: 5, pin: { dev: '1', ino: '2', birth: '0' } };
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: { ...LOCAL_AGENT_SIDE.files, tail: () => new Promise<IAgentTail>((resolve) => hung.push(() => resolve(answered))) },
    };
    serverSeq += 1;
    const socketPath = `\0pmux-s5c4-reconnect-${process.pid}-${serverSeq}`;
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid: 80_000 + serverSeq, uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    const runnerLogs: TLogLine[] = [];
    // The mount bound is lifted to the tails row: this test is of the row across sessions.
    const lanes = new FsLanes({ budgets: RUNNER_THREAD_BUDGETS, laneMax: MAX_PROCESS_TAILS, stuckMs: 600_000 });
    const handle = startRunner({ socketPath, log: (event, fields) => runnerLogs.push([event, fields]), side, retryMs: 20, env: RUNNER_POOL_ENV, lanes });
    cleanups.push(() => handle.stop());
    const request: IAgentTailRequest = { offset: 0, maxBytes: 0, rule: { root } };
    const file = path.join(root, 'h.jsonl');
    // two sessions: each sends MAX_TAILS tails that hang at the side, then ends with them still running
    let previous: unknown = null;
    for (let session = 1; session <= 2; session += 1) {
      await waitFor(() => server.side.live !== null && server.side.live !== previous);
      const live = server.side.live!;
      const hanging = Array.from({ length: MAX_TAILS }, () => outcome(server.side.files.tail(file, request)));
      await waitFor(() => hung.length === session * MAX_TAILS);
      live.close('test: the connection ends while the tails run');
      expect(await Promise.all(hanging)).toEqual(Array(MAX_TAILS).fill({ code: 'ERUNNERLOST' }));
      previous = live;
    }
    await waitFor(() => server.side.live !== null && server.side.live !== previous);
    const third = server.side.live!;
    expect(await outcome(server.side.files.tail(file, request))).toEqual({ code: AGENT_TAIL_BUDGET_FULL });
    expect(runnerLogs.find(([event]) => event === 'runner-tail-refused')?.[1]).toMatchObject({ held: MAX_PROCESS_TAILS });
    expect(server.side.live).toBe(third);
    // a hung read ends: its place is free, and the next tail runs
    hung[0]();
    const next = outcome(server.side.files.tail(file, request));
    await waitFor(() => hung.length === 2 * MAX_TAILS + 1);
    hung.at(-1)!();
    expect(await next).toMatchObject({ size: 0, pin: answered.pin });
    expect(server.side.live).toBe(third);
    for (const release of hung) release();
  }, 30_000);

  it('a runner started with a pool of 4 serves by the scaled rows (1 file call, 1 tail), not the table (later_runner_hung_fs)', async () => {
    const hungTails: Array<() => void> = [];
    const hungStats: Array<() => void> = [];
    const answered: IAgentTail = { data: Buffer.alloc(0), offset: 0, end: 0, size: 0, mtimeMs: 5, pin: { dev: '1', ino: '2', birth: '0' } };
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      files: {
        ...LOCAL_AGENT_SIDE.files,
        tail: () => new Promise<IAgentTail>((resolve) => hungTails.push(() => resolve(answered))),
        stat: () => new Promise((resolve) => hungStats.push(() => resolve({ kind: 'file', size: 0, mtimeMs: 0, mode: 0o644 } as never))),
      },
    };
    serverSeq += 1;
    const socketPath = `\0pmux-hungfs-small-${process.pid}-${serverSeq}`;
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid: 80_000 + serverSeq, uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    const runnerLogs: TLogLine[] = [];
    const handle = startRunner({ socketPath, log: (event, fields) => runnerLogs.push([event, fields]), side, retryMs: 20, env: {} });
    cleanups.push(() => handle.stop());
    await waitFor(() => server.side.live !== null);
    expect(runnerLogs.filter(([event]) => event === 'runner-threadpool-small')).toEqual([
      // the joined rows (later_runner_proc): under the floor every row is 1
      ['runner-threadpool-small', { size: 4, need: 122, budgets: { files: 1, tails: 1, procs: 1, finds: 1 } }],
    ]);
    const request: IAgentTailRequest = { offset: 0, maxBytes: 0, rule: { root } };
    const first = outcome(server.side.files.tail(path.join(root, 'a.jsonl'), request));
    await waitFor(() => hungTails.length === 1);
    // The tail limit is the scaled row: a second tail is refused at once, by the tail budget.
    expect(await outcome(server.side.files.tail(path.join(root, 'b.jsonl'), request))).toEqual({ code: AGENT_TAIL_BUDGET_FULL });
    expect(runnerLogs.find(([event]) => event === 'runner-tail-refused')?.[1]).toMatchObject({ held: 1, max: 1 });
    // The files row is the scaled row: a second stat waits for the first.
    const stats = [server.side.files.stat(path.join(root, 'x')), server.side.files.stat(path.join(root, 'y'))];
    await waitFor(() => hungStats.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(hungStats).toHaveLength(1);
    hungStats[0]();
    await waitFor(() => hungStats.length === 2);
    hungStats[1]();
    expect(await Promise.all(stats)).toEqual([expect.objectContaining({ kind: 'file' }), expect.objectContaining({ kind: 'file' })]);
    hungTails[0]();
    expect(await first).toMatchObject({ size: 0 });
  }, 30_000);

  it('a runner of the old protocol version that redials: its refusal is logged once per pid, then counted (#172 r2)', async () => {
    serverSeq += 1;
    const socketPath = `\0pmux-s5c4-v1-${process.pid}-${serverSeq}`;
    let pid = 91_000;
    const logs: TLogLine[] = [];
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid, uid: UID, gid: 0 }), log: (event, fields) => logs.push([event, fields]), timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    const dialV1 = () => new Promise<void>((resolve) => {
      const client = net.createConnection(socketPath, () => client.write(encodeFrame({ t: 'hello', v: 1 })));
      client.on('data', () => {});
      client.on('error', () => {});
      client.on('close', () => resolve());
    });
    for (let i = 0; i < 4; i += 1) await dialV1();
    const lines = (event: string) => logs.filter(([e]) => e === event);
    expect(lines('runner-dropped')).toEqual([['runner-dropped', {
      pid: 91_000, reason: 'protocol version 1', note: 'logged once for this runner pid; its later version refusals are counted, not logged',
    }]]);
    expect(lines('runner-accepted')).toHaveLength(1);
    expect(server.versionRefusals()).toEqual(new Map([[91_000, 4]]));
    // another runner process is logged once too
    pid = 91_001;
    await dialV1();
    await dialV1();
    expect(lines('runner-dropped').map(([, f]) => f.pid)).toEqual([91_000, 91_001]);
    expect(lines('runner-accepted')).toHaveLength(2);
    expect(server.versionRefusals()).toEqual(new Map([[91_000, 4], [91_001, 2]]));
    expect(server.side.live).toBeNull();
    // a runner of this version on a refused pid (pid reuse, or the same process upgraded): at ready, the pid leaves the
    // count and its accept line is logged (#172 r3 (d))
    pid = 91_000;
    const client = net.createConnection(socketPath, () => client.write(encodeFrame({ t: 'hello', v: PROTOCOL_VERSION })));
    client.on('data', () => {});
    client.on('error', () => {});
    cleanups.push(() => client.destroy());
    await waitFor(() => server.side.live !== null);
    expect(server.versionRefusals()).toEqual(new Map([[91_001, 2]]));
    expect(lines('runner-accepted').at(-1)).toEqual(['runner-accepted', {
      pid: 91_000, uid: UID, note: 'ready after earlier version refusals of this pid',
    }]);
    expect(lines('runner-accepted')).toHaveLength(3);
    // a later v1 hello from that pid is logged once again
    client.destroy();
    await waitFor(() => server.side.live === null);
    await dialV1();
    expect(lines('runner-dropped').map(([, f]) => f.pid)).toEqual([91_000, 91_001, 91_000]);
  });

  it(`the count keeps at most ${MAX_VERSION_REFUSED_PIDS} pids: the oldest is forgotten`, async () => {
    serverSeq += 1;
    const socketPath = `\0pmux-s5c4-v1cap-${process.pid}-${serverSeq}`;
    let pid = 92_000;
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid, uid: UID, gid: 0 }), log: () => {}, timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    for (let i = 0; i <= MAX_VERSION_REFUSED_PIDS; i += 1) {
      pid = 92_000 + i;
      await new Promise<void>((resolve) => {
        const client = net.createConnection(socketPath, () => client.write(encodeFrame({ t: 'hello', v: 1 })));
        client.on('error', () => {});
        client.on('close', () => resolve());
      });
    }
    const refused = server.versionRefusals();
    expect(refused.size).toBe(MAX_VERSION_REFUSED_PIDS);
    expect(refused.has(92_000)).toBe(false);
    expect(refused.get(92_000 + MAX_VERSION_REFUSED_PIDS)).toBe(1);
  });

  it('a transcript source over the runner reads a file of many tails whole', async () => {
    const files = await runnerFiles();
    const file = path.join(root, 'long.jsonl');
    const lines = Array.from({ length: 20_000 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(60) }));
    await fsp.writeFile(file, `${lines.join('\n')}\n`);
    const source = transcriptSourceWith(file, { root }, () => files);
    const chunks: Buffer[] = [];
    for await (const chunk of source.chunks()) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString('utf-8')).toBe(`${lines.join('\n')}\n`);
    expect(chunks.length).toBeGreaterThan(2);
  });
});

describe.skipIf(process.platform !== 'linux')('a link read over the runner (S5b2-2d, #180 r2 (1) and (5))', () => {
  let home: string;
  let away: string;
  beforeEach(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-s5b2-home-')));
    away = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-s5b2-away-')));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }), () => fs.rmSync(away, { recursive: true, force: true }));
    await fsp.mkdir(path.join(home, '.claude'));
    await fsp.mkdir(path.join(home, 'dotfiles'));
    await fsp.mkdir(path.join(home, '.purplemux'));
  });

  /** The settings rule of the statusline route, with `linkHome`: the file is ~/.claude/<name>. */
  const settingsRule = (name: string, linkHome: string = home): IAgentReadRule => ({
    root: home, rel: ['.claude', name], home, denied: [path.join(home, '.purplemux')], linkHome,
  });
  const at = (name: string) => path.join(home, '.claude', name);

  it('the runner follows a link to a file in its home, and refuses a link out of it or into the denied folder, as the local side does', async () => {
    const files = await runnerFiles(home);
    await fsp.writeFile(path.join(home, 'dotfiles', 'settings.json'), '{"in":1}');
    await fsp.writeFile(path.join(away, 'settings.json'), '{"out":1}');
    await fsp.writeFile(path.join(home, '.purplemux', 'state.json'), '{"state":1}');
    await fsp.symlink(path.join(home, 'dotfiles', 'settings.json'), at('in.json'));
    await fsp.symlink(path.join(away, 'settings.json'), at('out.json'));
    await fsp.symlink(path.join(home, '.purplemux', 'state.json'), at('state.json'));
    const request = (name: string): IAgentTailRequest => ({ offset: 0, maxBytes: 64, rule: settingsRule(name) });
    const read = await files.tail(at('in.json'), request('in.json'));
    expect(read.data.toString()).toBe('{"in":1}');
    for (const name of ['in.json', 'out.json', 'state.json']) {
      expect(await outcome(files.tail(at(name), request(name))), name).toEqual(await outcome(LOCAL.tail(at(name), request(name))));
    }
    expect(await outcome(files.tail(at('out.json'), request('out.json')))).toEqual({ code: PATH_CONFINEMENT_CODE });
    expect(await outcome(files.tail(at('state.json'), request('state.json')))).toEqual({ code: PATH_CONFINEMENT_CODE });
  });

  it('the runner refuses a rule whose linkHome is not its own home, before any read', async () => {
    const files = await runnerFiles(home);
    await fsp.writeFile(path.join(away, 'settings.json'), '{"out":1}');
    await fsp.symlink(path.join(away, 'settings.json'), at('out.json'));
    const tail = vi.spyOn(LOCAL_AGENT_SIDE.files, 'tail');
    expect(await outcome(files.tail(at('out.json'), { offset: 0, maxBytes: 64, rule: settingsRule('out.json', away) }))).toEqual({ code: 'EINVAL' });
    expect(tail).not.toHaveBeenCalled();
    tail.mockRestore();
    // the same connection reads on; a linkHome that is a link to the runner's home is its home
    await fsp.symlink(home, path.join(away, 'home-link'));
    await fsp.writeFile(path.join(home, 'dotfiles', 's.json'), '{"in":1}');
    await fsp.symlink(path.join(home, 'dotfiles', 's.json'), at('in.json'));
    const read = await files.tail(at('in.json'), { offset: 0, maxBytes: 64, rule: settingsRule('in.json', path.join(away, 'home-link')) });
    expect(read.data.toString()).toBe('{"in":1}');
  });

  it('the mirror: a runner whose home option is a link reads with the real path of that home as linkHome (#180 r2 L)', async () => {
    await fsp.symlink(home, path.join(away, 'home-link'));
    const files = await runnerFiles(path.join(away, 'home-link'));
    await fsp.writeFile(path.join(home, 'dotfiles', 's.json'), '{"in":1}');
    await fsp.symlink(path.join(home, 'dotfiles', 's.json'), at('in.json'));
    const read = await files.tail(at('in.json'), { offset: 0, maxBytes: 64, rule: settingsRule('in.json', home) });
    expect(read.data.toString()).toBe('{"in":1}');
    // a folder beside the home is still no home of this runner
    expect(await outcome(files.tail(at('in.json'), { offset: 0, maxBytes: 64, rule: settingsRule('in.json', away) }))).toEqual({ code: 'EINVAL' });
  });

  it('reads the real paths of its home and of linkHome through its side, never on its own thread (later_spawn_cwd_hung)', async () => {
    const realpath = vi.spyOn(LOCAL_AGENT_SIDE.files, 'realpath');
    const realpathSync = vi.spyOn(fs, 'realpathSync');
    await fsp.symlink(home, path.join(away, 'home-link'));
    const files = await runnerFiles(path.join(away, 'home-link'));
    await fsp.writeFile(path.join(home, 'dotfiles', 's.json'), '{"in":1}');
    await fsp.symlink(path.join(home, 'dotfiles', 's.json'), at('in.json'));
    const read = await files.tail(at('in.json'), { offset: 0, maxBytes: 64, rule: settingsRule('in.json', path.join(away, 'home-link')) });
    expect(read.data.toString()).toBe('{"in":1}');
    expect(realpath.mock.calls.map(([target]) => target)).toEqual(expect.arrayContaining([path.join(away, 'home-link')]));
    expect(realpathSync.mock.calls.filter(([target]) => String(target).startsWith(away))).toEqual([]);
    realpath.mockRestore();
    realpathSync.mockRestore();
  });

  it('a home given in a form that is not normal is made normal before its real path is read', async () => {
    // `x` is not there: the lexical form names the same folder, and the side refuses to read a path that is not normal.
    await fsp.symlink(home, path.join(away, 'home-link-2'));
    const files = await runnerFiles(`${away}/x/../home-link-2`);
    await fsp.writeFile(path.join(home, 'dotfiles', 'n.json'), '{"n":1}');
    await fsp.symlink(path.join(home, 'dotfiles', 'n.json'), at('n.json'));
    const read = await files.tail(at('n.json'), { offset: 0, maxBytes: 64, rule: settingsRule('n.json', home) });
    expect(read.data.toString()).toBe('{"n":1}');
  });

  it('a runner of protocol 3 (the tail with no linkHome) is refused at its hello, before any request', async () => {
    serverSeq += 1;
    const socketPath = `\0pmux-s5b2-v3-${process.pid}-${serverSeq}`;
    const logs: TLogLine[] = [];
    const server = startRunnerServer({ path: socketPath, allowedUid: UID, peercred: () => ({ pid: 93_000, uid: UID, gid: 0 }), log: (event, fields) => logs.push([event, fields]), timings: RUNNER_TIMINGS });
    await server.listening;
    cleanups.push(() => server.close());
    const frames: Buffer[] = [];
    await new Promise<void>((resolve) => {
      const client = net.createConnection(socketPath, () => client.write(encodeFrame({ t: 'hello', v: 3 })));
      client.on('data', (chunk: Buffer) => frames.push(chunk));
      client.on('error', () => {});
      client.on('close', () => resolve());
    });
    expect(logs.find(([event]) => event === 'runner-dropped')?.[1]).toMatchObject({ reason: 'protocol version 3' });
    expect(server.side.live).toBeNull();
    // the server sent the refused runner no request
    expect(Buffer.concat(frames).length).toBe(0);
  });
});
