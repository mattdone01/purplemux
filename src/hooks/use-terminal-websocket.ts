import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { nanoid } from 'nanoid';
import type { TConnectionStatus, TDisconnectReason } from '@/types/terminal';
import {
  MSG_STDOUT,
  MSG_INPUT_ERROR,
  MSG_HEARTBEAT,
  MSG_SELECTION_TEXT,
  encodeStdin,
  encodeSelectionArm,
  encodeSelectionCopy,
  decodeSelectionText,
  encodeWebStdin,
  encodeResize,
  encodeHeartbeat,
  decodeMessage,
  TAB_RESTARTING_CODE,
} from '@/lib/terminal-protocol';
import { shouldPromptMobileReloadRecovery } from '@/lib/ws-reload-recovery';

const RECONNECT_DELAYS = [1000, 2000, 4000, 8000, 16000];
const MAX_RETRIES = 5;
const HEARTBEAT_INTERVAL = 30_000;
const CLIENT_ID_PREFIX = 'pt-ws-cid-';
export const RESTART_RETRY_DELAY_MS = 1_000;
/**
 * The cap of terminalCloseAction on 4002 retries in a row (ADR-0028 §12). It never fires in the hook: a 4002 comes only
 * after an open, and the open starts the count again (terminalSocketStep). The server bounds a restart instead: it sends
 * 4002 only while the restart is open, for at most RESTART_WINDOW_MS (src/lib/tab-lifecycle.ts, 120 s).
 */
export const MAX_RESTART_RETRIES = 120;
/** The server waits up to 1.2 s for tmux to copy the drag; this covers that and the round trip. */
export const SELECTION_REQUEST_TIMEOUT_MS = 2_500;

/**
 * Selection requests in flight on one socket, by request id. Each resolves once: with the
 * server's text, or with '' on a timeout or when the socket goes away.
 */
export const createSelectionRequests = (timeoutMs = SELECTION_REQUEST_TIMEOUT_MS) => {
  const pending = new Map<number, { resolve: (text: string) => void; timer: ReturnType<typeof setTimeout> }>();
  let nextId = 1;

  const settle = (requestId: number, text: string) => {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(text);
  };

  return {
    /** A new request id and the promise its reply resolves. */
    open: (): { requestId: number; text: Promise<string> } => {
      const requestId = nextId;
      nextId = nextId >= 0xffffffff ? 1 : nextId + 1;
      const text = new Promise<string>((resolve) => {
        const timer = setTimeout(() => settle(requestId, ''), timeoutMs);
        pending.set(requestId, { resolve, timer });
      });
      return { requestId, text };
    },
    settle,
    /** Every open request resolves with '' (the socket closed or was replaced). */
    clear: () => {
      for (const requestId of [...pending.keys()]) settle(requestId, '');
    },
    get size() {
      return pending.size;
    },
  };
};

export type TTerminalCloseAction =
  | { kind: 'session-ended' }
  | { kind: 'disconnected'; reason: Exclude<TDisconnectReason, null> }
  /** `restart`: a 4002 retry, counted apart so it spends none of the backoff budget. */
  | { kind: 'retry'; delay: number; restart: boolean }
  | { kind: 'exhausted' };

/**
 * What a terminal socket close means. 1000 is the only code that ends the
 * session (the caller closes the tab); 4002 is a restarting tab, re-attached
 * every second without spending the backoff budget (ADR-0028 §12).
 */
export const terminalCloseAction = (code: number, retries: number, restartRetries: number): TTerminalCloseAction => {
  if (code === 1000) return { kind: 'session-ended' };
  if (code === 1011) return { kind: 'disconnected', reason: 'session-not-found' };
  if (code === 1013) return { kind: 'disconnected', reason: 'max-connections' };
  if (code === TAB_RESTARTING_CODE && restartRetries < MAX_RESTART_RETRIES) {
    return { kind: 'retry', delay: RESTART_RETRY_DELAY_MS, restart: true };
  }
  if (retries < MAX_RETRIES) return { kind: 'retry', delay: RECONNECT_DELAYS[retries] ?? 16000, restart: false };
  return { kind: 'exhausted' };
};

/** The retry counts of one terminal: the backoff budget and the 4002 restart count (ADR-0028 §12). */
export interface ITerminalRetryCounts {
  retries: number;
  restartRetries: number;
}

export const NO_RETRIES: ITerminalRetryCounts = Object.freeze({ retries: 0, restartRetries: 0 });

export type TTerminalSocketEvent = { kind: 'open' } | { kind: 'close'; code: number };

/**
 * The longest a terminal's socket can fail to open before the terminal gives up: the sum of the backoff waits (31 s).
 * Only a socket that never opens spends it: a server that does not listen, or an upgrade that fails (a 401 after the
 * sign-in lapsed, a proxy). A deploy that restarts the server must have it listening again inside this.
 */
export const TERMINAL_UNOPENED_WINDOW_MS = RECONNECT_DELAYS.slice(0, MAX_RETRIES).reduce((sum, ms) => sum + ms, 0);

/**
 * One socket event and the counts after it (the hook's onopen and onclose apply it). An open starts both counts again:
 * the server answered, so a close after an open never spends the backoff budget. A 4001 (the runner, or a remote host,
 * is not there yet) is thus retried every second until the attach holds, and a runner restart under a live server
 * never makes a terminal give up. A close of a socket that never opened spends the budget (TERMINAL_UNOPENED_WINDOW_MS).
 */
export function terminalSocketStep(counts: ITerminalRetryCounts, event: { kind: 'open' }): { counts: ITerminalRetryCounts; action: null };
export function terminalSocketStep(
  counts: ITerminalRetryCounts,
  event: { kind: 'close'; code: number },
): { counts: ITerminalRetryCounts; action: TTerminalCloseAction };
export function terminalSocketStep(
  counts: ITerminalRetryCounts,
  event: TTerminalSocketEvent,
): { counts: ITerminalRetryCounts; action: TTerminalCloseAction | null };
export function terminalSocketStep(
  counts: ITerminalRetryCounts,
  event: TTerminalSocketEvent,
): { counts: ITerminalRetryCounts; action: TTerminalCloseAction | null } {
  if (event.kind === 'open') return { counts: NO_RETRIES, action: null };
  const action = terminalCloseAction(event.code, counts.retries, counts.restartRetries);
  if (action.kind !== 'retry') return { counts, action };
  const next = action.restart
    ? { ...counts, restartRetries: counts.restartRetries + 1 }
    : { ...counts, retries: counts.retries + 1 };
  return { counts: next, action };
}

const getOrCreateClientId = (sessionName: string): string => {
  const key = `${CLIENT_ID_PREFIX}${sessionName}`;
  try {
    const stored = sessionStorage.getItem(key);
    if (stored) return stored;
    const id = nanoid();
    sessionStorage.setItem(key, id);
    return id;
  } catch {
    return nanoid();
  }
};

interface IUseTerminalWebSocketOptions {
  onData?: (data: Uint8Array) => void;
  onConnected?: () => void;
  onSessionEnded?: () => void;
}

const useTerminalWebSocket = ({
  onData,
  onConnected,
  onSessionEnded,
}: IUseTerminalWebSocketOptions = {}) => {
  const [status, setStatus] = useState<TConnectionStatus>('disconnected');
  const [retryCount, setRetryCount] = useState(0);
  const [disconnectReason, setDisconnectReason] =
    useState<TDisconnectReason>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countsRef = useRef<ITerminalRetryCounts>(NO_RETRIES);
  const sessionNameRef = useRef('');
  const connectIdRef = useRef(0);
  const initialSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const callbacksRef = useRef({ onData, onConnected, onSessionEnded });
  const doConnectRef = useRef<(sessionName: string, connectId: number) => void>(() => {});
  const [selectionRequests] = useState(() => createSelectionRequests());

  useEffect(() => {
    callbacksRef.current = { onData, onConnected, onSessionEnded };
  }, [onData, onConnected, onSessionEnded]);

  const clearTimers = useCallback(() => {
    if (heartbeatRef.current) {
      clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const doConnect = useCallback(
    (sessionName: string, connectId: number) => {
      clearTimers();
      selectionRequests.clear();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }

      setDisconnectReason(null);
      setStatus(countsRef.current.retries > 0 || countsRef.current.restartRetries > 0 ? 'reconnecting' : 'connecting');

      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const clientId = getOrCreateClientId(sessionName);
      const size = initialSizeRef.current;
      const sizeParams = size ? `&cols=${size.cols}&rows=${size.rows}` : '';
      const ws = new WebSocket(
        `${protocol}//${location.host}/api/terminal?clientId=${clientId}&session=${sessionName}${sizeParams}`,
      );
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        if (connectIdRef.current !== connectId) return;
        setStatus('connected');
        countsRef.current = terminalSocketStep(countsRef.current, { kind: 'open' }).counts;
        setRetryCount(0);
        callbacksRef.current.onConnected?.();

        heartbeatRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(encodeHeartbeat());
          }
        }, HEARTBEAT_INTERVAL);
      };

      ws.onmessage = (event: MessageEvent) => {
        if (connectIdRef.current !== connectId) return;
        const { type, payload } = decodeMessage(event.data as ArrayBuffer);

        switch (type) {
          case MSG_STDOUT:
            callbacksRef.current.onData?.(payload);
            break;
          case MSG_INPUT_ERROR:
            toast.error(new TextDecoder().decode(payload));
            break;
          case MSG_HEARTBEAT:
            break;
          case MSG_SELECTION_TEXT: {
            const reply = decodeSelectionText(payload);
            if (reply) selectionRequests.settle(reply.requestId, reply.text);
            break;
          }
        }
      };

      ws.onclose = (event: CloseEvent) => {
        if (connectIdRef.current !== connectId) return;
        clearTimers();
        selectionRequests.clear();
        wsRef.current = null;

        const step = terminalSocketStep(countsRef.current, { kind: 'close', code: event.code });
        countsRef.current = step.counts;
        const { action } = step;
        if (action.kind === 'session-ended') {
          setStatus('session-ended');
          callbacksRef.current.onSessionEnded?.();
          return;
        }

        if (action.kind === 'disconnected') {
          setDisconnectReason(action.reason);
          setStatus('disconnected');
          return;
        }

        if (action.kind === 'retry') {
          if (!action.restart) setRetryCount(countsRef.current.retries);
          setStatus('reconnecting');
          retryTimerRef.current = setTimeout(() => {
            doConnectRef.current(sessionNameRef.current, connectId);
          }, action.delay);
        } else {
          if (shouldPromptMobileReloadRecovery()) {
            setDisconnectReason('reconnect-exhausted');
          }
          setStatus('disconnected');
        }
      };

      ws.onerror = () => {
        console.log('[terminal-ws] connection error');
      };
    },
    [clearTimers, selectionRequests],
  );

  useEffect(() => {
    doConnectRef.current = doConnect;
  }, [doConnect]);

  const connect = useCallback(
    (sessionName: string, cols?: number, rows?: number) => {
      sessionNameRef.current = sessionName;
      initialSizeRef.current = cols && rows ? { cols, rows } : null;
      countsRef.current = NO_RETRIES;
      setRetryCount(0);
      connectIdRef.current++;
      doConnect(sessionName, connectIdRef.current);
    },
    [doConnect],
  );

  const disconnect = useCallback(() => {
    connectIdRef.current++;
    clearTimers();
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    sessionNameRef.current = '';
    setStatus('disconnected');
  }, [clearTimers]);

  const reconnect = useCallback(() => {
    if (!sessionNameRef.current) return;
    countsRef.current = NO_RETRIES;
    setRetryCount(0);
    connectIdRef.current++;
    doConnect(sessionNameRef.current, connectIdRef.current);
  }, [doConnect]);

  const sendStdin = useCallback((data: string) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(encodeStdin(data));
    }
  }, []);

  const sendWebStdin = useCallback((data: string) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(encodeWebStdin(data));
    }
  }, []);

  /** A mouse-down in the pane: the server notes the selection buffers that exist now. */
  const armSelection = useCallback(() => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(encodeSelectionArm());
  }, []);

  /** The drag ended: the text tmux copied, or '' when there is none or no socket. */
  const requestSelection = useCallback((): Promise<string> => {
    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return Promise.resolve('');
    const { requestId, text } = selectionRequests.open();
    ws.send(encodeSelectionCopy(requestId));
    return text;
  }, [selectionRequests]);

  const sendResize = useCallback((cols: number, rows: number) => {
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(encodeResize(cols, rows));
    }
  }, []);

  useEffect(() => {
    return () => {
      connectIdRef.current++; // eslint-disable-line react-hooks/exhaustive-deps -- intentional mutation to invalidate pending callbacks
      clearTimers();
      selectionRequests.clear();
      if (wsRef.current) {
        wsRef.current.close(1000);
        wsRef.current = null;
      }
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (!sessionNameRef.current) return;
      const ws = wsRef.current;
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
      countsRef.current = NO_RETRIES;
      setRetryCount(0);
      connectIdRef.current++;
      doConnectRef.current(sessionNameRef.current, connectIdRef.current);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  return {
    status,
    retryCount,
    disconnectReason,
    connect,
    disconnect,
    reconnect,
    sendStdin,
    sendWebStdin,
    sendResize,
    armSelection,
    requestSelection,
  };
};

export default useTerminalWebSocket;
