import { IncomingMessage } from 'http';
import { WebSocket } from 'ws';
import { agentSide } from '@/lib/agent-side';
import type { IAgentDisposable, IAgentPty } from '@/lib/agent-side/types';
import {
  createSession,
  killSession,
  defaultSessionName,
  exitCopyMode,
  sessionPresence,
  listPasteBuffers,
  readPasteBuffer,
  deletePasteBuffer,
  refreshRemoteConfig,
} from './tmux';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { withRecordedTerminalInput } from '@/lib/terminal-input';
import {
  encodeStdout,
  encodeInputError,
  encodeSelectionText,
  MSG_SELECTION_ARM,
  MSG_SELECTION_COPY,
  TAB_RESTARTING_CODE,
  TAB_RESTARTING_REASON,
} from '@/lib/terminal-protocol';
import { createSelectionTracker } from '@/lib/terminal-selection';
import { isSessionRestarting } from '@/lib/tab-lifecycle';
import { reconcileTabCwd } from '@/lib/layout-store';
import { createLogger } from '@/lib/logger';
import { sessionUsesTypedDelivery } from '@/lib/agent-prompt-delivery';
import { remoteTmuxCommand, sshArgv } from '@/lib/remote-host';
import { sessionHostOf } from '@/lib/session-host';
import { createStdinTypedWriter } from '@/lib/stdin-typed-writer';
import { TMUX_SOCKET } from '@/lib/tmux-socket';

const log = createLogger('terminal');

const MSG_STDIN = 0x00;
const MSG_RESIZE = 0x02;
const MSG_HEARTBEAT = 0x03;
const MSG_KILL_SESSION = 0x04;
const MSG_WEB_STDIN = 0x05;

const MAX_CONNECTIONS = 32;
const HEARTBEAT_INTERVAL = 30_000;
const HEARTBEAT_TIMEOUT = 90_000;
const BACKPRESSURE_HIGH = 1024 * 1024;
const BACKPRESSURE_LOW = 256 * 1024;
const THROTTLE_WINDOW_MS = 500;
const THROTTLE_FLUSH_INTERVAL_MS = 250;

/**
 * An attach (ssh, or a local tmux client) ended or could not start while the
 * session may still run (ADR-0022, review r1 B1; ADR-0028 §12). Not 1000: the
 * client reads 1000 as the session's end and closes the tab, which reaps the
 * work. Not 1011: the client reads that as "not found" and restarts the
 * session. Any other code is a disconnect the client retries with backoff.
 */
export const REMOTE_ATTACH_LOST_CODE = 4001;
const textDecoder = new TextDecoder();

// The server selects its tmux socket at process start. Keep that server-owned value for the PTY
// attach client without broadening the shell allowlist or accepting a socket from the browser. The attach starts from
// the agent side's login-shell environment (envBase 'shell'); this is the one change on top of it. Through the runner
// (service-user mode) nothing is added: the runner's own execs find tmux by the runner's environment, which leaves
// TMUX_TMPDIR unset (its unit, and its start guard), so the attach must not name the SERVER's folder (S8a-4 ruling).
const terminalAttachEnv = (): Record<string, string> =>
  agentSide().kind !== 'runner' && PRISTINE_ENV.TMUX_TMPDIR ? { TMUX_TMPDIR: PRISTINE_ENV.TMUX_TMPDIR } : {};

interface IActiveConnection {
  ws: WebSocket;
  pty: IAgentPty;
  sessionName: string;
  /** The remote host of the session; null for a local one. */
  remoteHost: string | null;
  clientId: string | null;
  heartbeatTimer: ReturnType<typeof setInterval>;
  cleaned: boolean;
  detaching: boolean;
  disposables: IAgentDisposable[];
  backpressurePaused: boolean;
  capturePaused: boolean;
  currentCols: number;
  currentRows: number;
  throttleUntil: number;
  throttleBuffer: string;
  throttleInterval: ReturnType<typeof setInterval> | null;
}

const globalStore = globalThis as unknown as {
  __purplemux_terminal_connections?: Map<WebSocket, IActiveConnection>;
  __purplemux_terminal_output_ts?: Map<string, number>;
};

const connections = globalStore.__purplemux_terminal_connections ??= new Map<WebSocket, IActiveConnection>();
const terminalOutputTimestamps = globalStore.__purplemux_terminal_output_ts ??= new Map<string, number>();

export const getLastTerminalOutput = (sessionName: string): number | undefined =>
  terminalOutputTimestamps.get(sessionName);

/** A remote session attaches through `ssh -tt <host> tmux … attach-session` (ADR-0022 §10). */
const attachToSession = (sessionName: string, cols: number, rows: number, host: string | null = null): IAgentPty => {
  const [file, args] = host
    ? ['ssh', sshArgv(host, remoteTmuxCommand(['-u', 'attach-session', '-t', sessionName]), { tty: true })]
    : ['tmux', ['-u', '-L', TMUX_SOCKET, 'attach-session', '-t', sessionName]];
  return agentSide().pty({
    file,
    args,
    name: 'xterm-256color',
    cols,
    rows,
    envBase: 'shell',
    env: terminalAttachEnv(),
  });
};

const cleanup = (conn: IActiveConnection, sessionExited = false) => {
  if (conn.cleaned) return;
  conn.cleaned = true;
  terminalOutputTimestamps.delete(conn.sessionName);

  clearInterval(conn.heartbeatTimer);
  if (conn.throttleInterval) {
    clearInterval(conn.throttleInterval);
    conn.throttleInterval = null;
  }
  conn.throttleBuffer = '';

  for (const d of conn.disposables) {
    d.dispose();
  }
  conn.disposables = [];

  if (sessionExited && conn.ws.readyState === WebSocket.OPEN) {
    conn.ws.close(1000, 'Session exited');
  }

  try {
    conn.pty.destroy();
  } catch {
    // PTY already exited
  }

  connections.delete(conn.ws);
};


/**
 * An attach ended (review r1 B1; ADR-0028 §12). The attach's exit proves
 * nothing about the session: ssh exits when the connection drops, a tmux
 * client is killed, and `tab restart` kills the session it is about to
 * recreate. 1000 makes the web client close the tab, so it goes out only when
 * tmux says the session is gone and no restart of the tab is open, asked at the
 * exit and again after the presence probe. A restart is 4002; anything else is
 * a lost attach the client retries (4001).
 */
const endAttach = async (conn: IActiveConnection, exitCode: number, signal?: number): Promise<void> => {
  if (conn.detaching) {
    cleanup(conn);
    return;
  }
  const closeRestarting = () => {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.close(TAB_RESTARTING_CODE, TAB_RESTARTING_REASON);
    cleanup(conn);
  };
  if (isSessionRestarting(conn.sessionName)) {
    closeRestarting();
    return;
  }
  const presence = await sessionPresence(conn.sessionName, { reuseHostUnknown: true }).catch(() => 'unknown' as const);
  if (conn.cleaned) return;
  if (isSessionRestarting(conn.sessionName)) {
    closeRestarting();
    return;
  }
  if (presence === 'absent') {
    cleanup(conn, true);
    return;
  }
  log.warn({ session: conn.sessionName, host: conn.remoteHost, exitCode, signal, presence }, 'attach ended while the session may still run; the client will retry');
  if (conn.ws.readyState === WebSocket.OPEN) conn.ws.close(REMOTE_ATTACH_LOST_CODE, conn.remoteHost ? 'Remote attach lost' : 'Attach lost');
  cleanup(conn);
};

export const pauseSession = (sessionName: string): { cols: number; rows: number } | null => {
  for (const conn of connections.values()) {
    if (conn.sessionName === sessionName && !conn.cleaned) {
      if (conn.capturePaused) return null;
      conn.capturePaused = true;
      return { cols: conn.currentCols, rows: conn.currentRows };
    }
  }
  return null;
};

export const resumeSession = (sessionName: string): void => {
  for (const conn of connections.values()) {
    if (conn.sessionName === sessionName && !conn.cleaned) {
      if (!conn.capturePaused) return;
      conn.capturePaused = false;
      return;
    }
  }
};

export const resizeSessionPty = (sessionName: string, cols: number, rows: number): void => {
  for (const conn of connections.values()) {
    if (conn.sessionName === sessionName && !conn.cleaned) {
      conn.pty.resize(cols, rows);
      return;
    }
  }
};

export const getActiveSessionSize = (sessionName: string): { cols: number; rows: number } | null => {
  for (const conn of connections.values()) {
    if (conn.sessionName === sessionName && !conn.cleaned) {
      return { cols: conn.currentCols, rows: conn.currentRows };
    }
  }
  return null;
};

export const gracefulShutdown = (): Promise<void> => {
  if (connections.size === 0) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let remaining = 0;
    const timer = setTimeout(resolve, 2000);
    const done = () => {
      if (--remaining <= 0) {
        clearTimeout(timer);
        resolve();
      }
    };

    connections.forEach((conn) => {
      if (conn.cleaned) return;
      conn.cleaned = true;
      conn.detaching = true;
      terminalOutputTimestamps.delete(conn.sessionName);

      clearInterval(conn.heartbeatTimer);
      if (conn.throttleInterval) {
        clearInterval(conn.throttleInterval);
        conn.throttleInterval = null;
      }

      if (conn.ws.readyState === WebSocket.OPEN) {
        conn.ws.close(1001, 'Server shutting down');
      }

      remaining++;
      // Wait for onExit callback — ensures native ThreadSafeFunction is fully drained
      conn.pty.onExit(() => done());

      // Kill PTY without disposing existing onData/onExit disposables.
      // kill → native exit event → onExit callback above → done.
      // Existing onData disposable is ignored because cleaned=true.
      try {
        conn.pty.destroy();
      } catch {
        done();
      }

      connections.delete(conn.ws);
    });

    if (remaining === 0) {
      clearTimeout(timer);
      resolve();
    }
  });
};

export const handleConnection = async (ws: WebSocket, request: IncomingMessage, sessionId: string | null) => {
  const url = new URL(request.url || '', 'http://localhost');
  const clientId = url.searchParams.get('clientId');
  const urlCols = parseInt(url.searchParams.get('cols') || '', 10);
  const urlRows = parseInt(url.searchParams.get('rows') || '', 10);

  connections.forEach((conn, key) => {
    if (key.readyState === WebSocket.CLOSED || key.readyState === WebSocket.CLOSING) {
      cleanup(conn);
    }
  });

  if (clientId) {
    connections.forEach((conn) => {
      if (conn.clientId === clientId && !conn.cleaned) {
        log.debug(`replacing existing connection for clientId: ${clientId}`);
        conn.detaching = true;
        cleanup(conn);
      }
    });
  }

  if (connections.size >= MAX_CONNECTIONS) {
    // Close frames may arrive late during workspace switch, temporarily exceeding the limit.
    // Evict oldest connections to accommodate the new one.
    const toEvict = connections.size - MAX_CONNECTIONS + 1;
    let evicted = 0;
    for (const [oldWs, oldConn] of connections) {
      if (evicted >= toEvict) break;
      log.debug(`evicting stale connection for session: ${oldConn.sessionName}`);
      oldConn.detaching = true;
      cleanup(oldConn);
      if (oldWs.readyState === WebSocket.OPEN || oldWs.readyState === WebSocket.CONNECTING) {
        oldWs.close(1001, 'Replaced by new connection');
      }
      evicted++;
    }
  }

  if (connections.size >= MAX_CONNECTIONS) {
    log.warn(`connection rejected: max connections (${MAX_CONNECTIONS}) reached`);
    ws.close(1013, 'Max connections exceeded');
    return;
  }

  const pending = { resize: null as { cols: number; rows: number } | null };
  let ptyProcess: IAgentPty | null = null;
  let conn: IActiveConnection | null = null;
  let lastHeartbeat = Date.now();
  let sessionName = '';
  let inputQueue = Promise.resolve();
  const writeStdin = createStdinTypedWriter({
    write: (data) => { ptyProcess?.write(data); },
    usesTyped: () => sessionUsesTypedDelivery(sessionName),
  });
  let currentCols = 80;
  let currentRows = 24;
  const selection = createSelectionTracker({
    list: () => listPasteBuffers(sessionName),
    read: (name) => readPasteBuffer(sessionName, name),
    remove: (name) => deletePasteBuffer(sessionName, name),
  });

  const parseMessage = (raw: Buffer | ArrayBuffer) => {
    const data = new Uint8Array(
      raw instanceof ArrayBuffer ? raw : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength),
    );
    if (data.length === 0) return;
    return { type: data[0], payload: data.slice(1) };
  };

  const handleMessage = (raw: Buffer | ArrayBuffer) => {
    const msg = parseMessage(raw);
    if (!msg) return;

    if (!ptyProcess) {
      if (msg.type === MSG_RESIZE && msg.payload.length >= 4) {
        const view = new DataView(msg.payload.buffer, msg.payload.byteOffset, msg.payload.byteLength);
        pending.resize = { cols: view.getUint16(0), rows: view.getUint16(2) };
      } else if ((msg.type === MSG_STDIN || msg.type === MSG_WEB_STDIN) && msg.payload.length > 0) {
        log.warn({ sessionName }, 'terminal input refused before tmux attachment completed');
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeInputError('Terminal is still attaching. Input was not sent; retry after terminal output appears.'));
        }
      }
      return;
    }

    switch (msg.type) {
      case MSG_STDIN:
      case MSG_WEB_STDIN: {
        const data = textDecoder.decode(msg.payload);
        if (!data) break;
        const prior = inputQueue;
        inputQueue = withRecordedTerminalInput(sessionName, data, async () => {
          if (conn?.cleaned || ws.readyState !== WebSocket.OPEN) return;
          if (msg.type === MSG_WEB_STDIN) await exitCopyMode(sessionName);
          await writeStdin(data);
        }, prior).catch((err) => {
          log.warn({ err, sessionName }, 'terminal input refused or delivery uncertain');
          if (ws.readyState === WebSocket.OPEN) ws.send(encodeInputError('Terminal input was not confirmed. Pending activity is retained; check the terminal before retrying.'));
        });
        break;
      }
      case MSG_RESIZE: {
        if (msg.payload.length >= 4) {
          const view = new DataView(msg.payload.buffer, msg.payload.byteOffset, msg.payload.byteLength);
          const newCols = view.getUint16(0);
          const newRows = view.getUint16(2);
          if (newCols > 0 && newRows > 0) {
            if (conn) {
              const sizeChanged = conn.currentCols !== newCols || conn.currentRows !== newRows;
              conn.currentCols = newCols;
              conn.currentRows = newRows;
              if (!conn.capturePaused) {
                ptyProcess.resize(newCols, newRows);
                if (sizeChanged) startThrottleWindow('resize');
              }
            } else {
              ptyProcess.resize(newCols, newRows);
            }
          }
        }
        break;
      }
      case MSG_SELECTION_ARM: {
        // In the input queue: the drag's own mouse reports wait until the buffers are noted.
        inputQueue = inputQueue.then(() => selection.arm()).catch(() => {});
        break;
      }
      case MSG_SELECTION_COPY: {
        if (msg.payload.length < 4) break;
        const requestId = new DataView(msg.payload.buffer, msg.payload.byteOffset, msg.payload.byteLength).getUint32(0);
        // After the queued input: the mouse-up that ends the drag is written before the wait starts.
        void inputQueue
          .then(() => selection.take())
          .catch(() => '')
          .then((text) => {
            if (ws.readyState === WebSocket.OPEN) ws.send(encodeSelectionText(requestId, text));
          });
        break;
      }
      case MSG_HEARTBEAT: {
        lastHeartbeat = Date.now();
        ws.send(new Uint8Array([MSG_HEARTBEAT]));
        break;
      }
      case MSG_KILL_SESSION: {
        log.debug(`kill session requested: ${sessionName}`);
        killSession(sessionName).catch((err) => {
          log.error(`kill session failed: ${err instanceof Error ? err.message : err}`);
        });
        break;
      }
    }
  };

  ws.on('message', handleMessage);
  ws.on('close', () => {
    if (!conn) return;
    conn.detaching = true;
    cleanup(conn);
  });
  ws.on('error', (err) => {
    log.error(`websocket error: ${err.message}`);
    if (!conn) return;
    conn.detaching = true;
    cleanup(conn);
  });

  let remoteHost: string | null = null;
  if (sessionId) {
    sessionName = sessionId;
    // No probe, no attach and no cwd reconcile while the tab restarts: no keystroke may reach the session
    // while the server types its launch, and no recreate may race the restart's reap (ADR-0028 §12).
    if (isSessionRestarting(sessionId)) {
      ws.close(TAB_RESTARTING_CODE, TAB_RESTARTING_REASON);
      return;
    }
    remoteHost = await sessionHostOf(sessionId);
    const presence = await sessionPresence(sessionId, { reuseHostUnknown: true });
    if (presence === 'unknown') {
      // A remote host that did not answer, or (service-user mode) no runner to ask: the session may still run.
      log.warn({ sessionName, host: remoteHost }, remoteHost ? 'remote host did not answer; the client will retry' : 'no runner answered; the client will retry');
      ws.close(REMOTE_ATTACH_LOST_CODE, remoteHost ? 'Remote host unreachable' : 'Runner unavailable');
      return;
    }
    if (presence === 'absent') {
      log.warn(`session not found: ${sessionName}`);
      await reconcileTabCwd(sessionName).catch((err) => {
        log.warn(`reconcile cwd failed: ${err instanceof Error ? err.message : err}`);
      });
      ws.close(1011, 'Session not found');
      return;
    }
    // A remote tmux server may have outlived this server's restart: its first attach re-reads this tmux.conf.
    if (remoteHost) await refreshRemoteConfig(remoteHost);
    if (ws.readyState !== WebSocket.OPEN) return;
    currentCols = urlCols > 0 ? urlCols : (pending.resize?.cols || 80);
    currentRows = urlRows > 0 ? urlRows : (pending.resize?.rows || 24);
    try {
      ptyProcess = attachToSession(sessionName, currentCols, currentRows, remoteHost);
    } catch (err) {
      log.error(`tmux attach failed: ${err instanceof Error ? err.message : err}`);
      ws.close(1011, 'Session attach failed');
      return;
    }
  } else {
    sessionName = defaultSessionName();
    currentCols = urlCols > 0 ? urlCols : (pending.resize?.cols || 80);
    currentRows = urlRows > 0 ? urlRows : (pending.resize?.rows || 24);
    try {
      await createSession(sessionName, currentCols, currentRows);
      if (ws.readyState !== WebSocket.OPEN) return;
      ptyProcess = attachToSession(sessionName, currentCols, currentRows);
    } catch (err) {
      log.error(`tmux session creation failed: ${err instanceof Error ? err.message : err}`);
      ws.close(1011, 'Session create failed');
      return;
    }
  }

  if (pending.resize && pending.resize.cols > 0 && pending.resize.rows > 0) {
    currentCols = pending.resize.cols;
    currentRows = pending.resize.rows;
    ptyProcess.resize(currentCols, currentRows);
  }

  const heartbeatTimer = setInterval(() => {
    if (conn && Date.now() - lastHeartbeat > HEARTBEAT_TIMEOUT) {
      conn.detaching = true;
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1001, 'Heartbeat timeout');
      }
      cleanup(conn);
    }
  }, HEARTBEAT_INTERVAL);

  conn = {
    ws,
    pty: ptyProcess,
    sessionName,
    remoteHost,
    clientId,
    heartbeatTimer,
    cleaned: false,
    detaching: false,
    disposables: [],
    backpressurePaused: false,
    capturePaused: false,
    currentCols,
    currentRows,
    throttleUntil: 0,
    throttleBuffer: '',
    throttleInterval: null,
  };

  connections.set(ws, conn);

  const ptyPid = ptyProcess.pid;

  const sendStdout = (data: string) => {
    ws.send(encodeStdout(data));

    if (ws.bufferedAmount > BACKPRESSURE_HIGH && !conn.backpressurePaused) {
      conn.backpressurePaused = true;
      ptyProcess!.pause();
    } else if (ws.bufferedAmount < BACKPRESSURE_LOW && conn.backpressurePaused) {
      conn.backpressurePaused = false;
      ptyProcess!.resume();
    }
  };

  const flushThrottleBuffer = () => {
    if (conn.throttleBuffer.length === 0) return;
    sendStdout(conn.throttleBuffer);
    conn.throttleBuffer = '';
  };

  // tmux pane reflow는 새 사이즈로 재렌더링하면서 중간 frame들을 빠르게 보냄.
  // 이 동안 데이터를 모아서 일정 간격으로만 flush해 화면 떨림을 줄임.
  const startThrottleWindow = (reason: string) => {
    const now = Date.now();
    const wasActive = now < conn.throttleUntil;
    const newEnd = now + THROTTLE_WINDOW_MS;
    if (newEnd <= conn.throttleUntil) return;
    conn.throttleUntil = newEnd;
    if (!wasActive) {
      log.debug(`[throttle] window started ${THROTTLE_WINDOW_MS}ms reason=${reason} session=${sessionName} pid=${ptyPid}`);
    }
    if (conn.throttleInterval) return;
    conn.throttleInterval = setInterval(() => {
      flushThrottleBuffer();
      if (Date.now() < conn.throttleUntil) return;
      clearInterval(conn.throttleInterval!);
      conn.throttleInterval = null;
      log.debug(`[throttle] window ended session=${sessionName} pid=${ptyPid}`);
    }, THROTTLE_FLUSH_INTERVAL_MS);
  };

  startThrottleWindow('initial');

  conn.disposables.push(
    ptyProcess.onData((data: string) => {
      if (conn.cleaned || ws.readyState !== WebSocket.OPEN) return;
      terminalOutputTimestamps.set(sessionName, Date.now());
      if (conn.capturePaused) return;

      if (Date.now() < conn.throttleUntil) {
        conn.throttleBuffer += data;
        return;
      }
      sendStdout(data);
    }),
  );

  conn.disposables.push(
    ptyProcess.onExit(({ exitCode, signal }) => {
      if (conn.cleaned) return;
      log.debug(
        `pty exited (pid: ${ptyProcess!.pid}, code: ${exitCode}, signal: ${signal}, detaching: ${conn.detaching})`,
      );
      void endAttach(conn, exitCode, signal);
    }),
  );
};
