import { create } from 'zustand';
import { PROGRAM_CLIPBOARD_COOLDOWN_MS, PROGRAM_CLIPBOARD_COPY_DELAY_MS } from '@/lib/terminal-clipboard-policy';

/**
 * The one open request from a program in a pane to copy text (OSC 52), when this browser's
 * user turned the prompt on.
 *
 * - While a request is open, a new one is refused: the text in the sheet must not change under
 *   the user's eyes before Copy.
 * - After a sheet closes, the next request waits out a cooldown before its sheet opens; one
 *   request at most waits, and another is refused.
 * - Copy counts only after the sheet showed for the copy delay, and only for the text the sheet
 *   showed. It counts once: the request closes.
 */
export interface IProgramClipboardRequest {
  /** A new id per sheet, so each sheet starts with Copy disabled. */
  id: number;
  text: string;
  /** `Date.now()` when the sheet opened. */
  shownAt: number;
}

interface IProgramClipboardState {
  pending: IProgramClipboardRequest | null;
  /** A request that came during the cooldown; its sheet opens when the cooldown ends. */
  waiting: string | null;
  /** `Date.now()` when the last sheet closed. */
  closedAt: number;
  /** False when the request is refused (a sheet is open, or one request already waits). */
  request: (text: string) => boolean;
  /**
   * Closes the open request and returns its text to copy, if the sheet showed [shownText] for at
   * least the copy delay. Otherwise null: too early keeps the request open; a mismatch closes it.
   */
  confirm: (shownText: string) => string | null;
  dismiss: () => void;
}

let nextRequestId = 1;

const useProgramClipboardStore = create<IProgramClipboardState>((set, get) => {
  const open = (text: string) => set({ pending: { id: nextRequestId++, text, shownAt: Date.now() }, waiting: null });
  const close = () => set({ pending: null, closedAt: Date.now() });

  return {
    pending: null,
    waiting: null,
    closedAt: Number.NEGATIVE_INFINITY,
    request: (text) => {
      const { pending, waiting, closedAt } = get();
      if (pending || waiting !== null) return false;
      const wait = closedAt + PROGRAM_CLIPBOARD_COOLDOWN_MS - Date.now();
      if (wait <= 0) {
        open(text);
        return true;
      }
      set({ waiting: text });
      setTimeout(() => {
        if (get().waiting === text && !get().pending) open(text);
      }, wait);
      return true;
    },
    confirm: (shownText) => {
      const { pending } = get();
      if (!pending || Date.now() < pending.shownAt + PROGRAM_CLIPBOARD_COPY_DELAY_MS) return null;
      close();
      return shownText === pending.text ? pending.text : null;
    },
    dismiss: () => {
      if (get().pending) close();
    },
  };
});

export default useProgramClipboardStore;
