import { ClipboardAddon } from '@xterm/addon-clipboard';
import type { ITerminalAddon } from '@xterm/xterm';
import { copyPendingText } from '@/lib/clipboard';
import { createProgramClipboardProvider, type IProgramClipboardDeps } from '@/lib/terminal-clipboard-policy';
import { endsDrag, startsTmuxSelection, type IPointerPoint } from '@/lib/terminal-drag-copy';

/**
 * Every clipboard path of the web terminal, in one place (clipboard writes need a user gesture):
 *
 * - A program's OSC 52 goes to the policy provider (src/lib/terminal-clipboard-policy.ts). It never
 *   writes the clipboard: it is refused, or shown in a sheet with a Copy button.
 * - Copy-on-select: tmux keeps a mouse selection in a pmuxsel buffer (src/config/tmux.conf). The
 *   copy starts inside the mouse-up that ended the drag, so the write follows the user's gesture.
 *
 * `use-terminal.ts` calls this once per terminal and holds no clipboard write of its own.
 */

/** The part of an xterm.js `Terminal` that the clipboard paths use. */
export interface IClipboardTerminal {
  loadAddon(addon: ITerminalAddon): void;
  readonly modes: { readonly mouseTrackingMode: string };
}

/** The mouse fields a press or a release needs. */
export interface IMouseLike {
  button: number;
  shiftKey: boolean;
  clientX: number;
  clientY: number;
}

export interface IMouseTarget {
  addEventListener(type: 'mousedown' | 'mouseup', listener: (event: IMouseLike) => void, capture: boolean): void;
  removeEventListener(type: 'mousedown' | 'mouseup', listener: (event: IMouseLike) => void, capture: boolean): void;
}

export interface ITerminalClipboardDeps extends IProgramClipboardDeps {
  /** The element the terminal opens in: a press there may start a tmux selection. */
  container: IMouseTarget;
  /** Where the mouse-up is heard: a drag may end outside the terminal. */
  window: IMouseTarget;
  /** A press that may start a tmux selection (the terminal socket notes the buffers). */
  onSelectionArm: () => void;
  /** Asks the server for the text tmux copied, or undefined when no socket can ask. */
  requestSelection: () => (() => Promise<string>) | undefined;
  /** The drag copy reached the clipboard. */
  onCopied: () => void;
}

/** Loads the OSC 52 policy and the drag-copy listeners; returns the function that removes the listeners. */
export const attachTerminalClipboard = (terminal: IClipboardTerminal, deps: ITerminalClipboardDeps): (() => void) => {
  terminal.loadAddon(new ClipboardAddon(undefined, createProgramClipboardProvider(deps)));

  let press: IPointerPoint | null = null;
  const onDown = (event: IMouseLike) => {
    press = null;
    if (!startsTmuxSelection(event, terminal.modes.mouseTrackingMode !== 'none')) return;
    press = { x: event.clientX, y: event.clientY };
    deps.onSelectionArm();
  };
  const onUp = (event: IMouseLike) => {
    const start = press;
    press = null;
    const request = deps.requestSelection();
    if (!start || !request || !endsDrag(start, { x: event.clientX, y: event.clientY }, event.button)) return;
    // No await before this call: the clipboard write must start inside the mouse-up.
    void copyPendingText(request()).then((ok) => {
      if (ok) deps.onCopied();
    });
  };

  deps.container.addEventListener('mousedown', onDown, true);
  deps.window.addEventListener('mouseup', onUp, true);
  return () => {
    deps.container.removeEventListener('mousedown', onDown, true);
    deps.window.removeEventListener('mouseup', onUp, true);
  };
};
