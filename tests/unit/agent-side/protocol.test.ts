import { describe, expect, it } from 'vitest';
import {
  checkRunnerMessage,
  checkServerMessage,
  encodeFrame,
  FrameReader,
  jsonDepth,
  MAX_CHUNK_BYTES,
  MAX_ERROR_MESSAGE,
  MAX_EXEC_BUFFER,
  MAX_FRAME_BYTES,
  MAX_FILE_BYTES,
  MAX_FRAME_DEPTH,
  MAX_LIST_CHUNK,
  ProtocolError,
  isWireErrorCode, PROTOCOL_VERSION,
} from '@/lib/agent-side/protocol';
import { AGENT_LIST_MAX_ENTRIES, AGENT_UNKNOWN_CODE } from '@/lib/agent-side/types';

// The runner protocol's frames and shapes (S5c; design §R2-D1 F10): every limit and every shape rule, from both sides.

const nested = (depth: number): unknown => (depth === 0 ? 0 : [nested(depth - 1)]);
const head = (length: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(length, 0);
  return out;
};
const rawFrame = (text: string): Buffer => Buffer.concat([head(Buffer.byteLength(text)), Buffer.from(text)]);

describe('frames', () => {
  it('round-trips, byte by byte and several frames in one chunk', () => {
    const frames = [{ t: 'hb' }, { t: 'hello', v: PROTOCOL_VERSION }, { t: 'res', id: 7, ok: true }].map(encodeFrame);
    const reader = new FrameReader();
    const out: unknown[] = [];
    for (const byte of Buffer.concat(frames)) out.push(...reader.push(Buffer.from([byte])));
    expect(out).toEqual([{ t: 'hb' }, { t: 'hello', v: PROTOCOL_VERSION }, { t: 'res', id: 7, ok: true }]);
    expect(new FrameReader().push(Buffer.concat(frames))).toHaveLength(3);
  });

  it('refuses a length of 0 or over 1 MiB from the head alone, before any body arrives', () => {
    expect(() => new FrameReader().push(head(0))).toThrow(ProtocolError);
    expect(() => new FrameReader().push(head(MAX_FRAME_BYTES + 1))).toThrow(/outside 1\.\.1048576/);
    expect(new FrameReader().push(head(MAX_FRAME_BYTES))).toEqual([]);
  });

  it('a drip of one-byte chunks fills one body buffer, allocated when the head is in (review r1 F5)', () => {
    const frame = encodeFrame({ t: 'x', pad: 'a'.repeat(100_000) });
    const reader = new FrameReader();
    const inner = reader as unknown as { body: Buffer | null };
    for (let at = 0; at < 4; at += 1) reader.push(frame.subarray(at, at + 1));
    const body = inner.body;
    expect(body?.length).toBe(frame.length - 4);
    for (let at = 4; at < 1000; at += 1) expect(reader.push(frame.subarray(at, at + 1))).toEqual([]);
    expect(inner.body).toBe(body);
    expect(reader.push(frame.subarray(1000))).toEqual([{ t: 'x', pad: 'a'.repeat(100_000) }]);
    expect(inner.body).toBeNull();
  });

  it('takes a frame of exactly 1 MiB, and encodes no larger one', () => {
    const text = JSON.stringify({ t: 'x', pad: '' });
    const pad = 'a'.repeat(MAX_FRAME_BYTES - Buffer.byteLength(text));
    const frame = encodeFrame({ t: 'x', pad });
    expect(frame.length).toBe(4 + MAX_FRAME_BYTES);
    expect(new FrameReader().push(frame)).toHaveLength(1);
    expect(() => encodeFrame({ t: 'x', pad: `${pad}a` })).toThrow(/over 1048576/);
  });

  it('nesting: 32 is taken, 33 is refused before the parser sees it, on both sides', () => {
    const ok = { t: 'x', v: nested(MAX_FRAME_DEPTH - 1) };
    const deep = { t: 'x', v: nested(MAX_FRAME_DEPTH) };
    expect(jsonDepth(JSON.stringify(ok))).toBe(32);
    expect(new FrameReader().push(encodeFrame(ok))).toHaveLength(1);
    expect(() => encodeFrame(deep)).toThrow(/deeper than 32/);
    expect(() => new FrameReader().push(rawFrame(JSON.stringify(deep)))).toThrow(/deeper than 32/);
    // A deep text that would overflow the parser is refused by the count.
    expect(() => new FrameReader().push(rawFrame(`{"a":${'['.repeat(100_000)}${']'.repeat(100_000)}}`))).toThrow(/deeper/);
  });

  it('does not count brackets inside strings, escaped quotes included', () => {
    expect(jsonDepth(JSON.stringify({ s: '[[[[{{{{' }))).toBe(1);
    expect(jsonDepth(JSON.stringify({ s: 'a\\"[[[', t: ['"]]]'] }))).toBe(2);
  });

  it('refuses text that is not UTF-8, not JSON, or not an object', () => {
    expect(() => new FrameReader().push(Buffer.concat([head(2), Buffer.from([0xc3, 0x28])]))).toThrow(/not UTF-8/);
    expect(() => new FrameReader().push(rawFrame('{"t":'))).toThrow(/not JSON/);
    for (const text of ['[]', '1', '"s"', 'null']) expect(() => new FrameReader().push(rawFrame(text))).toThrow(/not an object/);
  });
});

const exec = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  t: 'req', id: 1, op: 'exec', file: 'git', args: ['status'], timeoutMs: 1000, maxBuffer: 1024, encoding: 'utf-8', ...extra,
});

describe('the server\'s frames, as the runner checks them', () => {
  it('takes a heartbeat, an exec with every optional part, and a signal', () => {
    expect(checkServerMessage({ t: 'hb' })).toEqual({ t: 'hb' });
    expect(checkServerMessage(exec({ cwd: '~', envBase: { only: ['PATH'] }, env: { A: '1', B: null }, inputB64: 'aGk=' }))).toMatchObject({ op: 'exec' });
    expect(checkServerMessage(exec({ cwd: '/srv/repo', envBase: 'shell', input: 'x' }))).toMatchObject({ op: 'exec' });
    expect(checkServerMessage({ t: 'req', id: 2, op: 'signal', pid: 4242, signal: 'SIGKILL', group: true })).toMatchObject({ op: 'signal' });
  });

  it.each([
    ['an extra key', exec({ shell: true })],
    ['a missing key', (() => { const m = exec(); delete m.encoding; return m; })()],
    ['id 0', exec({ id: 0 })],
    ['a fractional id', exec({ id: 1.5 })],
    ['an empty file', exec({ file: '' })],
    ['NUL in an argument', exec({ args: ['a\0b'] })],
    ['an argument that is not a string', exec({ args: [1] })],
    ['a relative cwd', exec({ cwd: 'repo' })],
    ['a cwd with ..', exec({ cwd: '/srv/../etc' })],
    ['an env name with =', exec({ env: { 'A=B': '1' } })],
    ['an env value that is a number', exec({ env: { A: 1 } })],
    ['an envBase that is not known', exec({ envBase: 'all' })],
    ['an envBase.only with a number', exec({ envBase: { only: [1] } })],
    ['two inputs', exec({ input: 'a', inputB64: 'YQ==' })],
    ['input base64 that is not canonical', exec({ inputB64: 'YR==' })],
    ['a zero timeout', exec({ timeoutMs: 0 })],
    ['a timeout over one hour', exec({ timeoutMs: 3_600_001 })],
    ['a maxBuffer over 64 MiB', exec({ maxBuffer: MAX_EXEC_BUFFER + 1 })],
    ['an encoding that is not known', exec({ encoding: 'latin1' })],
    ['an unknown op', { t: 'req', id: 1, op: 'spawn' }],
    ['an unknown frame type', { t: 'res', id: 1, ok: true }],
    ['a heartbeat with a key', { t: 'hb', x: 1 }],
  ])('refuses %s', (_name, message) => {
    expect(() => checkServerMessage(message as Record<string, unknown>)).toThrow(ProtocolError);
  });

  it.each([0, 1, -1, -4242, 2.5])('refuses a signal to pid %s', (pid) => {
    expect(() => checkServerMessage({ t: 'req', id: 2, op: 'signal', pid, signal: 'SIGTERM', group: false })).toThrow(/bad pid/);
  });

  it('refuses an unknown signal name and a group that is not a boolean', () => {
    expect(() => checkServerMessage({ t: 'req', id: 2, op: 'signal', pid: 9, signal: 'SIGNOPE', group: false })).toThrow(/bad signal/);
    expect(() => checkServerMessage({ t: 'req', id: 2, op: 'signal', pid: 9, signal: 'SIGTERM', group: 1 })).toThrow(/bad group/);
    expect(() => checkServerMessage({ t: 'req', id: 2, op: 'signal', pid: 9, signal: 'constructor', group: false })).toThrow(/bad signal/);
  });

  it('a signal request takes only the closed set: SIGTERM, SIGKILL, SIGCONT (#140/#141 ruling)', () => {
    for (const signal of ['SIGTERM', 'SIGKILL', 'SIGCONT']) {
      expect(checkServerMessage({ t: 'req', id: 2, op: 'signal', pid: 9, signal, group: false })).toMatchObject({ signal });
    }
    for (const signal of ['SIGHUP', 'SIGINT', 'SIGSTOP', 'SIGUSR1', 'SIGQUIT']) {
      expect(() => checkServerMessage({ t: 'req', id: 2, op: 'signal', pid: 9, signal, group: false })).toThrow(/bad signal/);
    }
  });

  it('a signal the runner reports (an exit) may be any the kernel knows: a pane ended by SIGHUP is not a lie', () => {
    expect(checkRunnerMessage({ t: 'res', id: 3, ok: false, err: { message: 'm', signal: 'SIGHUP' } })).toMatchObject({ ok: false });
  });
});

describe('the runner\'s frames, as the server checks them', () => {
  it('takes a hello, a heartbeat, a chunk of output, and both answers', () => {
    expect(checkRunnerMessage({ t: 'hello', v: PROTOCOL_VERSION })).toEqual({ t: 'hello', v: PROTOCOL_VERSION });
    expect(checkRunnerMessage({ t: 'out', id: 3, fd: 2, b64: 'aGk=' })).toEqual({ t: 'out', id: 3, fd: 2, bytes: Buffer.from('hi') });
    expect(checkRunnerMessage({ t: 'res', id: 3, ok: true })).toEqual({ t: 'res', id: 3, ok: true });
    expect(checkRunnerMessage({ t: 'res', id: 3, ok: false, err: { message: 'm', code: 'ENOENT', signal: 'SIGTERM', killed: true } }))
      .toMatchObject({ ok: false, err: { code: 'ENOENT' } });
    expect(checkRunnerMessage({ t: 'res', id: 3, ok: false, err: { message: 'm', code: 127, signal: null } })).toMatchObject({ ok: false });
  });

  it('takes a chunk of exactly 64 KiB, and refuses a larger or an empty one', () => {
    expect(checkRunnerMessage({ t: 'out', id: 3, fd: 1, b64: Buffer.alloc(MAX_CHUNK_BYTES).toString('base64') })).toMatchObject({ t: 'out' });
    expect(() => checkRunnerMessage({ t: 'out', id: 3, fd: 1, b64: Buffer.alloc(MAX_CHUNK_BYTES + 1).toString('base64') })).toThrow(/chunk of 65537/);
    expect(() => checkRunnerMessage({ t: 'out', id: 3, fd: 1, b64: '' })).toThrow(/chunk of 0/);
  });

  it.each([
    ['a hello of another version', { t: 'hello', v: PROTOCOL_VERSION + 1 }],
    // a runner from before the tail op (#172 F5): the server refuses it at the hello, not at its first tail
    ['a hello of version 1', { t: 'hello', v: 1 }],
    // a runner from before the realpath file call (S5b2-2d part 5)
    ['a hello of version 2', { t: 'hello', v: 2 }],
    ['a hello of version 3 (no linkHome in a tail rule)', { t: 'hello', v: 3 }],
    ['a hello of version 4 (no readlink file call)', { t: 'hello', v: 4 }],
    // a runner from before the proc ops (later_runner_proc): its proc reads would all fail, so the hello refuses it
    ['a hello of version 5 (no proc or procFind op)', { t: 'hello', v: 5 }],
    ['a hello that claims an identity', { t: 'hello', v: PROTOCOL_VERSION, uid: 1000, pid: 1 }],
    ['output on fd 3', { t: 'out', id: 3, fd: 3, b64: 'aGk=' }],
    ['output that is not base64', { t: 'out', id: 3, fd: 1, b64: 'a-b_' }],
    ['an answer with an extra key', { t: 'res', id: 3, ok: true, data: 'x' }],
    ['an answer whose ok is not a boolean', { t: 'res', id: 3, ok: 1 }],
    // A lower-case word such as 'enoent' is a code this server does not know, not a lie (later_wire_code_skew).
    ['an error code in no code shape', { t: 'res', id: 3, ok: false, err: { message: 'm', code: 'enoent/x' } }],
    ['an error code that is a path', { t: 'res', id: 3, ok: false, err: { message: 'm', code: '/etc/passwd' } }],
    ['an error message over 8 KiB', { t: 'res', id: 3, ok: false, err: { message: 'x'.repeat(MAX_ERROR_MESSAGE + 1) } }],
    ['an error with an extra key', { t: 'res', id: 3, ok: false, err: { message: 'm', path: '/etc' } }],
    ['an unknown signal in an error', { t: 'res', id: 3, ok: false, err: { message: 'm', signal: 'SIGNOPE' } }],
    ['an unknown frame type', { t: 'req', id: 3, op: 'exec' }],
    ['a frame with no type', { id: 3 }],
  ])('refuses %s', (_name, message) => {
    expect(() => checkRunnerMessage(message as Record<string, unknown>)).toThrow(ProtocolError);
  });
});

describe('file frames (S5c-2)', () => {
  const req = (fields: Record<string, unknown>) => ({ t: 'req', id: 1, op: 'file', ...fields });
  const VALID: Record<string, Record<string, unknown>> = {
    read: { call: 'read', path: '/a', maxBytes: 10 },
    write: { call: 'write', path: '/a', size: 3, mode: 0o600, atomic: true },
    stat: { call: 'stat', path: '/a', follow: false },
    list: { call: 'list', path: '/' },
    rm: { call: 'rm', path: '/a', recursive: true, force: false, dir: false },
    mkdir: { call: 'mkdir', path: '/a', recursive: true, mode: 0o700 },
    symlink: { call: 'symlink', path: '/a', target: '../relative/is/fine' },
    rename: { call: 'rename', path: '/a', to: '/b' },
    chmod: { call: 'chmod', path: '/a', mode: 0o644 },
    createConfined: { call: 'createConfined', path: '/r/a', size: 0, roots: ['/r'], denied: ['/r/x'], exempt: '/r/x/y', mode: 0o600 },
  };

  it.each(Object.entries(VALID))('takes a %s request with its exact keys', (_call, fields) => {
    expect(checkServerMessage(req(fields))).toMatchObject(fields);
  });

  it.each(Object.keys(VALID))('a %s request with a missing required key or an extra key is refused', (call) => {
    expect(() => checkServerMessage(req({ ...VALID[call], extra: 1 }))).toThrow(ProtocolError);
    const required = Object.keys(VALID[call]).filter((key) => key !== 'call' && key !== 'path'
      && !(call === 'write' && ['mode', 'atomic'].includes(key)) && !(call === 'mkdir' && key === 'mode')
      && !(call === 'createConfined' && ['denied', 'exempt', 'mode'].includes(key)));
    for (const key of required) {
      const { [key]: _dropped, ...rest } = VALID[call];
      expect(() => checkServerMessage(req(rest)), `${call} without ${key}`).toThrow(ProtocolError);
    }
  });

  it.each([
    ['an unknown call', { call: 'unlinkAt', path: '/a' }, 'bad call'],
    ['a call name from the prototype', { call: 'constructor', path: '/a' }, 'bad call'],
    ['a relative path', { ...VALID.list, path: 'a' }, 'bad path'],
    ['a path with ..', { ...VALID.list, path: '/a/../b' }, 'bad path'],
    ['a path that is not normal', { ...VALID.list, path: '/a//b' }, 'bad path'],
    ['a path with NUL', { ...VALID.list, path: '/a\0' }, 'bad path'],
    ['a size past 64 MiB', { ...VALID.write, size: MAX_FILE_BYTES + 1 }, 'bad size'],
    ['a negative size', { ...VALID.write, size: -1 }, 'bad size'],
    ['a maxBytes of 0', { ...VALID.read, maxBytes: 0 }, 'bad maxBytes'],
    ['a mode past 0o7777', { ...VALID.chmod, mode: 0o10000 }, 'bad mode'],
    ['a boolean that is a string', { ...VALID.rm, force: 'yes' }, 'bad force'],
    ['atomic and exclusive', { ...VALID.write, exclusive: true }, 'atomic and exclusive'],
    ['an empty link target', { ...VALID.symlink, target: '' }, 'bad target'],
    ['a link target over 4096', { ...VALID.symlink, target: 'x'.repeat(4097) }, 'bad target'],
    ['a rename target with ..', { ...VALID.rename, to: '/a/..' }, 'bad to'],
    ['no roots', { ...VALID.createConfined, roots: [] }, 'bad roots'],
    ['a relative root', { ...VALID.createConfined, roots: ['r'] }, 'bad roots'],
    ['a relative denied folder', { ...VALID.createConfined, denied: ['x'] }, 'bad denied'],
    ['a relative exempt folder', { ...VALID.createConfined, exempt: 'x' }, 'bad exempt'],
  ])('refuses %s', (_name, fields, reason) => {
    expect(() => checkServerMessage(req(fields))).toThrow(reason);
  });

  it('a win chunk is canonical base64 of 1 to 64 KiB, with its exact keys', () => {
    const b64 = (bytes: number) => Buffer.alloc(bytes, 1).toString('base64');
    expect(checkServerMessage({ t: 'win', id: 1, b64: b64(MAX_CHUNK_BYTES) })).toMatchObject({ t: 'win', id: 1 });
    expect(() => checkServerMessage({ t: 'win', id: 1, b64: b64(MAX_CHUNK_BYTES + 1) })).toThrow(ProtocolError);
    expect(() => checkServerMessage({ t: 'win', id: 1, b64: '' })).toThrow(ProtocolError);
    expect(() => checkServerMessage({ t: 'win', id: 0, b64: b64(1) })).toThrow('bad id');
    expect(() => checkServerMessage({ t: 'win', id: 1, b64: b64(1), size: 1 })).toThrow(ProtocolError);
  });

  it('a list answer: a count up to the cap, then chunks of 1 to 512 entries, each with exact keys', () => {
    expect(checkRunnerMessage({ t: 'ls', id: 1, count: 0 })).toEqual({ t: 'ls', id: 1, count: 0 });
    expect(checkRunnerMessage({ t: 'ls', id: 1, count: AGENT_LIST_MAX_ENTRIES })).toMatchObject({ count: AGENT_LIST_MAX_ENTRIES });
    for (const count of [AGENT_LIST_MAX_ENTRIES + 1, -1, 1.5, '1']) expect(() => checkRunnerMessage({ t: 'ls', id: 1, count })).toThrow('bad list count');
    expect(() => checkRunnerMessage({ t: 'ls', id: 1, count: 1, more: 1 })).toThrow('unknown key more');
    const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `n${i}`, kind: 'file' }));
    expect(checkRunnerMessage({ t: 'ent', id: 1, entries: entries(MAX_LIST_CHUNK) })).toMatchObject({ t: 'ent' });
    for (const bad of [[], entries(MAX_LIST_CHUNK + 1), { a: 1 }]) expect(() => checkRunnerMessage({ t: 'ent', id: 1, entries: bad })).toThrow('bad list chunk');
    expect(() => checkRunnerMessage({ t: 'ent', id: 0, entries: entries(1) })).toThrow('bad id');
  });

  it('a list chunk of 512 entries of the longest names fits one frame, every character escaped', () => {
    const name = '\u0001'.repeat(255);
    const frame = { t: 'ent', id: 1, entries: Array.from({ length: MAX_LIST_CHUNK }, () => ({ name, kind: 'symlink' })) };
    expect(encodeFrame(frame).length).toBeLessThanOrEqual(MAX_FRAME_BYTES + 4);
  });

  it('an answer may carry a value; the error codes are errno names, numbers and the three file codes only', () => {
    expect(checkRunnerMessage({ t: 'res', id: 1, ok: true, value: [{ name: 'a', kind: 'file' }] })).toMatchObject({ ok: true });
    for (const code of ['ENOENT', 'ERR_FS_EISDIR', -2, 'agent-file-too-large', 'agent-list-too-large', 'path-outside-root']) expect(isWireErrorCode(code)).toBe(true);
    for (const code of ['enoent', '../../etc', 'path-outside', 2.5, '', 'constructor']) expect(isWireErrorCode(code)).toBe(false);
    expect(() => checkRunnerMessage({ t: 'res', id: 1, ok: false, err: { message: 'm', code: 'path-outside-root' } })).not.toThrow();
  });

  it('a code this server does not know, in the shape of a code, is a generic error carrying it (later_wire_code_skew)', () => {
    // A newer runner on the same PROTOCOL_VERSION may send a code added after this server was built.
    for (const code of ['agent-new-code', 'path-outside', 'enoent', 'constructor', 'Agent-New', 'a'.repeat(64)]) {
      expect(checkRunnerMessage({ t: 'res', id: 1, ok: false, err: { message: 'm', code } })).toEqual({
        t: 'res', id: 1, ok: false, err: { message: 'm', code: AGENT_UNKNOWN_CODE, runnerCode: code },
      });
      expect(checkRunnerMessage({ t: 'perr', s: 1, err: { message: 'm', code, killed: true } })).toEqual({
        t: 'perr', s: 1, err: { message: 'm', code: AGENT_UNKNOWN_CODE, runnerCode: code, killed: true },
      });
    }
    expect(checkRunnerMessage({ t: 'res', id: 1, ok: false, err: { message: 'm', code: 'ENOENT' } })).toEqual({ t: 'res', id: 1, ok: false, err: { message: 'm', code: 'ENOENT' } });
  });

  it('a code in no code shape is still a lie: a path, empty, too long, a fraction, a leading digit or dash, a control character', () => {
    // No control character, at the end of a code or inside it (a multi-line match would take 'agent-x\n').
    const controls = ['agent-x\n', 'a\u0000b', 'a\u001b[0m', 'ENOENT\n'];
    for (const code of ['../../etc', '/etc/passwd', 'a/b', '', 'X'.repeat(65), 'a'.repeat(65), 2.5, '1abc', '-x', 'a b', 'a.b', true, {}, ...controls]) {
      expect(() => checkRunnerMessage({ t: 'res', id: 1, ok: false, err: { message: 'm', code } }), String(code)).toThrow('bad err.code');
    }
    expect(() => checkRunnerMessage({ t: 'res', id: 1, ok: false, err: { message: 'm', code: 'agent-new-code', signal: 'NOPE' } })).toThrow('bad err.signal');
    expect(() => checkRunnerMessage({ t: 'res', id: 1, ok: false, err: { message: 'm', code: 'agent-new-code', runnerCode: 'x' } })).toThrow('unknown key runnerCode');
  });
});

describe('watch frames (S5c-3)', () => {
  const watch = (extra: Record<string, unknown> = {}) => ({ t: 'req', id: 4, op: 'watch', w: 9, path: '/home/agent/t.jsonl', kind: 'file', ...extra });

  it('takes a watch, a named dir watch and an unwatch with their exact keys', () => {
    expect(checkServerMessage(watch())).toEqual(watch());
    expect(checkServerMessage(watch({ path: '/home/agent', kind: 'dir', name: 't.jsonl' }))).toMatchObject({ name: 't.jsonl' });
    expect(checkServerMessage({ t: 'req', id: 5, op: 'unwatch', w: 9 })).toEqual({ t: 'req', id: 5, op: 'unwatch', w: 9 });
  });

  it.each([
    ['no watch id', { w: undefined }, /missing key w|bad watch id/],
    ['a watch id of 0', { w: 0 }, /bad watch id/],
    ['a relative path', { path: 'home/agent' }, /bad path/],
    ['a path with ..', { path: '/home/agent/../root' }, /bad path/],
    ['a kind that is not file or dir', { kind: 'link' }, /bad kind/],
    ['a name on a file watch', { name: 'x' }, /bad name/],
    ['a name that is two segments', { kind: 'dir', name: 'a/b' }, /bad name/],
    ['a name of ..', { kind: 'dir', name: '..' }, /bad name/],
    ['an extra key', { mode: 1 }, /unknown key mode/],
  ])('refuses a watch with %s', (_name, extra, reason) => {
    const frame: Record<string, unknown> = watch(extra);
    for (const key of Object.keys(frame)) if (frame[key] === undefined) delete frame[key];
    expect(() => checkServerMessage(frame)).toThrow(reason);
  });

  it('refuses an unwatch with an extra key or no watch id', () => {
    expect(() => checkServerMessage({ t: 'req', id: 5, op: 'unwatch', w: 9, path: '/x' })).toThrow(/unknown key path/);
    expect(() => checkServerMessage({ t: 'req', id: 5, op: 'unwatch', w: -1 })).toThrow(/bad watch id/);
  });

  it('takes chg and lost with the watch id only', () => {
    expect(checkRunnerMessage({ t: 'chg', w: 3 })).toEqual({ t: 'chg', w: 3 });
    expect(checkRunnerMessage({ t: 'lost', w: 3 })).toEqual({ t: 'lost', w: 3 });
    expect(() => checkRunnerMessage({ t: 'chg', w: 3, name: 'x' })).toThrow(/unknown key name/);
    expect(() => checkRunnerMessage({ t: 'chg', w: '3' })).toThrow(/bad watch id/);
    expect(() => checkRunnerMessage({ t: 'lost' })).toThrow(/missing key w/);
  });
});
