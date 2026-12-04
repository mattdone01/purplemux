import net from 'net';
import { loadPeercred, type TPeerCredFn } from '@/lib/agent-side/peercred';
import { RunnerAgentSide, RunnerConnection, RUNNER_TIMINGS, type IRunnerTimings, type TRunnerLog } from '@/lib/agent-side/runner-side';
import { placeRunnerSocket, RunnerSocketRefused, type IRunnerSocketPlaceOptions } from '@/lib/agent-side/runner-socket';

// The runner socket and its gate (service-user mode, S5c; design §R2-D1, §R3c-3, the S5 Q1 ruling). The server
// listens with pauseOnConnect, and in the 'connection' callback, before any read, asks the kernel who the peer is
// (SO_PEERCRED through the addon). It accepts only the agents' uid, and only one runner at a time. The hello frame
// never gives identity. A refused peer is destroyed before any of its bytes is read.

/** The runner socket of a service-user install. */
export const RUNNER_SOCKET_PATH = '/run/purplemux/agent.sock';

/** The uid the gate accepts, from PMUX_AGENT_UID; or the reason the server must not listen. */
export const runnerGateUid = (value: string | undefined, ownUid: number): { uid: number } | { refused: string } => {
  if (!value || !/^\d+$/.test(value.trim())) return { refused: 'PMUX_AGENT_UID is not a uid' };
  const uid = Number(value.trim());
  if (!Number.isSafeInteger(uid)) return { refused: 'PMUX_AGENT_UID is not a uid' };
  if (uid === ownUid) return { refused: 'PMUX_AGENT_UID is the server\'s own uid' };
  return { uid };
};

export interface IRunnerServerOptions {
  /** A socket path, or an abstract name (a leading NUL) in tests. */
  path: string;
  allowedUid: number;
  peercred: TPeerCredFn;
  log: TRunnerLog;
  side?: RunnerAgentSide;
  timings?: IRunnerTimings;
  /** The checks of the socket's place (tests): the server's uid and the probe bound. */
  place?: IRunnerSocketPlaceOptions;
}

export interface IRunnerServer {
  readonly side: RunnerAgentSide;
  readonly server: net.Server;
  /**
   * Resolves once the socket listens. Rejects when its place refuses (a RunnerSocketRefused: the folder, a file that is
   * not a stale socket of this server, a live server; runner-socket.ts), when the listen fails, or on a close first.
   */
  readonly listening: Promise<void>;
  /**
   * The runner pids refused for their protocol version, each with its count of refused connections (#172 r2): the first
   * refusal of a pid is logged, and every later one, with its accept, is only counted.
   */
  versionRefusals(): ReadonlyMap<number, number>;
  close(): Promise<void>;
}

/** The most runner pids whose version refusals are counted; past it, the oldest pid is forgotten. */
export const MAX_VERSION_REFUSED_PIDS = 64;
const VERSION_REFUSAL = /^protocol version /;

/** The descriptor of an accepted socket; the handle is Node's internal Pipe (a test pins its type). */
export const socketFd = (socket: net.Socket): unknown => (socket as unknown as { _handle?: { fd?: unknown } })._handle?.fd;

/** Listens on `path` and serves one runner at a time through `side`. */
export const startRunnerServer = (options: IRunnerServerOptions): IRunnerServer => {
  const side = options.side ?? new RunnerAgentSide(options.log);
  const { log } = options;
  let current: RunnerConnection | null = null;
  let lastPid: number | null = null;
  // A runner of another protocol version redials every RUNNER_REDIAL_MS and is refused at each hello: one line per pid.
  const versionRefused = new Map<number, number>();
  const connectionLog = (pid: number): TRunnerLog => (event, fields) => {
    const reason = typeof fields.reason === 'string' ? fields.reason : '';
    if (event === 'runner-dropped' && VERSION_REFUSAL.test(reason)) {
      const seen = versionRefused.get(pid);
      versionRefused.delete(pid);
      versionRefused.set(pid, (seen ?? 0) + 1);
      if (versionRefused.size > MAX_VERSION_REFUSED_PIDS) versionRefused.delete(versionRefused.keys().next().value as number);
      if (seen !== undefined) return;
      log(event, { ...fields, note: 'logged once for this runner pid; its later version refusals are counted, not logged' });
      return;
    }
    log(event, fields);
  };

  const refuse = (socket: net.Socket, reason: string, cred: { uid?: number; gid?: number; pid?: number } = {}): void => {
    log('runner-refused', { uid: cred.uid ?? null, gid: cred.gid ?? null, pid: cred.pid ?? null, reason });
    socket.destroy();
  };

  // Synchronous to the end: the peer is judged before any await or resume, so none of its bytes is read first.
  const onConnection = (socket: net.Socket): void => {
    const fd = socketFd(socket);
    if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) {
      refuse(socket, 'no descriptor');
      return;
    }
    let cred;
    try {
      cred = options.peercred(fd);
    } catch (error) {
      refuse(socket, `peer credentials: ${(error as Error).message}`);
      return;
    }
    if (!cred || cred.uid !== options.allowedUid) {
      refuse(socket, 'uid', cred ?? {});
      return;
    }
    if (current?.isOpen) {
      refuse(socket, `a runner is connected (pid ${current.pid})`, cred);
      return;
    }
    // A pid already refused for its version is most likely the same process, so the same version: its accept is not
    // logged now. If the runner reaches ready, the accept is logged then and the pid leaves the count.
    if (!versionRefused.has(cred.pid)) log('runner-accepted', { pid: cred.pid, uid: cred.uid });
    if (lastPid !== null && lastPid !== cred.pid) log('runner-change', { oldPid: lastPid, newPid: cred.pid });
    lastPid = cred.pid;
    const connection = new RunnerConnection(socket, cred.pid, connectionLog(cred.pid), options.timings ?? RUNNER_TIMINGS);
    current = connection;
    connection.onReady(() => {
      // A ready runner speaks this version: a pid refused before is another process now (pid reuse) or the same one
      // upgraded. Its count ends, and the accept line the refusal held back is logged here (#172 r3 (d)).
      if (versionRefused.delete(cred.pid)) {
        log('runner-accepted', { pid: cred.pid, uid: cred.uid, note: 'ready after earlier version refusals of this pid' });
      }
      side.attach(connection);
    });
    connection.onClose(() => {
      side.detach(connection);
      if (current === connection) current = null;
    });
    socket.resume();
  };

  const server = net.createServer({ pauseOnConnect: true }, onConnection);
  const listened = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve());
    server.once('error', reject);
  });
  // An error after the listen (EMFILE on accept, say) is logged, never thrown: the server keeps its service.
  server.on('error', (error: NodeJS.ErrnoException) => log('runner-server-error', { code: error.code ?? 'error', message: error.message }));
  // 0666, as §R2-D1 says: the agents' user must connect, and the uid gate is the only gate. A socket on disk listens
  // only after its place passes (runner-socket.ts: the 0755 folder, a stale socket removed, a live one refused). An
  // abstract socket (tests) has no mode and no place.
  const onDisk = !options.path.startsWith('\0');
  let closing = false;
  const listening = (onDisk ? placeRunnerSocket(options.path, log, options.place) : Promise.resolve()).then(() => {
    if (closing) throw new RunnerSocketRefused('ECANCELED', `${options.path}: the server closed before it listened`);
    server.listen({ path: options.path, readableAll: onDisk, writableAll: onDisk });
    return listened;
  });
  return {
    side,
    server,
    listening,
    versionRefusals: () => new Map(versionRefused),
    close: () =>
      new Promise((resolve) => {
        closing = true;
        current?.close('server closing');
        server.close(() => resolve());
      }),
  };
};

/**
 * The runner server of a service-user install, from the environment: PMUX_AGENT_UID and the addon. Returns null, with
 * a `runner-gate-unavailable` log line and no listener, when the uid is not usable or the addon does not load.
 */
export const startServiceUserRunnerServer = (
  log: TRunnerLog,
  env: Readonly<Record<string, string | undefined>> = process.env,
  load: () => TPeerCredFn | null = loadPeercred,
  path: string = RUNNER_SOCKET_PATH,
): IRunnerServer | null => {
  const gate = runnerGateUid(env.PMUX_AGENT_UID, process.getuid?.() ?? -1);
  if ('refused' in gate) {
    log('runner-gate-unavailable', { reason: gate.refused });
    return null;
  }
  const peercred = load();
  if (!peercred) {
    log('runner-gate-unavailable', { reason: 'the peer-credential addon does not load' });
    return null;
  }
  return startRunnerServer({ path, allowedUid: gate.uid, peercred, log });
};
