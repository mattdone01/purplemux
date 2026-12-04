/**
 * Copy-on-select for the web terminal: which mouse presses start a copy, and which mouse-ups end one.
 *
 * tmux owns the selection (copy-mode with the mouse) and keeps it in a `pmuxsel` paste buffer
 * (src/config/tmux.conf). The client sees the same mouse events that xterm.js reports to tmux,
 * and copies inside the mouse-up that ended the drag (src/lib/terminal-selection.ts).
 */

/** Less movement than this between press and release is a click, not a drag. */
export const DRAG_COPY_MIN_DISTANCE_PX = 4;

export interface IPointerPoint {
  x: number;
  y: number;
}

export interface IPressInfo {
  button: number;
  shiftKey: boolean;
}

/**
 * A press starts a tmux selection only when xterm.js reports the mouse to tmux: the left
 * button, mouse tracking on, and no Shift (Shift makes xterm.js select natively instead).
 */
export const startsTmuxSelection = (press: IPressInfo, mouseTracking: boolean): boolean =>
  mouseTracking && press.button === 0 && !press.shiftKey;

export const endsDrag = (start: IPointerPoint, end: IPointerPoint, button: number): boolean =>
  button === 0 && Math.hypot(end.x - start.x, end.y - start.y) >= DRAG_COPY_MIN_DISTANCE_PX;
