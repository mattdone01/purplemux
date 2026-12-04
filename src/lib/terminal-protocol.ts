export const MSG_STDIN = 0x00;
export const MSG_STDOUT = 0x01;
export const MSG_RESIZE = 0x02;
export const MSG_HEARTBEAT = 0x03;
export const MSG_KILL_SESSION = 0x04;
export const MSG_WEB_STDIN = 0x05;
export const MSG_INPUT_ERROR = 0x06;
/** Client → server, no payload: a mouse-down in the pane; note the selection buffers now. */
export const MSG_SELECTION_ARM = 0x07;
/** Client → server, a uint32 request id: the drag ended; send the new selection's text. */
export const MSG_SELECTION_COPY = 0x08;
/** Server → client: the request id, then the selection's UTF-8 text (empty: nothing to copy). */
export const MSG_SELECTION_TEXT = 0x09;

/**
 * The terminal socket's close code while the tab restarts (ADR-0028 §12): the
 * attach ended because the server is replacing the tab's process, not because
 * the session ended. Never 1000, which makes the web client close the tab;
 * the client re-attaches.
 */
export const TAB_RESTARTING_CODE = 4002;
export const TAB_RESTARTING_REASON = 'Tab restarting';

/**
 * An attach (ssh, or a local tmux client) ended or could not start while the session may still run (ADR-0022, review
 * r1 B1; ADR-0028 §12). Not 1000: the client reads 1000 as the session's end and closes the tab, which reaps the work.
 * Not 1011: the client reads that as "not found" and restarts the session. The client retries a 4001.
 */
export const REMOTE_ATTACH_LOST_CODE = 4001;
/** The reasons of a 4001 before an attach: the presence probe got no answer from the runner, from tmux on this host, or from the remote host. */
export const RUNNER_UNAVAILABLE_REASON = 'Runner unavailable';
export const TMUX_UNANSWERED_REASON = 'tmux did not answer';
/** The same close when the tmux binary of this host was not found: nothing can answer until it is installed. */
export const TMUX_MISSING_REASON = 'tmux is not installed';
export const REMOTE_HOST_UNREACHABLE_REASON = 'Remote host unreachable';
/** The reasons of a 4001 after an attach: it ended while the session may still run. */
export const ATTACH_LOST_REASON = 'Attach lost';
export const REMOTE_ATTACH_LOST_REASON = 'Remote attach lost';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const encodeInputError = (message: string): Uint8Array => {
  const payload = encoder.encode(message);
  return new Uint8Array([MSG_INPUT_ERROR, ...payload]);
};

export const encodeStdout = (data: string): Uint8Array => {
  const payload = encoder.encode(data);
  const frame = new Uint8Array(1 + payload.length);
  frame[0] = MSG_STDOUT;
  frame.set(payload, 1);
  return frame;
};

export const encodeStdin = (data: string): ArrayBuffer => {
  const payload = encoder.encode(data);
  const frame = new Uint8Array(1 + payload.length);
  frame[0] = MSG_STDIN;
  frame.set(payload, 1);
  return frame.buffer;
};

export const encodeWebStdin = (data: string): ArrayBuffer => {
  const payload = encoder.encode(data);
  const frame = new Uint8Array(1 + payload.length);
  frame[0] = MSG_WEB_STDIN;
  frame.set(payload, 1);
  return frame.buffer;
};

export const encodeResize = (cols: number, rows: number): ArrayBuffer => {
  const frame = new ArrayBuffer(5);
  const view = new DataView(frame);
  view.setUint8(0, MSG_RESIZE);
  view.setUint16(1, cols);
  view.setUint16(3, rows);
  return frame;
};

export const encodeHeartbeat = (): ArrayBuffer => {
  return new Uint8Array([MSG_HEARTBEAT]).buffer;
};

export const encodeKillSession = (): ArrayBuffer => {
  return new Uint8Array([MSG_KILL_SESSION]).buffer;
};

export const encodeSelectionArm = (): ArrayBuffer => new Uint8Array([MSG_SELECTION_ARM]).buffer;

export const encodeSelectionCopy = (requestId: number): ArrayBuffer => {
  const frame = new ArrayBuffer(5);
  const view = new DataView(frame);
  view.setUint8(0, MSG_SELECTION_COPY);
  view.setUint32(1, requestId >>> 0);
  return frame;
};

export const encodeSelectionText = (requestId: number, text: string): Uint8Array => {
  const payload = encoder.encode(text);
  const frame = new Uint8Array(5 + payload.length);
  frame[0] = MSG_SELECTION_TEXT;
  new DataView(frame.buffer).setUint32(1, requestId >>> 0);
  frame.set(payload, 5);
  return frame;
};

/** A MSG_SELECTION_TEXT payload (the bytes after the type), or null when it is too short. */
export const decodeSelectionText = (payload: Uint8Array): { requestId: number; text: string } | null => {
  if (payload.length < 4) return null;
  const requestId = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0);
  return { requestId, text: decoder.decode(payload.subarray(4)) };
};

export const decodeMessage = (
  data: ArrayBuffer,
): { type: number; payload: Uint8Array } => {
  const bytes = new Uint8Array(data);
  return {
    type: bytes[0],
    payload: bytes.slice(1),
  };
};

export { encoder as textEncoder, decoder as textDecoder };
