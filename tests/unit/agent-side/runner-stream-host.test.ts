import { describe, expect, it } from 'vitest';
import { MAX_CHUNK_BYTES, MAX_STREAMS, ProtocolError, STREAM_CREDIT_STEP, type TOpenWire } from '@/lib/agent-side/protocol';
import { RunnerStreamHost } from '@/lib/agent-side/runner-stream-host';
import type { IAgentProcess, IAgentPty, IAgentSide } from '@/lib/agent-side/types';

// The runner's end of the streams (S5d; design §R2-D1 F10), against a fake side: the runner never sends past its
// credit, pauses the reads at no credit, resumes them when credit comes, and sends an exit only after the bytes before it.

const KB = 1024;

class FakePty implements IAgentPty {
  readonly pid = 777;
  paused = false;
  calls: string[] = [];
  written = '';
  data: Array<(data: string) => void> = [];
  exits: Array<(event: { exitCode: number; signal?: number }) => void> = [];
  onData(listener: (data: string) => void) {
    this.data.push(listener);
    return { dispose: () => {} };
  }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
    this.exits.push(listener);
    return { dispose: () => {} };
  }
  write(data: string) {
    this.written += data;
  }
  resize(cols: number, rows: number) {
    this.calls.push(`resize ${cols}x${rows}`);
  }
  pause() {
    this.paused = true;
    this.calls.push('pause');
  }
  resume() {
    this.paused = false;
    this.calls.push('resume');
  }
  kill(signal?: string) {
    this.calls.push(`kill ${signal ?? '-'}`);
  }
  destroy() {
    this.calls.push('destroy');
  }
  emit(text: string) {
    for (const listener of this.data) listener(text);
  }
}

const harness = (opts: { failPty?: boolean } = {}) => {
  const sent: Record<string, unknown>[] = [];
  const ptys: FakePty[] = [];
  const procCalls: string[] = [];
  const side = {
    kind: 'local',
    pty: () => {
      if (opts.failPty) throw new Error('spawn failed');
      const term = new FakePty();
      ptys.push(term);
      return term;
    },
    process: (): IAgentProcess => ({
      pid: 888,
      onStdout: () => {},
      onStderr: () => {},
      onExit: () => {},
      onError: () => {},
      write: () => procCalls.push('write'),
      end: () => procCalls.push('end'),
      signal: (signal) => procCalls.push(`signal ${signal}`),
      release: () => procCalls.push('release'),
      pause: () => procCalls.push('pause'),
      resume: () => procCalls.push('resume'),
    }),
  } as unknown as IAgentSide;
  const host = new RunnerStreamHost(side, (frame) => sent.push(frame), (error) => ({ message: String(error) }));
  return { host, sent, ptys, procCalls };
};

const PTY: TOpenWire = { t: 'open', s: 1, kind: 'pty', file: 'tmux', args: [], cols: 80, rows: 24 };
const PROC: TOpenWire = { t: 'open', s: 2, kind: 'proc', file: 'sh', args: [], detached: true, stdin: 'pipe' };
const dataBytes = (sent: Record<string, unknown>[]): number =>
  sent.filter((m) => m.t === 'data').reduce((sum, m) => sum + Buffer.from(m.b64 as string, 'base64').length, 0);

describe('the runner holds a stream to its credit', () => {
  it('opens with one step: sends 256 KiB of 600, in 64 KiB chunks, then pauses the pty', () => {
    const { host, sent, ptys } = harness();
    host.open(PTY);
    expect(sent[0]).toEqual({ t: 'opened', s: 1, pid: 777 });
    ptys[0].emit('a'.repeat(600 * KB));
    expect(dataBytes(sent)).toBe(STREAM_CREDIT_STEP);
    expect(sent.filter((m) => m.t === 'data').every((m) => Buffer.from(m.b64 as string, 'base64').length <= MAX_CHUNK_BYTES)).toBe(true);
    expect(host.creditOf(1)).toBe(0);
    expect(ptys[0].paused).toBe(true);
  });

  it('credit sends what waits, and resumes the reads only when nothing waits and credit is left', () => {
    const { host, sent, ptys } = harness();
    host.open(PTY);
    ptys[0].emit('a'.repeat(600 * KB));
    host.frame({ t: 'credit', s: 1, n: STREAM_CREDIT_STEP });
    expect(dataBytes(sent)).toBe(2 * STREAM_CREDIT_STEP);
    expect(ptys[0].paused).toBe(true);
    host.frame({ t: 'credit', s: 1, n: STREAM_CREDIT_STEP });
    expect(dataBytes(sent)).toBe(600 * KB);
    expect(ptys[0].calls.filter((c) => c === 'pause' || c === 'resume')).toEqual(['pause', 'resume']);
  });

  it('a chunk never passes the credit left, when the credit is not a whole number of chunks', () => {
    const { host, sent, ptys } = harness();
    host.open(PTY);
    ptys[0].emit('a'.repeat(100 * KB));
    ptys[0].emit('b'.repeat(200 * KB));
    expect(dataBytes(sent)).toBe(STREAM_CREDIT_STEP);
    expect(host.creditOf(1)).toBe(0);
    const sizes = sent.filter((m) => m.t === 'data').map((m) => Buffer.from(m.b64 as string, 'base64').length);
    expect(sizes).toEqual([64 * KB, 36 * KB, 64 * KB, 64 * KB, 28 * KB]);
  });

  it('the exit waits for the bytes before it', () => {
    const { host, sent, ptys } = harness();
    host.open(PTY);
    ptys[0].emit('a'.repeat(300 * KB));
    for (const listener of ptys[0].exits) listener({ exitCode: 0 });
    expect(sent.some((m) => m.t === 'exit')).toBe(false);
    host.frame({ t: 'credit', s: 1, n: STREAM_CREDIT_STEP });
    expect(sent.at(-1)).toEqual({ t: 'exit', s: 1, code: 0, signal: null });
    expect(dataBytes(sent)).toBe(300 * KB);
    expect(host.size).toBe(0);
  });

  it('terminal input split inside a character arrives whole', () => {
    const { host, ptys } = harness();
    host.open(PTY);
    const bytes = Buffer.from('é€', 'utf-8');
    host.frame({ t: 'sin', s: 1, b64: bytes.subarray(0, 1).toString('base64') });
    host.frame({ t: 'sin', s: 1, b64: bytes.subarray(1, 4).toString('base64') });
    host.frame({ t: 'sin', s: 1, b64: bytes.subarray(4).toString('base64') });
    expect(ptys[0].written).toBe('é€');
  });

  it('a pty that does not start ends its stream at once, with no opened line', () => {
    const { host, sent } = harness({ failPty: true });
    host.open(PTY);
    expect(sent).toEqual([{ t: 'exit', s: 1, code: -1, signal: null }]);
  });

  it('close ends the stream now and ignores a later exit; closeAll ends every stream', () => {
    const { host, sent, ptys, procCalls } = harness();
    host.open(PTY);
    host.frame({ t: 'close', s: 1 });
    expect(ptys[0].calls).toContain('destroy');
    for (const listener of ptys[0].exits) listener({ exitCode: 0 });
    expect(sent.filter((m) => m.t === 'exit')).toEqual([{ t: 'exit', s: 1, code: -1, signal: null }]);
    host.open(PROC);
    host.open({ ...PTY, s: 3 });
    host.closeAll();
    expect(ptys[1].calls).toContain('destroy');
    expect(procCalls).toContain('signal SIGKILL');
    expect(host.size).toBe(0);
  });
});

describe('the runner refuses what the server may not send', () => {
  it.each([
    ['a second open of one id', (h: RunnerStreamHost) => { h.open(PTY); h.open(PTY); }, /already open/],
    ['a frame for a stream that was never opened', (h: RunnerStreamHost) => h.frame({ t: 'credit', s: 9, n: STREAM_CREDIT_STEP }), /not open/],
    ['an open that reuses an ended id', (h: RunnerStreamHost) => {
      h.open(PTY);
      h.frame({ t: 'close', s: 1 });
      h.open(PTY);
    }, /not a new id/],
    ['an open with an id below the highest', (h: RunnerStreamHost) => { h.open({ ...PTY, s: 5 }); h.open({ ...PTY, s: 4 }); }, /not a new id/],
    ['credit past two steps', (h: RunnerStreamHost) => {
      h.open(PTY);
      h.frame({ t: 'credit', s: 1, n: STREAM_CREDIT_STEP });
      h.frame({ t: 'credit', s: 1, n: STREAM_CREDIT_STEP });
    }, /too much credit/],
    ['a resize of a process', (h: RunnerStreamHost) => { h.open(PROC); h.frame({ t: 'resize', s: 2, cols: 1, rows: 1 }); }, /resize for process/],
    ['an end for a terminal', (h: RunnerStreamHost) => { h.open(PTY); h.frame({ t: 'end', s: 1 }); }, /end for terminal/],
    ['a kill of a process with no signal', (h: RunnerStreamHost) => { h.open(PROC); h.frame({ t: 'kill', s: 2, signal: null }); }, /no signal/],
  ])('%s', (_name, act, reason) => {
    const { host } = harness();
    expect(() => act(host)).toThrow(ProtocolError);
    const again = harness();
    expect(() => act(again.host)).toThrow(reason);
  });

  it(`opens ${MAX_STREAMS} streams and refuses one more`, () => {
    const { host } = harness();
    for (let s = 1; s <= MAX_STREAMS; s += 1) host.open({ ...PTY, s });
    expect(() => host.open({ ...PTY, s: MAX_STREAMS + 1 })).toThrow(/more than 256 streams/);
  });

  it('credit or a close that crossed the exit on the wire is ignored, not a lie', () => {
    const { host, sent, ptys } = harness();
    host.open(PTY);
    for (const listener of ptys[0].exits) listener({ exitCode: 0 });
    expect(sent.at(-1)).toEqual({ t: 'exit', s: 1, code: 0, signal: null });
    expect(() => host.frame({ t: 'credit', s: 1, n: STREAM_CREDIT_STEP })).not.toThrow();
    expect(() => host.frame({ t: 'close', s: 1 })).not.toThrow();
    expect(sent.filter((m) => m.t === 'exit')).toHaveLength(1);
  });

  it('release drops what waits and stops the bytes of a process', () => {
    const { host, procCalls } = harness();
    host.open(PROC);
    host.frame({ t: 'release', s: 2 });
    expect(procCalls).toContain('release');
  });
});
