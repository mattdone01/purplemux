import { create } from 'zustand';

/**
 * The one open request from a program in a pane to copy text (OSC 52), when this browser's
 * user turned the prompt on. While a request is open, a new one is refused: the text in the
 * sheet must not change under the user's eyes before Copy.
 */
interface IProgramClipboardState {
  pending: { text: string } | null;
  /** False when a request is already open. */
  request: (text: string) => boolean;
  dismiss: () => void;
}

const useProgramClipboardStore = create<IProgramClipboardState>((set, get) => ({
  pending: null,
  request: (text) => {
    if (get().pending) return false;
    set({ pending: { text } });
    return true;
  },
  dismiss: () => set({ pending: null }),
}));

export default useProgramClipboardStore;
