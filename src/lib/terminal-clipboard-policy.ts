import type { IClipboardProvider } from '@xterm/addon-clipboard';

/**
 * Clipboard writes need a user gesture.
 *
 * A program in a pane can send an OSC 52 escape to set the clipboard. The terminal never
 * writes it. By default the request is refused. A per-browser setting can turn on a prompt:
 * a sheet that shows the whole text, and nothing is copied until the user presses Copy.
 * OSC 52 reads are always refused.
 */

/** Per browser, never on the server: only this device's user can turn the prompt on. */
export const PROGRAM_CLIPBOARD_PROMPT_KEY = 'purplemux:program-clipboard-prompt';

/** A request above this size is refused: the sheet must show the whole text. */
export const PROGRAM_CLIPBOARD_MAX_CHARS = 64 * 1024;

/**
 * Copy stays disabled this long after a sheet appears: a click meant for the page under it, made as
 * the sheet opens, cannot press Copy.
 */
export const PROGRAM_CLIPBOARD_COPY_DELAY_MS = 750;

/** After a sheet closes, the next request waits this long before its sheet opens. */
export const PROGRAM_CLIPBOARD_COOLDOWN_MS = 1000;

export type TProgramClipboardOutcome = 'empty' | 'blocked' | 'too-large' | 'busy' | 'prompted';

export interface IProgramClipboardDeps {
  /** True when this browser's user turned on the prompt. */
  promptAllowed: () => boolean;
  /** Opens the sheet; false when a sheet is already open (its text must not change under the user). */
  openPrompt: (text: string) => boolean;
  /** Tells the user that a request was refused. */
  notify: (outcome: 'blocked' | 'too-large') => void;
}

export const routeProgramClipboardWrite = (text: string, deps: IProgramClipboardDeps): TProgramClipboardOutcome => {
  if (!text) return 'empty';
  if (!deps.promptAllowed()) {
    deps.notify('blocked');
    return 'blocked';
  }
  if (text.length > PROGRAM_CLIPBOARD_MAX_CHARS) {
    deps.notify('too-large');
    return 'too-large';
  }
  return deps.openPrompt(text) ? 'prompted' : 'busy';
};

/** The xterm.js clipboard provider: it never reads and never writes the clipboard itself. */
export const createProgramClipboardProvider = (deps: IProgramClipboardDeps): IClipboardProvider => ({
  readText: () => '',
  writeText: async (_selection, text) => {
    routeProgramClipboardWrite(text, deps);
  },
});

interface IStorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

const browserStorage = (): IStorageLike | null => {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
};

export const readProgramClipboardPrompt = (storage: IStorageLike | null = browserStorage()): boolean => {
  try {
    return storage?.getItem(PROGRAM_CLIPBOARD_PROMPT_KEY) === '1';
  } catch {
    return false;
  }
};

export const writeProgramClipboardPrompt = (on: boolean, storage: IStorageLike | null = browserStorage()): void => {
  try {
    if (on) storage?.setItem(PROGRAM_CLIPBOARD_PROMPT_KEY, '1');
    else storage?.removeItem(PROGRAM_CLIPBOARD_PROMPT_KEY);
  } catch {
    // Storage may be disabled: the prompt then stays off, the safe default.
  }
};

/**
 * Characters that would not show in the sheet, would reorder what it shows, or would show as a space that
 * is not one: C0 and C1 controls other than newline and tab; every Default_Ignorable code point (the soft
 * hyphen, the zero-width, direction and tag characters, the fillers, the variation selectors); every
 * White_Space character other than space, tab and newline (U+00A0, U+3000, the line and paragraph separators
 * U+2028 and U+2029), and the braille blank U+2800: each draws as a blank, and a shell splits no word at it
 * (S11c-blanks).
 */
const HIDDEN_CHAR = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2800\p{Default_Ignorable_Code_Point}]|(?![\u0020\t\n])\p{White_Space}/gu;

/**
 * The text as the sheet shows it: each hidden character becomes `⟨U+XXXX⟩`, so the sheet shows
 * the whole text. Only the display changes; Copy copies the original text.
 */
export const visibleClipboardText = (text: string): string =>
  text.replace(HIDDEN_CHAR, (ch) => `⟨U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`);
