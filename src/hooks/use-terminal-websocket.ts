import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { nanoid } from 'nanoid';
import type { TConnectionStatus, TDisconnectReason, TLostAttachReason } from '@/types/terminal';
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
  ATTACH_LOST_REASON,
  REMOTE_ATTACH_LOST_CODE,
  REMOTE_ATTACH_LOST_REASON,
  REMOTE_HOST_UNREACHABLE_REASON,
  RUNNER_UNAVAILABLE_REASON,
  TMUX_MISSING_REASON,
  TMUX_UNANSWERED_REASON,
  TAB_RESTARTING_CODE,
} from '@/lib/terminal-protocol';
import { forgetPendingRestartOfSession } from '@/lib/waiting-agent-restarts';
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

/**
 * The retry counts of one terminal: the backoff budget, the 4002 restart count (ADR-0028 §12), and the lost attaches in
 * a row (4001 closes with no frame between: the runner, or a remote host, stays away).
 */
export interface ITerminalRetryCounts {
  retries: number;
  restartRetries: number;
  lostAttaches: number;
}

export const NO_RETRIES: ITerminalRetryCounts = Object.freeze({ retries: 0, restartRetries: 0, lostAttaches: 0 });

/** A socket event: an open, a close, or a frame from the server (the attach holds). */
export type TTerminalSocketEvent = { kind: 'open' } | { kind: 'frame' } | { kind: 'close'; code: number };

/** The lost attaches in a row retried after 1 s, before the run backs off: a runner restart (about 2.3 s) fits. */
const LOST_ATTACH_FAST_RETRIES = 5;

/** The wait before the next attach, after the [lostAttaches]-th lost attach in a row: 1 s five times, then 2 to 16 s. */
export const lostAttachDelay = (lostAttaches: number): number =>
  lostAttaches <= LOST_ATTACH_FAST_RETRIES
    ? RECONNECT_DELAYS[0]
    : RECONNECT_DELAYS[Math.min(lostAttaches - LOST_ATTACH_FAST_RETRIES, RECONNECT_DELAYS.length - 1)];

/** From this many lost attaches in a row, the terminal names the served reason in place of the retry count. */
export const LOST_ATTACH_NOTICE_AFTER = 3;

const LOST_ATTACH_REASONS: Readonly<Record<string, TLostAttachReason>> = {
  [RUNNER_UNAVAILABLE_REASON]: 'runner-unavailable',
  [TMUX_UNANSWERED_REASON]: 'tmux-unanswered',
  [TMUX_MISSING_REASON]: 'tmux-missing',
  [REMOTE_HOST_UNREACHABLE_REASON]: 'remote-unreachable',
  [ATTACH_LOST_REASON]: 'attach-lost',
  [REMOTE_ATTACH_LOST_REASON]: 'attach-lost',
};

/** The served reason of a 4001 as a label key; a reason the map does not name is 'unknown', never the served text. */
export const lostAttachReason = (served: string): TLostAttachReason =>
  Object.hasOwn(LOST_ATTACH_REASONS, served) ? LOST_ATTACH_REASONS[served] : 'unknown';

/** The connection.json key of each reason: what the terminal shows in place of the retry count. */
export const LOST_ATTACH_LABEL_KEYS: Readonly<Record<TLostAttachReason, string>> = {
  'runner-unavailable': 'lostAttachRunner',
  'tmux-unanswered': 'lostAttachTmux',
  'tmux-missing': 'lostAttachTmuxMissing',
  'remote-unreachable': 'lostAttachRemote',
  'attach-lost': 'lostAttachSession',
  unknown: 'lostAttachUnknown',
};

/**
 * The notice after a close, from the counts after it: the served reason of a 4001 once the run reaches
 * LOST_ATTACH_NOTICE_AFTER lost attaches; none for a shorter run or any other close.
 */
export const lostAttachNotice = (counts: ITerminalRetryCounts, code: number, served: string): TLostAttachReason | null =>
  code === REMOTE_ATTACH_LOST_CODE && counts.lostAttaches >= LOST_ATTACH_NOTICE_AFTER ? lostAttachReason(served) : null;

/** What the overlay says while it reconnects: the notice's reason, or the retry count when there is no notice. */
export const reconnectingMessage = (
  retryCount: number, notice: TLostAttachReason | null,
): { key: string; values?: { count: number; max: number } } =>
  notice === null ? { key: 'reconnecting', values: { count: retryCount, max: MAX_RETRIES } } : { key: LOST_ATTACH_LABEL_KEYS[notice] };

/**
 * The longest a terminal's socket can fail to open before the terminal gives up: the sum of the backoff waits (31 s).
 * Only a socket that never opens spends it: a server that does not listen, or an upgrade that fails (a 401 after the
 * sign-in lapsed, a proxy). A deploy that restarts the server must have it listening again inside this.
 */
export const TERMINAL_UNOPENED_WINDOW_MS = RECONNECT_DELAYS.slice(0, MAX_RETRIES).reduce((sum, ms) => sum + ms, 0);

/**
 * One socket event and the counts after it (the hook's onopen, onmessage and onclose apply it). An open starts the
 * backoff and restart counts again: the server answered, so a close after an open never spends the backoff budget. A
 * 4001 (the runner, or a remote host, is not there) is thus retried until the attach holds, and a runner restart under
 * a live server never makes a terminal give up. The open does not end a run of lost attaches; the first frame does. A
 * 4001 waits lostAttachDelay: 1 s five times, then backs off to 16 s. A close of a socket that never opened spends the
 * budget (TERMINAL_UNOPENED_WINDOW_MS).
 */
export function terminalSocketStep(counts: ITerminalRetryCounts, event: { kind: 'open' } | { kind: 'frame' }): { counts: ITerminalRetryCounts; action: null };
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
  if (event.kind === 'open') return { counts: counts.lostAttaches === 0 ? NO_RETRIES : { ...NO_RETRIES, lostAttaches: counts.lostAttaches }, action: null };
  if (event.kind === 'frame') return { counts: counts.lostAttaches === 0 ? counts : { ...counts, lostAttaches: 0 }, action: null };
  const action = terminalCloseAction(event.code, counts.retries, counts.restartRetries);
  if (action.kind !== 'retry') return { counts, action };
  if (action.restart) return { counts: { ...counts, restartRetries: counts.restartRetries + 1 }, action };
  const retries = counts.retries + 1;
  if (event.code !== REMOTE_ATTACH_LOST_CODE) return { counts: { ...counts, retries }, action };
  const lostAttaches = counts.lostAttaches + 1;
  return { counts: { ...counts, retries, lostAttaches }, action: { ...action, delay: lostAttachDelay(lostAttaches) } };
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

/** What the hook knows at an open (later_runner_down_ui (4)). */
export interface ITerminalOpen {
  /**
   * The open follows a lost attach (lostAttaches > 0): the attach may be refused again at once, so a caller skips the
   * work that reads the session (the cwd) until onReattached. The server sends no frame of its own on an attach, so the
   * open stays the point of 'connected'.
   */
  reattaching: boolean;
}

interface IUseTerminalWebSocketOptions {
  onData?: (data: Uint8Array) => void;
  onConnected?: (open: ITerminalOpen) => void;
  /** The first frame after a run of lost attaches: the attach holds again. */
  onReattached?: () => void;
  /** The session of this terminal ended. The pane may show a tab without a terminal by then. */
  onSessionEnded?: (sessionName: string) => void;
}

const useTerminalWebSocket = ({
  onData,
  onConnected,
  onReattached,
  onSessionEnded,
}: IUseTerminalWebSocketOptions = {}) => {
  const [status, setStatus] = useState<TConnectionStatus>('disconnected');
  const [retryCount, setRetryCount] = useState(0);
  const [lostAttachNoticeState, setLostAttachNotice] = useState<TLostAttachReason | null>(null);
  const [disconnectReason, setDisconnectReason] =
    useState<TDisconnectReason>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countsRef = useRef<ITerminalRetryCounts>(NO_RETRIES);
  const sessionNameRef = useRef('');
  const connectIdRef = useRef(0);
  const initialSizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const callbacksRef = useRef({ onData, onConnected, onReattached, onSessionEnded });
  const doConnectRef = useRef<(sessionName: string, connectId: number) => void>(() => {});
  const [selectionRequests] = useState(() => createSelectionRequests());

  useEffect(() => {
    callbacksRef.current = { onData, onConnected, onReattached, onSessionEnded };
  }, [onData, onConnected, onReattached, onSessionEnded]);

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
        callbacksRef.current.onConnected?.({ reattaching: countsRef.current.lostAttaches > 0 });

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
            // The first frame of an attach that holds ends a run of lost attaches, and its notice.
            if (countsRef.current.lostAttaches > 0) {
              countsRef.current = terminalSocketStep(countsRef.current, { kind: 'frame' }).counts;
              setLostAttachNotice(null);
              callbacksRef.current.onReattached?.();
            }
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
        // The tab restarts, from this page or from anywhere else. A request that was refused closes nothing (#195 r2 (1)).
        if (event.code === TAB_RESTARTING_CODE) forgetPendingRestartOfSession(sessionName);
        if (connectIdRef.current !== connectId) return;
        clearTimers();
        selectionRequests.clear();
        wsRef.current = null;

        const step = terminalSocketStep(countsRef.current, { kind: 'close', code: event.code });
        countsRef.current = step.counts;
        setLostAttachNotice(lostAttachNotice(step.counts, event.code, event.reason));
        const { action } = step;
        if (action.kind === 'session-ended') {
          setStatus('session-ended');
          callbacksRef.current.onSessionEnded?.(sessionName);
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
      setLostAttachNotice(null);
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
    setLostAttachNotice(null);
    setRetryCount(0);
    connectIdRef.current++;
    doConnect(sessionNameRef.current, connectIdRef.current);
  }, [doConnect]);

  /** False when the socket is not open: nothing was sent. */
  const sendStdin = useCallback((data: string): boolean => {
    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(encodeStdin(data));
    return true;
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
      setLostAttachNotice(null);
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
    /** The served reason of a run of lost attaches, from LOST_ATTACH_NOTICE_AFTER on (the overlay's words). */
    lostAttachNotice: lostAttachNoticeState,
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
