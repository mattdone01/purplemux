import net from 'net';
import { execBounded, LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import {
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
  PROTOCOL_VERSION,
  ProtocolError,
  type IExecWire,
  type ISignalWire,
  type IWireError,
} from '@/lib/agent-side/protocol';
import { RunnerStreamHost } from '@/lib/agent-side/runner-stream-host';
import type { IAgentExecError, IAgentSide } from '@/lib/agent-side/types';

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

/** An errno name or a Node error code that the protocol carries; another code is left out. */
const SENDABLE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const wireErrorOf = (error: unknown): IWireError => {
  const failed = error as IAgentExecError;
  const code = failed?.code;
  return {
    message: String(failed?.message ?? error).slice(0, MAX_ERROR_MESSAGE),
    ...(typeof code === 'number' && Number.isSafeInteger(code) ? { code } : {}),
    ...(typeof code === 'string' && SENDABLE_CODE.test(code) ? { code } : {}),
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
    const side = options.side ?? LOCAL_AGENT_SIDE;
    const deadAfterMs = options.deadAfterMs ?? DEAD_AFTER_MS;
    const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
    const reader = new FrameReader();
    const open = new Set<number>();
    const streams = new RunnerStreamHost(side, (message) => send(message), wireErrorOf);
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
      const run = options.side ? side.exec(exec) : execBounded(exec, killGraceMs);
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
          if (message.t !== 'req') {
            streams.frame(message);
            continue;
          }
          if (open.has(message.id)) throw new ProtocolError(`id ${message.id} is already open`);
          if (open.size >= MAX_IN_FLIGHT) throw new ProtocolError(`more than ${MAX_IN_FLIGHT} requests in flight`);
          open.add(message.id);
          const run = message.op === 'exec' ? runExec(message) : runSignal(message);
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

export interface IRunnerOptions extends IRunnerSessionOptions {
  /** The server's socket: /run/purplemux/agent.sock in a service-user install. */
  socketPath: string;
  /** The wait before the next dial after a connection ends or a dial fails. */
  retryMs?: number;
}

/** Dials the server, runs a session, and dials again after it ends, until `stop`. */
export const startRunner = (options: IRunnerOptions): { stop: () => void } => {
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
      void runRunnerSession(socket, options).then(again);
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
    if (!stopped) retry = setTimeout(dial, options.retryMs ?? 1_000);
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
