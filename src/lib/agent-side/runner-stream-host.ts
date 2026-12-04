import { StringDecoder } from 'string_decoder';
import {
  bytesOfBase64,
  MAX_CHUNK_BYTES,
  MAX_STREAMS,
  ProtocolError,
  STREAM_CREDIT_STEP,
  type IWireError,
  type TOpenWire,
  type TStreamWire,
} from '@/lib/agent-side/protocol';
import type { IAgentProcess, IAgentPty, IAgentSide } from '@/lib/agent-side/types';

// The runner's end of the pty and process streams (service-user mode, S5d; design §R2-D1 F10). The runner sends a
// stream's bytes only within the credit the server gave. With no credit left it pauses the pty or the child's pipes,
// so the reads stop and tmux holds the output; bytes already read wait here until credit comes. An exit goes out only
// after the bytes before it.

type TSend = (frame: Record<string, unknown>) => void;

interface IHosted {
  kind: 'pty' | 'proc';
  pty?: IAgentPty;
  proc?: IAgentProcess;
  credit: number;
  pending: Array<{ fd: 1 | 2; bytes: Buffer }>;
  paused: boolean;
  released: boolean;
  /** The exit, held until the pending bytes are out. */
  exit: { code: number | null; signal: number | NodeJS.Signals | null } | null;
  done: boolean;
  /** Terminal input arrives in chunks that may split a character. */
  input: StringDecoder;
}

export class RunnerStreamHost {
  private readonly streams = new Map<number, IHosted>();
  /**
   * The highest stream id opened. The server never reuses an id, so a frame for a lower id that is not open is for a
   * stream that ended while the frame was on its way (credit that crossed the exit): it is ignored. A higher one is a lie.
   */
  private highest = 0;

  constructor(
    private readonly side: IAgentSide,
    private readonly send: TSend,
    private readonly wireErrorOf: (error: unknown) => IWireError,
  ) {}

  get size(): number {
    return this.streams.size;
  }

  /** The credit `s` holds, or null when it is not open (for tests). */
  creditOf(s: number): number | null {
    return this.streams.get(s)?.credit ?? null;
  }

  open(message: TOpenWire): void {
    if (this.streams.has(message.s)) throw new ProtocolError(`stream ${message.s} is already open`);
    if (message.s <= this.highest) throw new ProtocolError(`stream ${message.s} is not a new id`);
    this.highest = message.s;
    if (this.streams.size >= MAX_STREAMS) throw new ProtocolError(`more than ${MAX_STREAMS} streams`);
    const hosted: IHosted = {
      kind: message.kind, credit: STREAM_CREDIT_STEP, pending: [], paused: false, released: false, exit: null, done: false,
      input: new StringDecoder('utf8'),
    };
    this.streams.set(message.s, hosted);
    const command = { file: message.file, args: message.args, cwd: message.cwd, envBase: message.envBase, env: message.env };
    if (message.kind === 'pty') {
      let term: IAgentPty;
      try {
        term = this.side.pty({ ...command, cols: message.cols, rows: message.rows, name: message.name });
      } catch {
        this.ended(message.s, hosted, -1, null);
        return;
      }
      hosted.pty = term;
      this.send({ t: 'opened', s: message.s, pid: term.pid });
      term.onData((data) => this.output(message.s, hosted, 1, Buffer.from(data, 'utf-8')));
      term.onExit(({ exitCode, signal }) => this.ended(message.s, hosted, exitCode, signal ?? null));
      return;
    }
    const child = this.side.process({ ...command, detached: message.detached, stdin: message.stdin });
    hosted.proc = child;
    if (child.pid !== undefined) this.send({ t: 'opened', s: message.s, pid: child.pid });
    child.onStdout((chunk) => this.output(message.s, hosted, 1, chunk));
    child.onStderr((chunk) => this.output(message.s, hosted, 2, chunk));
    child.onError((error) => {
      if (!hosted.done) this.send({ t: 'perr', s: message.s, err: this.wireErrorOf(error) });
    });
    child.onExit((code, signal) => this.ended(message.s, hosted, code, signal));
  }

  frame(message: TStreamWire): void {
    const hosted = this.streams.get(message.s);
    if (!hosted && message.s <= this.highest) return;
    if (!hosted) throw new ProtocolError(`stream ${message.s} is not open`);
    switch (message.t) {
      case 'credit':
        hosted.credit += message.n;
        if (hosted.credit > 2 * STREAM_CREDIT_STEP) throw new ProtocolError(`stream ${message.s} holds too much credit`);
        this.flush(message.s, hosted);
        return;
      case 'sin': {
        const bytes = bytesOfBase64(message.b64);
        if (hosted.pty) {
          const text = hosted.input.write(bytes);
          if (text) hosted.pty.write(text);
        }
        else hosted.proc?.write(bytes);
        return;
      }
      case 'resize':
        if (hosted.kind !== 'pty') throw new ProtocolError(`resize for process stream ${message.s}`);
        hosted.pty?.resize(message.cols, message.rows);
        return;
      case 'kill':
        if (hosted.pty) hosted.pty.kill(message.signal ?? undefined);
        else if (message.signal === null) throw new ProtocolError(`kill with no signal for process stream ${message.s}`);
        else hosted.proc?.signal(message.signal);
        return;
      case 'end':
        if (hosted.kind !== 'proc') throw new ProtocolError(`end for terminal stream ${message.s}`);
        hosted.proc?.end();
        return;
      case 'release':
        if (hosted.kind !== 'proc') throw new ProtocolError(`release for terminal stream ${message.s}`);
        hosted.released = true;
        hosted.pending = [];
        hosted.proc?.release();
        this.flush(message.s, hosted);
        return;
      case 'close':
        this.close(message.s, hosted);
        return;
      default:
        throw new ProtocolError('unknown stream frame');
    }
  }

  /** The connection ended: every terminal and child of this session ends with it. */
  closeAll(): void {
    for (const [s, hosted] of [...this.streams]) {
      hosted.pending = [];
      if (hosted.pty) hosted.pty.destroy();
      else hosted.proc?.signal('SIGKILL');
      this.streams.delete(s);
    }
  }

  private close(s: number, hosted: IHosted): void {
    hosted.pending = [];
    if (hosted.pty) hosted.pty.destroy();
    else {
      hosted.proc?.signal('SIGKILL');
      hosted.proc?.release();
    }
    // node-pty does not always report an exit after destroy: the stream ends now, and a later exit is ignored.
    this.ended(s, hosted, hosted.kind === 'pty' ? -1 : null, null);
  }

  private output(s: number, hosted: IHosted, fd: 1 | 2, bytes: Buffer): void {
    if (hosted.done || hosted.released || bytes.length === 0) return;
    hosted.pending.push({ fd, bytes });
    this.flush(s, hosted);
  }

  private ended(s: number, hosted: IHosted, code: number | null, signal: number | NodeJS.Signals | null): void {
    if (hosted.done || hosted.exit) return;
    hosted.exit = { code, signal };
    this.flush(s, hosted);
  }

  /** Sends what the credit allows; pauses the reads at no credit, resumes them when credit comes. */
  private flush(s: number, hosted: IHosted): void {
    if (hosted.done) return;
    while (hosted.credit > 0 && hosted.pending.length > 0) {
      const head = hosted.pending[0];
      const size = Math.min(hosted.credit, MAX_CHUNK_BYTES, head.bytes.length);
      this.send({ t: 'data', s, fd: head.fd, b64: head.bytes.subarray(0, size).toString('base64') });
      hosted.credit -= size;
      if (size === head.bytes.length) hosted.pending.shift();
      else head.bytes = head.bytes.subarray(size);
    }
    if (hosted.pending.length === 0 && hosted.exit) {
      hosted.done = true;
      this.streams.delete(s);
      this.send({ t: 'exit', s, code: hosted.exit.code, signal: hosted.exit.signal });
      return;
    }
    const handle = hosted.pty ?? hosted.proc;
    if (hosted.credit === 0 && !hosted.paused) {
      hosted.paused = true;
      handle?.pause();
    } else if (hosted.credit > 0 && hosted.paused) {
      hosted.paused = false;
      handle?.resume();
    }
  }
}
