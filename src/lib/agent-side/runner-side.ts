import {
  ANSWER_GRACE_MS,
  checkRunnerMessage,
  checkServerMessage,
  DEAD_AFTER_MS,
  encodeFrame,
  FrameReader,
  HEARTBEAT_MS,
  HELLO_WITHIN_MS,
  MAX_IN_FLIGHT,
  ProtocolError,
  SIGNAL_ANSWER_MS,
  type IWireError,
  type TRunnerMessage,
} from '@/lib/agent-side/protocol';
import type {
  IAgentExecError,
  IAgentExecRequest,
  IAgentExecResult,
  IAgentProcess,
  IAgentPty,
  IAgentSide,
  IAgentSignalRequest,
} from '@/lib/agent-side/types';

// The server's end of the runner (service-user mode, S5c; design §R2-D1). A RunnerConnection speaks the protocol on
// one accepted socket; the RunnerAgentSide is the IAgentSide the server uses, and sends each call to the live
// connection. With no runner connected every call rejects: the server never falls back to running a command itself.

/** A log line of the runner gate or a connection: an event name and its fields. */
export type TRunnerLog = (event: string, fields: Record<string, unknown>) => void;

/** The part of a net.Socket a connection uses. */
export interface IRunnerSocket {
  write(data: Buffer): boolean;
  destroy(): void;
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface IRunnerTimings {
  heartbeatMs: number;
  deadAfterMs: number;
  helloWithinMs: number;
  answerGraceMs: number;
  signalAnswerMs: number;
}

export const RUNNER_TIMINGS: IRunnerTimings = {
  heartbeatMs: HEARTBEAT_MS,
  deadAfterMs: DEAD_AFTER_MS,
  helloWithinMs: HELLO_WITHIN_MS,
  answerGraceMs: ANSWER_GRACE_MS,
  signalAnswerMs: SIGNAL_ANSWER_MS,
};

/** The most calls that wait for a free slot, past the 64 in flight; one more is refused (EAGAIN). */
export const MAX_QUEUED = 4096;

/** An error with a `code`, as the callers of exec and signal read it. */
const codedError = (code: string, message: string): IAgentExecError =>
  Object.assign(new Error(message), { code, killed: false, signal: null }) as IAgentExecError;

interface IPending {
  kind: 'exec' | 'signal';
  resolve: (value: IAgentExecResult | undefined) => void;
  reject: (error: IAgentExecError) => void;
  out: [Buffer[], Buffer[]];
  sizes: [number, number];
  /** The most bytes of stdout, and of stderr, the runner may send: maxBuffer, times 3 for text (UTF-16 to UTF-8). */
  limit: number;
  encoding: 'utf-8' | 'buffer';
  timer: NodeJS.Timeout;
}

interface IQueued {
  frame: Record<string, unknown>;
  pending: Omit<IPending, 'timer'>;
  deadlineMs: number;
}

export class RunnerConnection {
  readonly pid: number;
  private readonly reader = new FrameReader();
  private readonly pending = new Map<number, IPending>();
  private readonly queue: IQueued[] = [];
  private nextId = 1;
  private ready = false;
  private closed = false;
  private lastHeardAt: number;
  private readonly readyListeners: Array<() => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly socket: IRunnerSocket,
    pid: number,
    private readonly log: TRunnerLog,
    private readonly timings: IRunnerTimings = RUNNER_TIMINGS,
  ) {
    this.pid = pid;
    this.lastHeardAt = Date.now();
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', (error) => this.drop(`socket error: ${error.message}`));
    socket.on('close', () => this.drop('closed'));
    const hello = setTimeout(() => {
      if (!this.ready) this.drop('no hello');
    }, timings.helloWithinMs);
    const beat = setInterval(() => {
      if (Date.now() - this.lastHeardAt >= timings.deadAfterMs) this.drop('silent');
      else this.send({ t: 'hb' });
    }, timings.heartbeatMs);
    this.timers.push(hello, beat);
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  get inFlight(): number {
    return this.pending.size;
  }

  onReady(listener: () => void): void {
    this.readyListeners.push(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  exec(request: IAgentExecRequest): Promise<IAgentExecResult> {
    const encoding = request.encoding === 'buffer' ? 'buffer' : 'utf-8';
    const input = request.input === undefined ? {} : Buffer.isBuffer(request.input)
      ? { inputB64: request.input.toString('base64') }
      : { input: request.input };
    const frame: Record<string, unknown> = {
      t: 'req',
      op: 'exec',
      file: request.file,
      args: [...request.args],
      ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
      ...(request.envBase === undefined ? {} : { envBase: request.envBase }),
      ...(request.env === undefined ? {} : { env: request.env }),
      ...input,
      timeoutMs: request.timeoutMs,
      maxBuffer: request.maxBuffer,
      encoding,
    };
    const limit = encoding === 'buffer' ? request.maxBuffer : request.maxBuffer * 3;
    return this.submit(frame, { kind: 'exec', limit, encoding }, request.timeoutMs + this.timings.answerGraceMs) as Promise<IAgentExecResult>;
  }

  signal(request: IAgentSignalRequest): Promise<void> {
    const frame = { t: 'req', op: 'signal', pid: request.pid, signal: request.signal, group: request.group ?? false };
    return this.submit(frame, { kind: 'signal', limit: 0, encoding: 'buffer' }, this.timings.signalAnswerMs) as Promise<void>;
  }

  /** Ends the connection; every open and waiting call rejects (ERUNNERLOST). */
  close(reason: string): void {
    this.drop(reason);
  }

  private submit(
    frame: Record<string, unknown>,
    shape: Pick<IPending, 'kind' | 'limit' | 'encoding'>,
    deadlineMs: number,
  ): Promise<IAgentExecResult | undefined> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(codedError('ERUNNERLOST', 'the runner connection is closed'));
        return;
      }
      // The runner checks every request with the same rule; a request it would refuse is refused here, to the caller,
      // instead of dropping the connection.
      try {
        checkServerMessage({ ...frame, id: 1 });
        encodeFrame({ ...frame, id: Number.MAX_SAFE_INTEGER });
      } catch (error) {
        reject(codedError(/frame of/.test((error as Error).message) ? 'E2BIG' : 'EINVAL', `runner request refused: ${(error as Error).message}`));
        return;
      }
      const pending = { ...shape, resolve, reject, out: [[], []] as [Buffer[], Buffer[]], sizes: [0, 0] as [number, number] };
      if (this.ready && this.pending.size < MAX_IN_FLIGHT) {
        this.start(frame, pending, deadlineMs);
        return;
      }
      if (this.queue.length >= MAX_QUEUED) {
        reject(codedError('EAGAIN', `the runner has ${MAX_QUEUED} calls waiting`));
        return;
      }
      this.queue.push({ frame, pending, deadlineMs });
    });
  }

  private start(frame: Record<string, unknown>, pending: Omit<IPending, 'timer'>, deadlineMs: number): void {
    const id = this.nextId;
    this.nextId += 1;
    const timer = setTimeout(() => this.drop(`no answer to request ${id}`), deadlineMs);
    this.pending.set(id, { ...pending, timer });
    this.send({ ...frame, id });
  }

  private startQueued(): void {
    while (this.ready && !this.closed && this.pending.size < MAX_IN_FLIGHT && this.queue.length > 0) {
      const next = this.queue.shift()!;
      this.start(next.frame, next.pending, next.deadlineMs);
    }
  }

  private send(message: object): void {
    if (this.closed) return;
    this.socket.write(encodeFrame(message));
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.lastHeardAt = Date.now();
    try {
      for (const frame of this.reader.push(chunk)) {
        this.onMessage(checkRunnerMessage(frame));
        if (this.closed) return;
      }
    } catch (error) {
      this.drop(error instanceof ProtocolError ? error.message : `bad frame: ${(error as Error).message}`);
    }
  }

  private onMessage(message: TRunnerMessage): void {
    if (message.t === 'hello') {
      if (this.ready) throw new ProtocolError('a second hello');
      this.ready = true;
      for (const listener of this.readyListeners) listener();
      this.startQueued();
      return;
    }
    if (!this.ready) throw new ProtocolError('a frame before the hello');
    if (message.t === 'hb') return;
    const pending = this.pending.get(message.id);
    if (!pending) throw new ProtocolError(`id ${message.id} is not an open request`);
    if (message.t === 'out') {
      if (pending.kind !== 'exec') throw new ProtocolError(`output for signal request ${message.id}`);
      const index = message.fd - 1;
      pending.sizes[index] += message.bytes.length;
      if (pending.sizes[index] > pending.limit) throw new ProtocolError(`output past maxBuffer for request ${message.id}`);
      pending.out[index].push(message.bytes);
      return;
    }
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    const decode = (index: 0 | 1): string | Buffer => {
      const bytes = Buffer.concat(pending.out[index]);
      return pending.encoding === 'buffer' ? bytes : bytes.toString('utf-8');
    };
    if (message.ok) {
      pending.resolve(pending.kind === 'exec' ? { stdout: decode(0), stderr: decode(1) } : undefined);
    } else {
      pending.reject(errorOf(message.err, pending.kind === 'exec' ? { stdout: decode(0), stderr: decode(1) } : {}));
    }
    this.startQueued();
  }

  private drop(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    if (reason !== 'closed') this.log('runner-dropped', { pid: this.pid, reason });
    else this.log('runner-closed', { pid: this.pid });
    this.socket.destroy();
    const lost = () => codedError('ERUNNERLOST', `the runner connection ended: ${reason}`);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(lost());
    }
    this.pending.clear();
    for (const queued of this.queue.splice(0)) queued.pending.reject(lost());
    for (const listener of this.closeListeners) listener();
  }
}

const errorOf = (wire: IWireError, output: { stdout?: string | Buffer; stderr?: string | Buffer }): IAgentExecError =>
  Object.assign(new Error(wire.message), {
    ...(wire.code === undefined ? {} : { code: wire.code }),
    signal: wire.signal ?? null,
    killed: wire.killed ?? false,
    ...output,
  }) as IAgentExecError;

/** A call the runner does not take yet: process and pty streams come with S5d. */
const notYet = (what: string): never => {
  throw codedError('ERUNNERUNSUPPORTED', `${what} through the runner comes with S5d`);
};

/** The agent side in service-user mode: every call goes to the live runner, or rejects when there is none. */
export class RunnerAgentSide implements IAgentSide {
  readonly kind = 'runner' as const;
  private connection: RunnerConnection | null = null;

  /** The connection that serves the calls from now on. */
  attach(connection: RunnerConnection): void {
    this.connection = connection;
  }

  /** Drops `connection` if it is the live one. */
  detach(connection: RunnerConnection): void {
    if (this.connection === connection) this.connection = null;
  }

  get live(): RunnerConnection | null {
    return this.connection?.isOpen ? this.connection : null;
  }

  exec(request: IAgentExecRequest): Promise<IAgentExecResult> {
    const live = this.live;
    return live ? live.exec(request) : Promise.reject(codedError('ERUNNERDOWN', 'no runner is connected'));
  }

  signal(request: IAgentSignalRequest): Promise<void> {
    const live = this.live;
    return live ? live.signal(request) : Promise.reject(codedError('ERUNNERDOWN', 'no runner is connected'));
  }

  process(): IAgentProcess {
    return notYet('a process');
  }

  pty(): IAgentPty {
    return notYet('a terminal');
  }
}
