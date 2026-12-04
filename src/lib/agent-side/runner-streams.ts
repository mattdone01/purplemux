import { StringDecoder } from 'string_decoder';
import { MAX_CHUNK_BYTES, ProtocolError, runnerCodeOf, STREAM_CREDIT_STEP, type IWireError } from '@/lib/agent-side/protocol';
import type { IAgentDisposable, IAgentExecError, IAgentProcess, IAgentPty } from '@/lib/agent-side/types';

// The server's end of a pty or process stream through the runner (service-user mode, S5d; design §R2-D1 F10). The
// runner sends a stream's bytes only within the credit the server gave: one step (256 KiB) at the open, and one more
// step each time the server has passed the bytes on and fewer than one step stay open. A paused stream gets no new
// credit, so the runner stops its reads and tmux holds the output. Bytes past the credit are a protocol error.

export type TStreamKind = 'pty' | 'proc';

/** An error with a `code`, as a caller of the agent side reads it. */
export const streamError = (code: string, message: string): IAgentExecError =>
  Object.assign(new Error(message), { code, killed: false, signal: null }) as IAgentExecError;

/** The exit code a pty reports when its runner is gone, so it never reads as a clean exit. */
export const PTY_LOST_EXIT_CODE = -1;

type TSend = (frame: Record<string, unknown>) => void;

const remove = <T,>(list: T[], item: T): IAgentDisposable => ({
  dispose: () => {
    const at = list.indexOf(item);
    if (at >= 0) list.splice(at, 1);
  },
});

/** One stream: its credit, its listeners, and the frames the runner sends for it. */
export class ServerStream {
  pid: number | undefined = undefined;
  ended = false;
  private granted = STREAM_CREDIT_STEP;
  private received = 0;
  private paused = false;
  private released = false;
  private readonly decoder = new StringDecoder('utf8');
  readonly textListeners: Array<(data: string) => void> = [];
  readonly byteListeners: [Array<(chunk: Buffer) => void>, Array<(chunk: Buffer) => void>] = [[], []];
  readonly ptyExitListeners: Array<(event: { exitCode: number; signal?: number }) => void> = [];
  readonly procExitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  readonly errorListeners: Array<(error: Error) => void> = [];

  constructor(
    readonly s: number,
    readonly kind: TStreamKind,
    private readonly send: TSend,
    private readonly onEnd: (stream: ServerStream) => void = () => {},
  ) {}

  /** The bytes the runner may still send before it waits for credit. */
  get credit(): number {
    return this.granted - this.received;
  }

  onOpened(pid: number): void {
    if (this.pid !== undefined) throw new ProtocolError(`stream ${this.s} opened twice`);
    this.pid = pid;
  }

  onData(fd: 1 | 2, bytes: Buffer): void {
    if (this.kind === 'pty' && fd !== 1) throw new ProtocolError(`stderr on terminal stream ${this.s}`);
    this.received += bytes.length;
    if (this.received > this.granted) throw new ProtocolError(`stream ${this.s} past its credit`);
    if (!this.released) {
      if (this.kind === 'pty') {
        const text = this.decoder.write(bytes);
        if (text) for (const listener of [...this.textListeners]) listener(text);
      } else {
        for (const listener of [...this.byteListeners[fd - 1]]) listener(bytes);
      }
    }
    this.grant();
  }

  onExit(code: number | null, signal: number | NodeJS.Signals | null): void {
    if (this.kind === 'pty') {
      if (code === null || typeof signal === 'string') throw new ProtocolError(`bad exit for terminal stream ${this.s}`);
      this.finishPty(code, signal ?? undefined);
      return;
    }
    if (typeof signal === 'number') throw new ProtocolError(`bad exit for process stream ${this.s}`);
    this.finishProc(code, signal);
  }

  onPerr(err: IWireError): void {
    if (this.kind !== 'proc') throw new ProtocolError(`an error frame for terminal stream ${this.s}`);
    const error = Object.assign(new Error(err.message), err.code === undefined ? {} : { code: err.code }, runnerCodeOf(err));
    for (const listener of [...this.errorListeners]) listener(error);
  }

  /** The runner is gone (or never was): a terminal exits with -1; a process gets the error, then its exit. */
  lost(code: string, message: string): void {
    if (this.ended) return;
    if (this.kind === 'pty') {
      this.finishPty(PTY_LOST_EXIT_CODE, undefined);
      return;
    }
    const error = streamError(code, message);
    for (const listener of [...this.errorListeners]) listener(error);
    this.finishProc(null, null);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.grant();
  }

  /** Stops passing bytes on (process `release`); the credit still counts them. */
  release(): void {
    this.released = true;
    this.frame({ t: 'release' });
  }

  /** Input, in chunks of at most 64 KiB. */
  write(data: string | Buffer): void {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf-8');
    for (let at = 0; at < bytes.length; at += MAX_CHUNK_BYTES) {
      this.frame({ t: 'sin', b64: bytes.subarray(at, at + MAX_CHUNK_BYTES).toString('base64') });
    }
  }

  frame(frame: Record<string, unknown>): void {
    if (!this.ended) this.send({ ...frame, s: this.s });
  }

  private grant(): void {
    if (this.paused || this.ended || this.credit >= STREAM_CREDIT_STEP) return;
    this.granted += STREAM_CREDIT_STEP;
    this.frame({ t: 'credit', n: STREAM_CREDIT_STEP });
  }

  private finishPty(exitCode: number, signal: number | undefined): void {
    this.ended = true;
    this.onEnd(this);
    const rest = this.decoder.end();
    if (rest && !this.released) for (const listener of [...this.textListeners]) listener(rest);
    const event = signal === undefined ? { exitCode } : { exitCode, signal };
    for (const listener of [...this.ptyExitListeners]) listener(event);
  }

  private finishProc(code: number | null, signal: NodeJS.Signals | null): void {
    this.ended = true;
    this.onEnd(this);
    for (const listener of [...this.procExitListeners]) listener(code, signal);
  }
}

/** The terminal a caller holds: node-pty's surface over a runner stream. */
export const ptyOfStream = (stream: ServerStream, checkSize: (cols: number, rows: number) => void, checkSignal: (signal: string) => void): IAgentPty => ({
  get pid() {
    return stream.pid ?? 0;
  },
  onData: (listener) => {
    stream.textListeners.push(listener);
    return remove(stream.textListeners, listener);
  },
  onExit: (listener) => {
    stream.ptyExitListeners.push(listener);
    return remove(stream.ptyExitListeners, listener);
  },
  write: (data) => stream.write(data),
  resize: (cols, rows) => {
    checkSize(cols, rows);
    stream.frame({ t: 'resize', cols, rows });
  },
  pause: () => stream.pause(),
  resume: () => stream.resume(),
  kill: (signal) => {
    if (signal !== undefined) checkSignal(signal);
    stream.frame({ t: 'kill', signal: signal ?? null });
  },
  destroy: () => stream.frame({ t: 'close' }),
});

/** The child process a caller holds, over a runner stream. */
export const processOfStream = (stream: ServerStream, checkSignal: (signal: string) => void): IAgentProcess => ({
  get pid() {
    return stream.pid;
  },
  onStdout: (listener) => {
    stream.byteListeners[0].push(listener);
  },
  onStderr: (listener) => {
    stream.byteListeners[1].push(listener);
  },
  onExit: (listener) => {
    stream.procExitListeners.push(listener);
  },
  onError: (listener) => {
    stream.errorListeners.push(listener);
  },
  write: (data) => stream.write(data),
  end: () => stream.frame({ t: 'end' }),
  signal: (signal) => {
    checkSignal(signal);
    stream.frame({ t: 'kill', signal });
  },
  release: () => stream.release(),
  pause: () => stream.pause(),
  resume: () => stream.resume(),
});
