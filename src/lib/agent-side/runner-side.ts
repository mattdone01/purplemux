import {
  ANSWER_GRACE_MS,
  checkRunnerMessage,
  checkServerMessage,
  DEAD_AFTER_MS,
  DEAD_CHECK_MS,
  encodeFrame,
  FILE_ANSWER_MS,
  FIND_ANSWER_MS,
  FrameReader,
  HEARTBEAT_MS,
  HELLO_WITHIN_MS,
  MAX_CHUNK_BYTES,
  MAX_IN_FLIGHT,
  MAX_UPLOAD_BYTES_IN_FLIGHT,
  MAX_FINDS,
  MAX_PROCS,
  MAX_STREAMS,
  MAX_TAILS,
  PROC_ANSWER_MS,
  ProtocolError,
  SIGNAL_ANSWER_MS,
  runnerCodeOf,
  type IWireError,
  type TRunnerMessage,
} from '@/lib/agent-side/protocol';
import type {
  IAgentExecError,
  IAgentExecRequest,
  IAgentExecResult,
  IAgentDirEntry,
  IAgentFiles,
  IAgentProc,
  IAgentProcFindRequest,
  IAgentProcFindResult,
  IAgentProcRequest,
  IAgentProcess,
  IAgentProcessRequest,
  IAgentPty,
  IAgentPtyRequest,
  IAgentSide,
  IAgentSignalRequest,
  IAgentStat,
  IAgentTail,
  IAgentTailRequest,
  IAgentWatch,
  IAgentWatchHandlers,
  IAgentWatchRequest,
} from '@/lib/agent-side/types';
import { processOfStream, ptyOfStream, ServerStream, type TStreamKind } from '@/lib/agent-side/runner-streams';
import { RunnerWatchRegistry } from '@/lib/agent-side/runner-watch';
import { isServerMade, markServerMade } from '@/lib/agent-side/server-made';
import { checkListEntry, fileCalls, fileResultOf, readLimitOf, type IFileCallWire, type IListAnswer, type TFileRequest } from '@/lib/agent-side/file-wire';
import { tailRequestOf, tailResultOf, type TTailRequest } from '@/lib/agent-side/tail-wire';
import { ProcFlights } from '@/lib/agent-side/runner-proc-flights';
import {
  procFindRequestOf, procFindResultOf, procRequestOf, procResultOf, withoutUnasked, type TProcFindRequest, type TProcRequest,
} from '@/lib/agent-side/proc-wire';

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
  fileAnswerMs: number;
  /** A `proc` read's deadline (later_runner_proc). */
  procAnswerMs: number;
  /** A `procFind` scan's deadline. */
  findAnswerMs: number;
}

export const RUNNER_TIMINGS: IRunnerTimings = {
  heartbeatMs: HEARTBEAT_MS,
  deadAfterMs: DEAD_AFTER_MS,
  helloWithinMs: HELLO_WITHIN_MS,
  answerGraceMs: ANSWER_GRACE_MS,
  signalAnswerMs: SIGNAL_ANSWER_MS,
  fileAnswerMs: FILE_ANSWER_MS,
  procAnswerMs: PROC_ANSWER_MS,
  findAnswerMs: FIND_ANSWER_MS,
};

/** The most calls that wait for a free slot, past the 64 in flight; one more is refused (EAGAIN). */
export const MAX_QUEUED = 4096;

/**
 * The errors this server makes itself (`server-made.ts`): a deadline, the end of the connection, a full queue. A runner
 * can put any code on the wire, so a watch reads a timeout or a loss only from these (#153 r1 F4).
 */
const localError = (code: string, message: string): IAgentExecError => markServerMade(codedError(code, message));
const isLocal = (error: unknown, code: string): boolean => isServerMade(error) && (error as IAgentExecError).code === code;
/** The local errors of a call that never went out: a full queue, a deadline in the queue, a closed connection. */
const unsentErrors = new WeakSet<object>();
const unsentError = (code: string, message: string): IAgentExecError => {
  const error = localError(code, message);
  unsentErrors.add(error);
  return error;
};
const isUnsent = (error: unknown): boolean => typeof error === 'object' && error !== null && unsentErrors.has(error);

/** An unwatch that never went out (a full queue, a deadline in the queue) is sent again this much later. */
export const UNWATCH_RETRY_MS = 1_000;

/**
 * How an arm of a watch ends (S5c-3). `armed` is called synchronously when the ok answer is read, before any later frame
 * of the same read (#153 r1 F2). `failed` says why no arm came: the connection ended (`lost`), this server's deadline
 * passed (`timeout`: the runner may still hold it, so it is ended there), or the queue was full (`busy`: nothing was
 * sent). `refused` carries the runner's answer, or this server's refusal of the request.
 */
export interface IWatchArm {
  armed(): void;
  failed(why: 'lost' | 'timeout' | 'busy'): void;
  refused(error: Error): void;
}

const codedError = (code: string, message: string): IAgentExecError =>
  Object.assign(new Error(message), { code, killed: false, signal: null }) as IAgentExecError;

/**
 * Throws EINVAL (or E2BIG for a frame over 1 MiB) for a frame the runner would refuse, so the caller gets the refusal
 * and the connection stays. The runner checks every frame with the same rule.
 */
const precheck = (frame: Record<string, unknown>): void => {
  try {
    checkServerMessage(frame);
    encodeFrame(frame);
  } catch (error) {
    throw codedError(/frame of/.test((error as Error).message) ? 'E2BIG' : 'EINVAL', `runner request refused: ${(error as Error).message}`);
  }
};

/** The request frame of one exec call, as the runner reads it (stdin bytes go as base64). */
export const execFrameOf = (request: IAgentExecRequest): Record<string, unknown> => {
  const input = request.input === undefined ? {} : Buffer.isBuffer(request.input)
    ? { inputB64: request.input.toString('base64') }
    : { input: request.input };
  return {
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
    encoding: request.encoding === 'buffer' ? 'buffer' : 'utf-8',
  };
};

/**
 * Whether an exec call fits one runner frame (the same check the runner side makes before it sends one). A caller whose
 * stdin can be large asks first, so a call that would be refused with E2BIG in service-user mode is never made, on
 * either side.
 */
export const execRequestFits = (request: IAgentExecRequest): boolean => {
  try {
    precheck({ ...execFrameOf(request), id: Number.MAX_SAFE_INTEGER });
    return true;
  } catch {
    return false;
  }
};

const checkSize = (cols: number, rows: number): void => precheck({ t: 'resize', s: 1, cols, rows });
const checkSignal = (signal: string): void => precheck({ t: 'kill', s: 1, signal });

/** The command part of a pty or process request, as the open frame carries it. */
const commandOf = (request: IAgentPtyRequest | IAgentProcessRequest): Record<string, unknown> => ({
  file: request.file,
  args: [...request.args],
  ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
  ...(request.envBase === undefined ? {} : { envBase: request.envBase }),
  ...(request.env === undefined ? {} : { env: request.env }),
});

/** A stream with no runner behind it: it ends on the next turn, as a terminal whose attach ended, or a failed start. */
const deadStream = (kind: TStreamKind): ServerStream => {
  const stream = new ServerStream(1, kind, () => {});
  setImmediate(() => stream.lost('ERUNNERDOWN', 'no runner is connected'));
  return stream;
};

interface IPending {
  kind: 'exec' | 'signal' | 'file' | 'watch' | 'unwatch' | 'tail' | 'proc' | 'find';
  /** A watch or unwatch call: its watch id. */
  w?: number;
  /** A watch call: told synchronously when its ok answer is read. */
  onArmed?: () => void;
  /** A file call: the request its answer is checked against (§R3-5). */
  file?: TFileRequest;
  /** A tail: the request its answer is checked against (S5c-4). */
  tail?: TTailRequest;
  /** A proc read: the request its answer is checked against (later_runner_proc). */
  proc?: TProcRequest;
  /** A list call's answer so far: its declared count and the entries in (review r1 (2)). */
  list?: IListAnswer;
  /** The call's deadline, from its submit: it covers the wait in the queue and the run. */
  timer?: NodeJS.Timeout;
  resolve: (value: unknown) => void;
  reject: (error: IAgentExecError) => void;
  out: [Buffer[], Buffer[]];
  sizes: [number, number];
  /**
   * The most bytes of stdout, and of stderr, the runner may send: maxBuffer, times 3 for text (UTF-16 to UTF-8); a
   * read's bound; 0 for a call that sends none.
   */
  limit: number;
  encoding: 'utf-8' | 'buffer';
}

interface IQueued {
  frame: Record<string, unknown>;
  /** The bytes of a write: `win` chunks that follow the request. */
  data?: Buffer;
  pending: IPending;
  /** Tells the deadline the id the call got when it went out. */
  start?: (id: number) => void;
}

export class RunnerConnection {
  readonly pid: number;
  private readonly reader = new FrameReader();
  private readonly pending = new Map<number, IPending>();
  private readonly streams = new Map<number, ServerStream>();
  private nextStream = 1;
  /**
   * The ids of calls the server gave up on at their deadline (review r1 F1). Each still holds a slot of the runner's
   * 64 until the runner answers it; a late frame for one is discarded. 64 of them drop the runner.
   */
  private readonly tombstones = new Set<number>();
  /** For each tombstone: settles the `held` promise its caller got, at its late answer or at the end of the connection. */
  private readonly tombstoneEnds = new Map<number, () => void>();
  private readonly queue: IQueued[] = [];
  /**
   * The bytes of each write sent and not yet answered (a tombstone's too: the runner still holds them), and their sum,
   * kept under MAX_UPLOAD_BYTES_IN_FLIGHT. A write past it waits in the queue.
   */
  private readonly uploadSizes = new Map<number, number>();
  private uploadBytes = 0;
  private nextId = 1;
  private ready = false;
  private closed = false;
  private unknownCodeLogged = false;
  private lastHeardAt: number;
  private readonly readyListeners: Array<() => void> = [];
  private readonly closeListeners: Array<() => void> = [];
  private readonly timers: NodeJS.Timeout[] = [];
  /**
   * The watches of this connection (S5 Q2 ruling (a)): `arming` until the ok answer, `armed` after it, `closing` from an
   * unwatch until its answer. An event is accepted for an armed watch and ignored for a closing one; for any other id
   * it is a lie.
   */
  private readonly watchStates = new Map<number, 'arming' | 'armed' | 'closing'>();
  private watchListener: ((w: number, event: 'chg' | 'lost') => void) | null = null;
  /** The watch id of each unwatch the server gave up on at its deadline, until its late answer. */
  private readonly lateUnwatches = new Map<number, number>();
  /**
   * The ids of the tails the runner holds (S5c-4): sent and not yet answered, those the server gave up on at their
   * deadline included, since the runner still reads them. At most MAX_TAILS; a further tail waits in the queue.
   */
  private readonly tailsHeld = new Set<number>();
  /**
   * The ids of the proc reads and the scans the runner holds (later_runner_proc), as tailsHeld: at most MAX_PROCS and
   * MAX_FINDS. A read of a process in D state can hang; it stays held, and a further read waits in the queue.
   */
  private readonly procsHeld = new Set<number>();
  private readonly findsHeld = new Set<number>();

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
    const beat = setInterval(() => this.send({ t: 'hb' }), timings.heartbeatMs);
    // Checked on a short tick, so a silent runner is dropped within a second of its 15 s (review r1 F7).
    const dead = setInterval(() => {
      if (Date.now() - this.lastHeardAt >= timings.deadAfterMs) this.drop('silent');
    }, Math.min(DEAD_CHECK_MS, timings.heartbeatMs));
    this.timers.push(hello, beat, dead);
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  get inFlight(): number {
    return this.pending.size;
  }

  get openStreams(): number {
    return this.streams.size;
  }

  /** A terminal on the runner's side. Throws EINVAL for a request the runner would refuse, EAGAIN past 256 streams. */
  pty(request: IAgentPtyRequest): IAgentPty {
    const frame = {
      t: 'open', kind: 'pty', ...commandOf(request), cols: request.cols, rows: request.rows,
      ...(request.name === undefined ? {} : { name: request.name }),
    };
    return ptyOfStream(this.open(frame, 'pty'), checkSize, checkSignal);
  }

  /** A child with piped stdio on the runner's side. */
  process(request: IAgentProcessRequest): IAgentProcess {
    const frame = { t: 'open', kind: 'proc', ...commandOf(request), detached: request.detached ?? false, stdin: request.stdin ?? 'pipe' };
    return processOfStream(this.open(frame, 'proc'), checkSignal);
  }

  get abandoned(): number {
    return this.tombstones.size;
  }

  /** The bytes of writes sent to the runner and not yet answered. */
  get uploadBytesInFlight(): number {
    return this.uploadBytes;
  }

  /** Whether the runner has a free slot: open calls and abandoned ones both hold one. */
  private get hasSlot(): boolean {
    return this.pending.size + this.tombstones.size < MAX_IN_FLIGHT;
  }

  /** The tails the runner holds now (tailsHeld). */
  get tailsInFlight(): number {
    return this.tailsHeld.size;
  }

  /** The proc reads the runner holds now (procsHeld). */
  get procsInFlight(): number {
    return this.procsHeld.size;
  }

  /** The held set of a call's class, with its bound: a tail, a proc read, a scan; null for the other calls. */
  private heldOf(kind: IPending['kind']): { held: Set<number>; max: number } | null {
    if (kind === 'tail') return { held: this.tailsHeld, max: MAX_TAILS };
    if (kind === 'proc') return { held: this.procsHeld, max: MAX_PROCS };
    if (kind === 'find') return { held: this.findsHeld, max: MAX_FINDS };
    return null;
  }

  /** Whether `queued` may go out now: a free slot, and for a tail, a proc read or a scan, a free slot of its class too. */
  private canStart(queued: IQueued): boolean {
    const held = this.heldOf(queued.pending.kind);
    return this.ready && !this.closed && this.hasSlot && (held === null || held.held.size < held.max);
  }

  /** Frees the class slot of the call `id`, at its answer, its late answer or the end of the connection. */
  private releaseHeld(id: number): void {
    this.tailsHeld.delete(id);
    this.procsHeld.delete(id);
    this.findsHeld.delete(id);
  }

  onReady(listener: () => void): void {
    this.readyListeners.push(listener);
  }

  onClose(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  exec(request: IAgentExecRequest): Promise<IAgentExecResult> {
    const encoding = request.encoding === 'buffer' ? 'buffer' : 'utf-8';
    const frame = execFrameOf(request);
    const limit = encoding === 'buffer' ? request.maxBuffer : request.maxBuffer * 3;
    return this.submit(frame, { kind: 'exec', limit, encoding }, request.timeoutMs + this.timings.answerGraceMs) as Promise<IAgentExecResult>;
  }

  signal(request: IAgentSignalRequest): Promise<void> {
    const frame = { t: 'req', op: 'signal', pid: request.pid, signal: request.signal, group: request.group ?? false };
    return this.submit(frame, { kind: 'signal', limit: 0, encoding: 'buffer' }, this.timings.signalAnswerMs) as Promise<void>;
  }

  /** An agent file call (S5c-2). Rejects EINVAL for a path or field the runner would refuse. */
  file(call: IFileCallWire): Promise<unknown> {
    const frame = { t: 'req', ...call.request };
    const data = call.data === undefined || Buffer.isBuffer(call.data) ? call.data : Buffer.from(call.data, 'utf-8');
    return this.submit(frame, { kind: 'file', file: call.request, limit: readLimitOf(call.request), encoding: 'buffer' }, this.timings.fileAnswerMs, data);
  }

  /**
   * One read of an agent process's fields on the runner's side (later_runner_proc). The request passed the shared rule
   * (procRequestOf); the answer is checked against it (proc-wire.ts) before the call resolves.
   */
  proc(request: TProcRequest, answerMs: number = this.timings.procAnswerMs): Promise<IAgentProc> {
    const frame = { t: 'req', ...request };
    const shape = { kind: 'proc' as const, proc: request, limit: 0, encoding: 'buffer' as const };
    return this.submit(frame, shape, answerMs) as Promise<IAgentProc>;
  }

  /** One scan of the agents' processes on the runner's side; the answer is checked (procFindResultOf). */
  procFind(request: TProcFindRequest): Promise<IAgentProcFindResult> {
    const frame = { t: 'req', ...request };
    return this.submit(frame, { kind: 'find', limit: 0, encoding: 'buffer' }, this.timings.findAnswerMs) as Promise<IAgentProcFindResult>;
  }

  /**
   * A bounded read of an agent file on the runner's side (S5c-4). Rejects EINVAL for a request the runner would refuse;
   * the answer is checked against the request (tail-wire.ts) before the call resolves.
   */
  tail(request: TTailRequest): Promise<IAgentTail> {
    const frame = { t: 'req', ...request };
    const shape = { kind: 'tail' as const, tail: request, limit: request.maxBytes, encoding: 'buffer' as const };
    return this.submit(frame, shape, this.timings.fileAnswerMs) as Promise<IAgentTail>;
  }

  /** Where the events of this connection's watches go. */
  onWatchEvent(listener: (w: number, event: 'chg' | 'lost') => void): void {
    this.watchListener = listener;
  }

  /** Arms watch `w` on the runner; `arm` hears how it ends (IWatchArm). */
  armWatch(w: number, request: IAgentWatchRequest, arm: IWatchArm): void {
    const frame = {
      t: 'req', op: 'watch', w, path: request.path, kind: request.kind, ...(request.name === undefined ? {} : { name: request.name }),
    };
    if (!this.closed) this.watchStates.set(w, 'arming');
    const shape = { kind: 'watch' as const, w, limit: 0, encoding: 'buffer' as const, onArmed: () => arm.armed() };
    this.submit(frame, shape, this.timings.fileAnswerMs).then(() => {}, (error: IAgentExecError) => {
      const arming = this.watchStates.get(w) === 'arming';
      if (isLocal(error, 'ETIMEDOUT') && !isUnsent(error)) {
        // Sent, and no answer in time: the runner may still arm it. It is ended there, and its events are ignored until
        // that answer.
        if (arming) this.unwatch(w);
        arm.failed('timeout');
        return;
      }
      // Answered, or never sent (#153 r2 R2-2): the runner holds nothing for `w`.
      if (arming) this.watchStates.delete(w);
      if (isLocal(error, 'ETIMEDOUT')) arm.failed('timeout');
      else if (isLocal(error, 'ERUNNERLOST')) arm.failed('lost');
      else if (isLocal(error, 'EAGAIN')) arm.failed('busy');
      else arm.refused(error);
    });
  }

  /**
   * Ends watch `w`: from now on its events are ignored, until the runner answers that it holds it no more. Only a
   * runner answer (in time, or late at the tombstone) or the end of the connection deletes the closing id (#153 r1 F1,
   * r2 R2-1). An unwatch that never went out is sent again (R2-2), so the closing ids are the watches the runner holds.
   */
  unwatch(w: number): void {
    if (this.closed || !this.watchStates.has(w)) return;
    this.watchStates.set(w, 'closing');
    this.sendUnwatch(w);
  }

  /** The watch ids this connection tracks: arming, armed and closing. */
  get watchCount(): number {
    return this.watchStates.size;
  }

  private sendUnwatch(w: number): void {
    const answered = () => {
      if (this.watchStates.get(w) === 'closing') this.watchStates.delete(w);
    };
    const frame = { t: 'req', op: 'unwatch', w };
    this.submit(frame, { kind: 'unwatch', w, limit: 0, encoding: 'buffer' }, this.timings.fileAnswerMs).then(answered, (error: unknown) => {
      if (!isServerMade(error)) {
        answered();
        return;
      }
      // Sent with no answer in time: the late answer deletes it. Never sent: send it again.
      if (!isUnsent(error) || this.closed) return;
      const retry = setTimeout(() => {
        if (!this.closed && this.watchStates.get(w) === 'closing') this.sendUnwatch(w);
      }, UNWATCH_RETRY_MS);
      retry.unref?.();
    });
  }

  /** Ends the connection; every open and waiting call rejects (ERUNNERLOST). */
  close(reason: string): void {
    this.drop(reason);
  }

  private open(frame: Record<string, unknown>, kind: TStreamKind): ServerStream {
    if (this.closed) return deadStream(kind);
    precheck({ ...frame, s: 1 });
    if (this.streams.size >= MAX_STREAMS) throw localError('EAGAIN', `the runner has ${MAX_STREAMS} streams open`);
    const s = this.nextStream;
    this.nextStream += 1;
    const stream = new ServerStream(s, kind, (message) => this.send(message), (ended) => this.streams.delete(ended.s));
    this.streams.set(s, stream);
    this.send({ ...frame, s });
    return stream;
  }

  private submit(
    frame: Record<string, unknown>,
    shape: Pick<IPending, 'kind' | 'limit' | 'encoding' | 'file' | 'tail' | 'w' | 'onArmed'>,
    deadlineMs: number,
    data?: Buffer,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(unsentError('ERUNNERLOST', 'the runner connection is closed'));
        return;
      }
      // The runner checks every request with the same rule; a request it would refuse is refused here, to the caller,
      // instead of dropping the connection.
      try {
        precheck({ ...frame, id: Number.MAX_SAFE_INTEGER });
      } catch (error) {
        reject(error as IAgentExecError);
        return;
      }
      const pending: IPending = { ...shape, resolve, reject, out: [[], []], sizes: [0, 0] };
      const queued: IQueued = { frame, pending, data };
      const startsNow = this.canStart(queued) && this.uploadFits(data?.length ?? 0);
      if (!startsNow && this.queue.length >= MAX_QUEUED) {
        reject(unsentError('EAGAIN', `the runner has ${MAX_QUEUED} calls waiting`));
        return;
      }
      let id: number | null = null;
      pending.timer = setTimeout(() => {
        const message = `no answer from the runner in ${deadlineMs} ms`;
        if (id === null) {
          // Still in the queue: it leaves the queue, never sent, and the connection stays. A write that waited for
          // upload bytes no longer holds back the writes behind it.
          this.queue.splice(this.queue.indexOf(queued), 1);
          if (data?.length) {
            // The only trace of a write that waited out its deadline for upload bytes (#164 r1 N2).
            const tombstoneBytes = [...this.tombstones].reduce((sum, at) => sum + (this.uploadSizes.get(at) ?? 0), 0);
            this.log('runner-upload-queue-timeout', { pid: this.pid, size: data.length, uploadBytes: this.uploadBytes, tombstoneBytes });
          }
          reject(unsentError('ETIMEDOUT', message));
          this.startQueued();
          return;
        }
        this.abandon(id, localError('ETIMEDOUT', message));
      }, deadlineMs);
      queued.start = (startedId: number) => {
        id = startedId;
      };
      if (startsNow) this.start(queued);
      else this.queue.push(queued);
    });
  }

  /**
   * Whether a new write of `size` bytes may go out now. Writes go out in their order: one waits while an earlier write
   * waits in the queue, so a large write is never passed for ever by small ones. A call with no bytes always may.
   */
  private uploadFits(size: number): boolean {
    if (size === 0) return true;
    if (this.queue.some((queued) => (queued.data?.length ?? 0) > 0)) return false;
    return this.uploadBytes + size <= MAX_UPLOAD_BYTES_IN_FLIGHT;
  }

  /** The runner answered `id`, or the connection ended: the bytes of its write are free. */
  private releaseUpload(id: number): void {
    const size = this.uploadSizes.get(id);
    if (size === undefined) return;
    this.uploadSizes.delete(id);
    this.uploadBytes -= size;
  }

  private start(queued: IQueued): void {
    const id = this.nextId;
    this.nextId += 1;
    queued.start?.(id);
    this.pending.set(id, queued.pending);
    this.heldOf(queued.pending.kind)?.held.add(id);
    this.send({ ...queued.frame, id });
    const data = queued.data ?? Buffer.alloc(0);
    if (data.length > 0) {
      this.uploadSizes.set(id, data.length);
      this.uploadBytes += data.length;
    }
    for (let at = 0; at < data.length; at += MAX_CHUNK_BYTES) {
      this.send({ t: 'win', id, b64: data.subarray(at, at + MAX_CHUNK_BYTES).toString('base64') });
    }
  }

  /** The call `id` passed its deadline: it alone rejects; its id stays a tombstone until the runner answers it. */
  private abandon(id: number, error: IAgentExecError): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    this.tombstones.add(id);
    error.held = new Promise<void>((resolve) => this.tombstoneEnds.set(id, resolve));
    if (pending.kind === 'unwatch') this.lateUnwatches.set(id, pending.w!);
    pending.reject(error);
    if (this.tombstones.size >= MAX_IN_FLIGHT) this.drop(`${MAX_IN_FLIGHT} requests never answered`);
  }

  /**
   * Sends the queued calls that may go out, in their order. A write that does not fit stays, with every write behind it;
   * a tail past MAX_TAILS stays (S5c-4). A call behind either still goes.
   */
  private startQueued(): void {
    let writeWaits = false;
    let at = 0;
    while (this.ready && !this.closed && this.hasSlot && at < this.queue.length) {
      const queued = this.queue[at];
      const size = queued.data?.length ?? 0;
      if (size > 0 && (writeWaits || this.uploadBytes + size > MAX_UPLOAD_BYTES_IN_FLIGHT)) {
        writeWaits = true;
        at += 1;
        continue;
      }
      if (!this.canStart(queued)) {
        at += 1;
        continue;
      }
      this.queue.splice(at, 1);
      this.start(queued);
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
        const message = checkRunnerMessage(frame);
        this.onMessage(message);
        this.noteUnknownCode(message);
        if (this.closed) return;
      }
    } catch (error) {
      this.drop(error instanceof ProtocolError ? error.message : `bad frame: ${(error as Error).message}`);
    }
  }

  /**
   * A runner newer than this server can send an error code this server does not know (later_wire_code_skew): the
   * call gets a generic error, and the first such code of a connection logs one line, so the skew is not silent. It
   * runs after `onMessage` accepted the frame: a frame that drops the connection logs no skew.
   */
  private noteUnknownCode(message: TRunnerMessage): void {
    if (this.unknownCodeLogged) return;
    const err = message.t === 'perr' || (message.t === 'res' && !message.ok) ? message.err : undefined;
    if (err?.runnerCode === undefined) return;
    this.unknownCodeLogged = true;
    this.log('runner-unknown-code', { pid: this.pid, runnerCode: err.runnerCode });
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
    if (message.t === 'opened' || message.t === 'data' || message.t === 'exit' || message.t === 'perr') {
      const stream = this.streams.get(message.s);
      if (!stream) throw new ProtocolError(`stream ${message.s} is not open`);
      if (message.t === 'opened') stream.onOpened(message.pid);
      else if (message.t === 'data') stream.onData(message.fd, message.bytes);
      else if (message.t === 'exit') stream.onExit(message.code, message.signal);
      else stream.onPerr(message.err);
      return;
    }
    if (message.t === 'chg' || message.t === 'lost') {
      const state = this.watchStates.get(message.w);
      if (state === 'closing') return;
      if (state !== 'armed') throw new ProtocolError(`watch ${message.w} is not armed`);
      if (message.t === 'lost') this.watchStates.delete(message.w);
      this.watchListener?.(message.w, message.t);
      return;
    }
    if (this.tombstones.has(message.id)) {
      // A late frame for a call the server gave up on: discarded. Its answer frees the runner's slot.
      if (message.t === 'res') {
        this.tombstones.delete(message.id);
        this.tombstoneEnds.get(message.id)?.();
        this.tombstoneEnds.delete(message.id);
        this.releaseHeld(message.id);
        this.releaseUpload(message.id);
        // A late unwatch answer: the runner holds the watch no more.
        const w = this.lateUnwatches.get(message.id);
        this.lateUnwatches.delete(message.id);
        if (w !== undefined && this.watchStates.get(w) === 'closing') this.watchStates.delete(w);
        this.startQueued();
      }
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) throw new ProtocolError(`id ${message.id} is not an open request`);
    if (message.t === 'out') {
      if (pending.kind !== 'exec' && pending.kind !== 'file' && pending.kind !== 'tail') {
        throw new ProtocolError(`output for ${pending.kind} request ${message.id}`);
      }
      if (pending.kind === 'file' && pending.file?.call !== 'read') throw new ProtocolError(`output for a ${pending.file?.call} call`);
      if (pending.kind !== 'exec' && message.fd !== 1) throw new ProtocolError(`stderr for a ${pending.kind} call ${message.id}`);
      const index = message.fd - 1;
      pending.sizes[index] += message.bytes.length;
      if (pending.sizes[index] > pending.limit) throw new ProtocolError(`output past maxBuffer for request ${message.id}`);
      pending.out[index].push(message.bytes);
      return;
    }
    if (message.t === 'ls') {
      if (pending.file?.call !== 'list') throw new ProtocolError(`a list count for ${pending.file?.call ?? pending.kind} request ${message.id}`);
      if (pending.list) throw new ProtocolError(`a second list count for request ${message.id}`);
      pending.list = { count: message.count, entries: [] };
      return;
    }
    if (message.t === 'ent') {
      const list = pending.list;
      if (!list) throw new ProtocolError(`list entries before their count for request ${message.id}`);
      if (list.entries.length + message.entries.length > list.count) throw new ProtocolError(`list entries past the count of request ${message.id}`);
      for (const entry of message.entries) list.entries.push(checkListEntry(entry));
      return;
    }
    // The answer is checked before the call leaves the open set, so a lie drops the runner and rejects the call.
    const answer = { hasValue: Object.hasOwn(message, 'value'), value: message.ok ? message.value : undefined, bytes: Buffer.concat(pending.out[0]) };
    let result: unknown;
    if (pending.kind === 'file' && message.ok) result = fileResultOf(pending.file!, { ...answer, list: pending.list });
    else if (pending.kind === 'tail' && message.ok) result = tailResultOf(pending.tail!, answer);
    else if (pending.kind === 'proc' && message.ok) result = procResultOf(pending.proc!, answer.value);
    else if (pending.kind === 'find' && message.ok) result = procFindResultOf(answer.value);
    else if (message.ok && answer.hasValue) throw new ProtocolError(`a value for ${pending.kind} request ${message.id}`);
    // An error answer carries no bytes for a tail: a refused read sends none (S5b2-2a).
    if (pending.kind === 'tail' && !message.ok && answer.bytes.length > 0) throw new ProtocolError(`bytes for a refused tail ${message.id}`);
    this.pending.delete(message.id);
    this.releaseHeld(message.id);
    this.releaseUpload(message.id);
    clearTimeout(pending.timer);
    // A watch is armed from its ok answer on, here and in the registry at once: a frame later in the same read (a chg,
    // a lost) finds it armed in both (#153 r1 F2).
    if (pending.kind === 'watch' && message.ok && this.watchStates.get(pending.w!) === 'arming') {
      this.watchStates.set(pending.w!, 'armed');
      pending.onArmed?.();
    }
    const decode = (index: 0 | 1): string | Buffer => {
      const bytes = Buffer.concat(pending.out[index]);
      return pending.encoding === 'buffer' ? bytes : bytes.toString('utf-8');
    };
    if (message.ok) {
      pending.resolve(pending.kind === 'exec' ? { stdout: decode(0), stderr: decode(1) } : result);
    } else if (pending.kind === 'file' || pending.kind === 'tail' || pending.kind === 'proc' || pending.kind === 'find') {
      pending.reject(fileErrorOf(message.err));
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
    const lost = () => localError('ERUNNERLOST', `the runner connection ended: ${reason}`);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(lost());
    }
    this.pending.clear();
    this.uploadSizes.clear();
    this.uploadBytes = 0;
    for (const queued of this.queue.splice(0)) {
      clearTimeout(queued.pending.timer);
      queued.pending.reject(lost());
    }
    for (const stream of [...this.streams.values()]) stream.lost('ERUNNERLOST', `the runner connection ended: ${reason}`);
    this.streams.clear();
    this.watchStates.clear();
    this.lateUnwatches.clear();
    this.tailsHeld.clear();
    this.procsHeld.clear();
    this.findsHeld.clear();
    // Every call the runner was still running is over for its callers on this connection. The runner may still hold a
    // thread for one (a read on a hung mount); a runner that dials again keeps those threads, so a caller's bound on
    // held calls is per connection (#204 r2).
    for (const end of this.tombstoneEnds.values()) end();
    this.tombstoneEnds.clear();
    for (const listener of this.closeListeners) listener();
  }
}

const errorOf = (wire: IWireError, output: { stdout?: string | Buffer; stderr?: string | Buffer }): IAgentExecError =>
  Object.assign(new Error(wire.message), {
    ...(wire.code === undefined ? {} : { code: wire.code }),
    ...runnerCodeOf(wire),
    signal: wire.signal ?? null,
    killed: wire.killed ?? false,
    ...output,
  }) as IAgentExecError;

/** A file call's error as fs throws it: the message and the `code` a caller compares (ENOENT, EEXIST, ...). */
const fileErrorOf = (wire: IWireError): Error =>
  Object.assign(new Error(wire.message), wire.code === undefined || wire.code === null ? {} : { code: wire.code }, runnerCodeOf(wire));

/** The agent side in service-user mode: every call goes to the live runner, or rejects when there is none. */
export class RunnerAgentSide implements IAgentSide {
  readonly kind = 'runner' as const;
  private connection: RunnerConnection | null = null;
  private resolveLive: () => void = () => {};
  private readonly firstLive = new Promise<void>((resolve) => {
    this.resolveLive = resolve;
  });
  private readonly attachListeners = new Set<() => void>();

  /** The proc reads by pid (D3), each sent to the runner that is live when it goes. */
  private readonly procFlights: ProcFlights;

  constructor(private readonly log: TRunnerLog = () => {}, procAnswerMs: number = PROC_ANSWER_MS) {
    this.procFlights = new ProcFlights((wire, answerMs) => {
      const live = this.live;
      return live ? live.proc(wire, answerMs) : Promise.reject(codedError('ERUNNERDOWN', 'no runner is connected'));
    }, procAnswerMs, { isUnsent });
  }

  /** The agent files, on the runner's side (S5c-2); with no runner each call rejects ERUNNERDOWN. */
  readonly files: IAgentFiles = {
    read: (file, options) => this.file(() => fileCalls.read(file, options)) as Promise<string>,
    write: (file, data, options) => this.file(() => fileCalls.write(file, data, options)) as Promise<void>,
    stat: (file, options) => this.file(() => fileCalls.stat(file, options)) as Promise<IAgentStat>,
    list: (dir) => this.file(() => fileCalls.list(dir)) as Promise<IAgentDirEntry[]>,
    realpath: (file) => this.file(() => fileCalls.realpath(file)) as Promise<string>,
    readlink: (file) => this.file(() => fileCalls.readlink(file)) as Promise<string>,
    rm: (target, options) => this.file(() => fileCalls.rm(target, options)) as Promise<void>,
    mkdir: (dir, options) => this.file(() => fileCalls.mkdir(dir, options)) as Promise<void>,
    symlink: (target, link) => this.file(() => fileCalls.symlink(target, link)) as Promise<void>,
    rename: (from, to) => this.file(() => fileCalls.rename(from, to)) as Promise<void>,
    chmod: (target, mode) => this.file(() => fileCalls.chmod(target, mode)) as Promise<void>,
    createConfined: (file, data, rule) => this.file(() => fileCalls.createConfined(file, data, rule)) as Promise<void>,
    tail: (file, request) => this.tail(file, request),
  };

  /** A tail on the runner's side (S5c-4): the shared grammar refuses as the local side does, then the live runner reads. */
  private tail(file: string, request: IAgentTailRequest): Promise<IAgentTail> {
    let wire: TTailRequest;
    try {
      wire = tailRequestOf(file, request);
    } catch (error) {
      return Promise.reject(error);
    }
    const live = this.live;
    return live ? live.tail(wire) : Promise.reject(codedError('ERUNNERDOWN', 'no runner is connected'));
  }

  /** Builds the call (the shared grammar refuses EINVAL, as the local side does), then sends it to the live runner. */
  private file(build: () => IFileCallWire): Promise<unknown> {
    let call: IFileCallWire;
    try {
      call = build();
    } catch (error) {
      return Promise.reject(error);
    }
    const live = this.live;
    return live ? live.file(call) : Promise.reject(codedError('ERUNNERDOWN', 'no runner is connected'));
  }

  /** The watches, armed on each runner in turn (S5 Q2 ruling (a)). */
  private readonly watches = new RunnerWatchRegistry();

  /**
   * The connection that serves the calls from now on; every watch is armed on it. Then each attach listener hears it
   * (once per hello, a reconnect too), after the connection is set up.
   */
  attach(connection: RunnerConnection): void {
    this.connection = connection;
    this.resolveLive();
    this.watches.attach(connection);
    for (const listener of [...this.attachListeners]) {
      try {
        listener();
      } catch (error) {
        // A listener that throws stops neither the attach nor the others.
        this.log('runner-attach-listener-failed', { message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /**
   * Calls `listener` each time a runner attaches after its hello (a reconnect calls it again). A runner already
   * attached when the caller subscribes is not announced: the caller reads `live` first. Returns the unsubscribe.
   */
  onAttach(listener: () => void): () => void {
    const own = () => listener();
    this.attachListeners.add(own);
    return () => { this.attachListeners.delete(own); };
  }

  /** Resolves at the first attach, that is after the first runner's hello: the boot waits on it (S5f). */
  whenLive(): Promise<void> {
    return this.firstLive;
  }

  isLive(): boolean {
    return this.live !== null;
  }

  /** Drops `connection` if it is the live one; its watches wait for the next runner. */
  detach(connection: RunnerConnection): void {
    if (this.connection === connection) this.connection = null;
    this.watches.detach(connection);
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

  /** With no runner, a process that fails to start (ERUNNERDOWN) on the next turn: never a local child. */
  process(request: IAgentProcessRequest): IAgentProcess {
    const live = this.live;
    return live ? live.process(request) : processOfStream(deadStream('proc'), checkSignal);
  }

  /** With no runner, a terminal that ends on the next turn: the caller reads it as an attach that ended. */
  pty(request: IAgentPtyRequest): IAgentPty {
    const live = this.live;
    return live ? live.pty(request) : ptyOfStream(deadStream('pty'), checkSize, checkSignal);
  }

  /**
   * One read of an agent process on the runner's side (later_runner_proc): the shared rule refuses EINVAL as the local
   * side does, then the read goes through the pid's flights (D3: identical reads share one, a different read waits
   * behind a held argv or env read), to the live runner. With no runner it rejects ERUNNERDOWN; a caller that reads
   * through procOrUnreadable gets the unreadable record, never a local /proc read.
   */
  proc(request: IAgentProcRequest): Promise<IAgentProc> {
    let wire: TProcRequest;
    try {
      wire = procRequestOf(request);
    } catch (error) {
      return Promise.reject(error);
    }
    // The wire asks startTime when the caller expects one (#223 r1 (7)); a caller that did not ask it does not get it.
    return this.procFlights.read(wire).then((record) => withoutUnasked(request, record));
  }

  /**
   * One scan of the agents' processes on the runner's side: the shared rule first, then the live runner. The runner
   * bounds the scan's reads by its own rows, so the options are never sent.
   */
  procFind(request: IAgentProcFindRequest): Promise<IAgentProcFindResult> {
    let wire: TProcFindRequest;
    try {
      wire = procFindRequestOf(request);
    } catch (error) {
      return Promise.reject(error);
    }
    const live = this.live;
    return live ? live.procFind(wire) : Promise.reject(codedError('ERUNNERDOWN', 'no runner is connected'));
  }

  /**
   * A watch on the runner's side (S5c-3). Its `ready` settles when the watch is first armed; with no runner it waits for
   * one, and never rejects for the runner's absence. On every later arm (a new runner) each handler gets one onChange.
   */
  watch(request: IAgentWatchRequest, handlers: IAgentWatchHandlers): IAgentWatch {
    return this.watches.watch(request, handlers);
  }
}
