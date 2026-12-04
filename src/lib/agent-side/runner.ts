import net from 'net';
import os from 'os';
import path from 'path';
import { execBounded, LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import {
  AGENT_PROC_BUDGET_FULL,
  AGENT_TAIL_BUDGET_FULL,
  AGENT_UPLOAD_BUDGET_FULL,
  bytesOfBase64,
  checkServerMessage,
  DEAD_AFTER_MS,
  DEAD_CHECK_MS,
  encodeFrame,
  FrameReader,
  HEARTBEAT_MS,
  KILL_GRACE_MS,
  MAX_CHUNK_BYTES,
  MAX_ERROR_MESSAGE,
  MAX_IN_FLIGHT,
  MAX_UPLOAD_BYTES_IN_FLIGHT,
  MAX_LIST_CHUNK,
  MAX_FINDS,
  MAX_PROCS,
  MAX_TAILS,
  PROTOCOL_VERSION,
  ProtocolError,
  fileChunkBytes,
  isWireErrorCode,
  type IExecWire,
  type IFileWire,
  type IProcFindWire,
  type IProcWire,
  type ISignalWire,
  type ITailWire,
  type IWireError,
} from '@/lib/agent-side/protocol';
import { listTooLarge } from '@/lib/agent-side/file-grammar';
import { runFileCall } from '@/lib/agent-side/file-wire';
import { agentProcFindRequestOf, agentProcRequestOf } from '@/lib/agent-side/proc-wire';
import { findLimitsOf, RUNNER_THREAD_BUDGETS, runnerThreads, type TRunnerStartEnv } from '@/lib/agent-side/runner-budgets';
import { tailAnswerOf } from '@/lib/agent-side/tail-wire';
import { RunnerStreamHost } from '@/lib/agent-side/runner-stream-host';
import { RunnerWatchHost } from '@/lib/agent-side/runner-watch-host';
import { FsLanes, lanedSide } from '@/lib/agent-side/runner-fs-lanes';
import { AGENT_LIST_MAX_ENTRIES, type IAgentDirEntry, type IAgentExecError, type IAgentSide } from '@/lib/agent-side/types';

// The runner (service-user mode, S5c; design §2.3, §R2-D1): a process of the agents' user that dials the server's
// socket and runs what the server asks, as that user, on its own local agent side. It sends back bytes and exit
// facts only. It checks every frame the server sends with the same rules the server checks its own requests with.

export type TRunnerProcessLog = (event: string, fields: Record<string, unknown>) => void;

export interface IRunnerSessionOptions {
  log: TRunnerProcessLog;
  /** The side that runs the requests; the local side of this process. */
  side?: IAgentSide;
  heartbeatMs?: number;
  deadAfterMs?: number;
  /** Between the SIGTERM and the SIGKILL of an exec that passed its timeout. */
  killGraceMs?: number;
  /** The watch event tick (WATCH_TICK_MS). */
  watchTickMs?: number;
  /**
   * The declared bytes of the writes this process holds or runs, across its sessions: a write that runs on keeps its
   * buffer after its session ends (#164 r1 L1). startRunner gives every session the same one; a session with none
   * counts alone.
   */
  uploadBudget?: IRunnerUploadBudget;
  /**
   * The tails this process reads, across its sessions: a read that hangs keeps its buffer after its session ends (#172
   * F4, as #164 r1 L1). startRunner gives every session the same one; a session with none counts alone.
   */
  tailBudget?: IRunnerTailBudget;
  /**
   * The mount lanes of this process (runner-fs-lanes.ts): a file call or a tail on a mount that hangs holds a pool
   * thread after its session ends, so startRunner gives every session the same one. A session with none has its own.
   */
  lanes?: FsLanes;
  /** The most tails in flight in this process: the tails row of runner-budgets.ts, scaled to the pool it started with. */
  tailLimit?: number;
  /**
   * The `proc` reads and the `procFind` scans this process runs, across its sessions: a read that hangs on a process
   * in D state keeps its pool thread after its session ends (later_runner_proc). startRunner gives every session the
   * same one; a session with none counts alone.
   */
  procBudget?: IRunnerProcBudget;
  /** The most proc reads in flight in this process: the procs row of runner-budgets.ts, scaled to its pool. */
  procLimit?: number;
  /** The most proc scans in flight in this process: from the finds row, scaled to its pool (findLimitsOf). */
  findLimit?: number;
  /** The most environ reads one scan runs at once: from the finds row (findLimitsOf). */
  findEnvironAtOnce?: number;
  /**
   * This runner's own home (default `os.homedir()`: the runner runs as the agents' user): the only `linkHome` a tail
   * rule may name (S5b2-2d). A rule that names another folder is refused, so no server request widens a link read
   * past this home.
   */
  home?: string;
}

export interface IRunnerUploadBudget {
  held: number;
}

export interface IRunnerTailBudget {
  held: number;
}

/** The proc reads and the scans that a runner process runs now. */
export interface IRunnerProcBudget {
  procs: number;
  finds: number;
}

/** Rejects ETIMEDOUT if `run` has not settled in `ms`: the runner answers every exec (review r1 F1). */
const answerBy = <T,>(run: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error(`no result in ${ms} ms`), { code: 'ETIMEDOUT', killed: false, signal: null }));
    }, ms);
    run.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

/** The slack past timeout + grace before a side that never settles is answered for. */
const ANSWER_SLACK_MS = 250;

const wireErrorOf = (error: unknown): IWireError => {
  const failed = error as IAgentExecError;
  const code = failed?.code;
  return {
    message: String(failed?.message ?? error).slice(0, MAX_ERROR_MESSAGE),
    // An errno name, a Node error code, or a file call's own code (S5c-2); another code is left out.
    ...(isWireErrorCode(code) ? { code } : {}),
    ...(typeof failed?.signal === 'string' ? { signal: failed.signal } : {}),
    ...(typeof failed?.killed === 'boolean' ? { killed: failed.killed } : {}),
  };
};

const bytesOf = (value: string | Buffer | undefined): Buffer =>
  value === undefined ? Buffer.alloc(0) : Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf-8');

/**
 * One connection to the server: the hello, the heartbeats, and the requests. Resolves when the connection ends. A
 * frame that breaks the protocol ends it with a log line.
 */
export const runRunnerSession = (socket: net.Socket, options: IRunnerSessionOptions): Promise<void> =>
  new Promise((resolve) => {
    // Every call that runs on the threadpool goes through the mount lanes; exec, processes, terminals and signals do not.
    const lanes = options.lanes ?? new FsLanes({ budgets: RUNNER_THREAD_BUDGETS, log: options.log });
    const tailLimit = options.tailLimit ?? RUNNER_THREAD_BUDGETS.tails;
    const rawSide = options.side ?? LOCAL_AGENT_SIDE;
    const side = lanedSide(rawSide, lanes);
    const deadAfterMs = options.deadAfterMs ?? DEAD_AFTER_MS;
    const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    const reader = new FrameReader();
    const open = new Set<number>();
    const streams = new RunnerStreamHost(side, (message) => send(message), wireErrorOf);
    const watches = new RunnerWatchHost(side, (message) => send(message), wireErrorOf, options.watchTickMs);
    let lastHeardAt = Date.now();
    let closed = false;

    const send = (message: object): void => {
      if (!closed) socket.write(encodeFrame(message));
    };
    const end = (reason: string | null): void => {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      streams.closeAll();
      watches.closeAll();
      // A write whose chunks never all came is dropped: its bytes are free. A running write frees its own when it settles.
      for (const upload of uploads.values()) {
        if (!upload.refused) budget.held -= upload.request.size ?? 0;
        upload.done();
      }
      uploads.clear();
      clearInterval(dead);
      if (reason) options.log('runner-protocol-error', { reason });
      socket.destroy();
      resolve();
    };
    const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
    const beat = setInterval(() => send({ t: 'hb' }), heartbeatMs);
    const dead = setInterval(() => {
      if (Date.now() - lastHeardAt >= deadAfterMs) end('the server is silent');
    }, Math.min(DEAD_CHECK_MS, heartbeatMs));

    const sendOutput = (id: number, fd: 1 | 2, bytes: Buffer): void => {
      for (let at = 0; at < bytes.length; at += MAX_CHUNK_BYTES) {
        send({ t: 'out', id, fd, b64: bytes.subarray(at, at + MAX_CHUNK_BYTES).toString('base64') });
      }
    };

    const runExec = async (request: IExecWire): Promise<void> => {
      const input = request.inputB64 !== undefined ? bytesOfBase64(request.inputB64) : request.input;
      const exec = {
        file: request.file,
        args: request.args,
        cwd: request.cwd,
        envBase: request.envBase,
        env: request.env,
        input,
        timeoutMs: request.timeoutMs,
        maxBuffer: request.maxBuffer,
        encoding: request.encoding,
      };
      // This process's own side runs the bounded exec (a group kill); a side given by a test is answered for.
      const run = options.side ? rawSide.exec(exec) : execBounded(exec, killGraceMs);
      try {
        const { stdout, stderr } = await answerBy(run, request.timeoutMs + killGraceMs + ANSWER_SLACK_MS);
        sendOutput(request.id, 1, bytesOf(stdout));
        sendOutput(request.id, 2, bytesOf(stderr));
        send({ t: 'res', id: request.id, ok: true });
      } catch (error) {
        const failed = error as IAgentExecError;
        sendOutput(request.id, 1, bytesOf(failed?.stdout));
        sendOutput(request.id, 2, bytesOf(failed?.stderr));
        send({ t: 'res', id: request.id, ok: false, err: wireErrorOf(error) });
      }
    };

    /**
     * The bytes of a write or confined create, until all `size` of them are in; then the call runs. `done` settles the
     * request's slot. A `refused` write keeps no bytes: its chunks are counted and dropped, then it is refused.
     */
    const uploads = new Map<number, { request: IFileWire; chunks: Buffer[]; got: number; done: () => void; refused: boolean }>();
    /** The declared bytes of the writes held or running, from their request to their answer, in this process. */
    const budget = options.uploadBudget ?? { held: 0 };

    const runFile = async (request: IFileWire, data: Buffer): Promise<void> => {
      try {
        const value = await runFileCall(side.files, request, data);
        if (request.call === 'read') {
          sendOutput(request.id, 1, Buffer.from(value as string, 'utf-8'));
          send({ t: 'res', id: request.id, ok: true });
        } else if (request.call === 'list') {
          // The count first, then the entries in chunks under the frame bound (review r1 (2)). The side bounds the count.
          const entries = value as IAgentDirEntry[];
          if (entries.length > AGENT_LIST_MAX_ENTRIES) throw listTooLarge(request.path, entries.length);
          send({ t: 'ls', id: request.id, count: entries.length });
          for (let at = 0; at < entries.length; at += MAX_LIST_CHUNK) {
            send({ t: 'ent', id: request.id, entries: entries.slice(at, at + MAX_LIST_CHUNK) });
          }
          send({ t: 'res', id: request.id, ok: true });
        } else {
          send(value === undefined ? { t: 'res', id: request.id, ok: true } : { t: 'res', id: request.id, ok: true, value });
        }
      } catch (error) {
        send({ t: 'res', id: request.id, ok: false, err: wireErrorOf(error) });
      }
    };

    /**
     * A file request: a call with bytes waits for its chunks; any other runs now. The server queues a write past
     * MAX_UPLOAD_BYTES_IN_FLIGHT, so one that comes anyway is a server fault: that write alone is refused, after its
     * chunks, and the connection stays (one bad write must not end every tab's terminal).
     */
    const fileRequest = (request: IFileWire): Promise<void> => {
      const size = request.size ?? 0;
      if (size === 0) return runFile(request, Buffer.alloc(0));
      const refused = budget.held + size > MAX_UPLOAD_BYTES_IN_FLIGHT;
      if (refused) options.log('runner-upload-refused', { id: request.id, size, held: budget.held, max: MAX_UPLOAD_BYTES_IN_FLIGHT });
      else budget.held += size;
      return new Promise((done) => uploads.set(request.id, { request, chunks: [], got: 0, done, refused }));
    };

    const fileChunk = (id: number, b64: string): void => {
      const upload = uploads.get(id);
      if (!upload) throw new ProtocolError(`file bytes for id ${id}, which takes none`);
      const bytes = fileChunkBytes(b64);
      const size = upload.request.size ?? 0;
      upload.got += bytes.length;
      if (upload.got > size) throw new ProtocolError(`file bytes past the size of request ${id}`);
      if (!upload.refused) upload.chunks.push(bytes);
      if (upload.got < size) return;
      uploads.delete(id);
      if (upload.refused) {
        const message = `the runner holds ${MAX_UPLOAD_BYTES_IN_FLIGHT} bytes of writes in flight`;
        send({ t: 'res', id, ok: false, err: { message, code: AGENT_UPLOAD_BUDGET_FULL } });
        upload.done();
        return;
      }
      void runFile(upload.request, Buffer.concat(upload.chunks)).finally(() => {
        budget.held -= size;
        upload.done();
      });
    };

    /** The tails this session reads now (S5c-4): the server sends at most MAX_TAILS; one more breaks the protocol. */
    const tails = new Set<number>();
    /** The tails this process reads now, in every session: past `tailLimit`, a tail is refused, never the connection. */
    const tailBudget = options.tailBudget ?? { held: 0 };
    /**
     * A path's real path, or the path when it cannot be read: off this thread and in the lane of its mount, so a home on
     * a mount that hangs holds a lane, never the thread (later_spawn_cwd_hung).
     */
    const realOrSelf = (target: string): Promise<string> => side.files.realpath(target).catch(() => target);
    /** The real path of this runner's home: the one `linkHome` it reads with. Made normal first: the side reads no other. */
    const ownHome = realOrSelf(path.resolve(options.home ?? os.homedir()));

    /** A tail on this runner's own side: its bytes on fd 1, then its facts. A refusal sends no byte. */
    const runTail = async (request: ITailWire): Promise<void> => {
      const { linkHome } = request.rule;
      if (linkHome !== undefined && (await realOrSelf(linkHome)) !== (await ownHome)) {
        options.log('runner-tail-refused', { id: request.id, reason: 'linkHome is not the runner home' });
        send({ t: 'res', id: request.id, ok: false, err: { message: 'the rule\'s linkHome is not this runner\'s home', code: 'EINVAL' } });
        return;
      }
      if (tailBudget.held >= tailLimit) {
        options.log('runner-tail-refused', { id: request.id, held: tailBudget.held, max: tailLimit });
        const message = `the runner reads ${tailLimit} tails now`;
        send({ t: 'res', id: request.id, ok: false, err: { message, code: AGENT_TAIL_BUDGET_FULL } });
        return;
      }
      tailBudget.held += 1;
      try {
        const tail = await side.files.tail(request.path, {
          offset: request.offset, maxBytes: request.maxBytes, rule: request.rule,
          ...(request.expect === undefined ? {} : { expect: request.expect }),
        });
        sendOutput(request.id, 1, tail.data);
        send({ t: 'res', id: request.id, ok: true, value: tailAnswerOf(tail) });
      } catch (error) {
        send({ t: 'res', id: request.id, ok: false, err: wireErrorOf(error) });
      } finally {
        tailBudget.held -= 1;
      }
    };

    /** The proc reads and scans this session runs now: the server sends at most MAX_PROCS and MAX_FINDS. */
    const procs = new Set<number>();
    const finds = new Set<number>();
    /** The ones this process runs now, in every session: past its limit, a call is refused, never the connection. */
    const procBudget = options.procBudget ?? { procs: 0, finds: 0 };
    const fullFinds = findLimitsOf(RUNNER_THREAD_BUDGETS.finds);
    const limits = { procs: options.procLimit ?? RUNNER_THREAD_BUDGETS.procs, finds: options.findLimit ?? fullFinds.finds };
    const environAtOnce = options.findEnvironAtOnce ?? fullFinds.environAtOnce;

    /** A proc read or a scan on this runner's own side, which applies the request's rule and the answer's bound. */
    const runProc = async (request: IProcWire | IProcFindWire): Promise<void> => {
      const row = request.op === 'proc' ? 'procs' : 'finds';
      if (procBudget[row] >= limits[row]) {
        options.log('runner-proc-refused', { id: request.id, op: request.op, held: procBudget[row], max: limits[row] });
        const message = `the runner runs ${limits[row]} ${request.op} calls now`;
        send({ t: 'res', id: request.id, ok: false, err: { message, code: AGENT_PROC_BUDGET_FULL } });
        return;
      }
      procBudget[row] += 1;
      try {
        const value = request.op === 'proc'
          ? await side.proc(agentProcRequestOf(request))
          : await side.procFind(agentProcFindRequestOf(request), { environAtOnce });
        send({ t: 'res', id: request.id, ok: true, value });
      } catch (error) {
        send({ t: 'res', id: request.id, ok: false, err: wireErrorOf(error) });
      } finally {
        procBudget[row] -= 1;
      }
    };

    const runSignal = async (request: ISignalWire): Promise<void> => {
      try {
        await side.signal({ pid: request.pid, signal: request.signal, group: request.group });
        send({ t: 'res', id: request.id, ok: true });
      } catch (error) {
        send({ t: 'res', id: request.id, ok: false, err: wireErrorOf(error) });
      }
    };

    socket.on('data', (chunk: Buffer) => {
      if (closed) return;
      lastHeardAt = Date.now();
      try {
        for (const frame of reader.push(chunk)) {
          const message = checkServerMessage(frame);
          if (message.t === 'hb') continue;
          if (message.t === 'open') {
            streams.open(message);
            continue;
          }
          if (message.t === 'win') {
            fileChunk(message.id, message.b64);
            continue;
          }
          if (message.t !== 'req') {
            streams.frame(message);
            continue;
          }
          if (open.has(message.id)) throw new ProtocolError(`id ${message.id} is already open`);
          if (open.size >= MAX_IN_FLIGHT) throw new ProtocolError(`more than ${MAX_IN_FLIGHT} requests in flight`);
          if (message.op === 'tail' && tails.size >= MAX_TAILS) throw new ProtocolError(`more than ${MAX_TAILS} tails in flight`);
          if (message.op === 'proc' && procs.size >= MAX_PROCS) throw new ProtocolError(`more than ${MAX_PROCS} proc reads in flight`);
          if (message.op === 'procFind' && finds.size >= MAX_FINDS) throw new ProtocolError(`more than ${MAX_FINDS} proc scans in flight`);
          open.add(message.id);
          let run: Promise<void>;
          if (message.op === 'tail') {
            const id = message.id;
            tails.add(id);
            run = runTail(message).finally(() => tails.delete(id));
          } else if (message.op === 'proc' || message.op === 'procFind') {
            const id = message.id;
            const held = message.op === 'proc' ? procs : finds;
            held.add(id);
            run = runProc(message).finally(() => held.delete(id));
          } else if (message.op === 'watch') run = watches.watch(message);
          else if (message.op === 'unwatch') run = Promise.resolve(watches.unwatch(message));
          else run = message.op === 'exec' ? runExec(message) : message.op === 'file' ? fileRequest(message) : runSignal(message);
          void run.finally(() => open.delete(message.id));
        }
      } catch (error) {
        end(error instanceof ProtocolError ? error.message : `bad frame: ${(error as Error).message}`);
      }
    });
    socket.on('error', () => end(null));
    socket.on('close', () => end(null));
    send({ t: 'hello', v: PROTOCOL_VERSION });
  });

/** The wait before the runner dials again: after a lost server, the runner's hello reaches a new one within this. */
export const RUNNER_REDIAL_MS = 1_000;

export interface IRunnerOptions extends IRunnerSessionOptions {
  /** The server's socket: /run/purplemux/agent.sock in a service-user install. */
  socketPath: string;
  /** The wait before the next dial after a connection ends or a dial fails. */
  retryMs?: number;
  /** The environment the process started with: its UV_THREADPOOL_SIZE sizes the thread budgets. Default process.env. */
  env?: TRunnerStartEnv;
}

/** The limits of a runner process, shared by every session it runs: its mount lanes, its tail limit, its proc limits. */
export interface IRunnerProcessLimits {
  lanes: FsLanes;
  tailLimit: number;
  procLimit: number;
  findLimit: number;
  findEnvironAtOnce: number;
}

/**
 * The limits for the pool the process started with (under tsx it is up before this runs): a small pool scales every row
 * down, so a class refuses sooner and the pool is never all held, and the runner logs runner-threadpool-small once.
 */
export const runnerProcessLimits = (env: TRunnerStartEnv, log: TRunnerProcessLog): IRunnerProcessLimits => {
  const threads = runnerThreads(env);
  if (threads.small) log('runner-threadpool-small', { size: threads.size, need: threads.need, budgets: threads.budgets });
  const finds = findLimitsOf(threads.budgets.finds);
  return {
    lanes: new FsLanes({ budgets: threads.budgets, log }),
    tailLimit: threads.budgets.tails,
    procLimit: threads.budgets.procs,
    findLimit: finds.finds,
    findEnvironAtOnce: finds.environAtOnce,
  };
};

/** Dials the server, runs a session, and dials again after it ends, until `stop`. */
export const startRunner = (options: IRunnerOptions): { stop: () => void } => {
  const uploadBudget: IRunnerUploadBudget = { held: 0 };
  const tailBudget: IRunnerTailBudget = { held: 0 };
  const procBudget: IRunnerProcBudget = { procs: 0, finds: 0 };
  const limits = runnerProcessLimits(options.env ?? process.env, options.log);
  const lanes = options.lanes ?? limits.lanes;
  const tailLimit = options.tailLimit ?? limits.tailLimit;
  const procLimit = options.procLimit ?? limits.procLimit;
  const findLimit = options.findLimit ?? limits.findLimit;
  const findEnvironAtOnce = options.findEnvironAtOnce ?? limits.findEnvironAtOnce;
  let stopped = false;
  let current: net.Socket | null = null;
  let retry: NodeJS.Timeout | null = null;
  const dial = (): void => {
    if (stopped) return;
    const socket = net.createConnection(options.socketPath);
    current = socket;
    let connected = false;
    socket.once('connect', () => {
      connected = true;
      options.log('runner-connected', { socket: options.socketPath });
      void runRunnerSession(socket, { ...options, uploadBudget, tailBudget, lanes, tailLimit, procBudget, procLimit, findLimit, findEnvironAtOnce }).then(again);
    });
    socket.once('error', (error) => {
      if (!connected) {
        options.log('runner-dial-failed', { socket: options.socketPath, code: (error as NodeJS.ErrnoException).code ?? 'error' });
        again();
      }
    });
  };
  const again = (): void => {
    current = null;
    if (!stopped) retry = setTimeout(dial, options.retryMs ?? RUNNER_REDIAL_MS);
  };
  dial();
  return {
    stop: () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      current?.destroy();
    },
  };
};
