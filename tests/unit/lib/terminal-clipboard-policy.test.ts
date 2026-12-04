import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The addon ships as a browser UMD bundle that reads `self` when it loads; the suite runs in node.
vi.hoisted(() => {
  (globalThis as { self?: unknown }).self ??= globalThis;
});

import { ClipboardAddon } from '@xterm/addon-clipboard';
import {
  PROGRAM_CLIPBOARD_MAX_CHARS,
  PROGRAM_CLIPBOARD_PROMPT_KEY,
  createProgramClipboardProvider,
  readProgramClipboardPrompt,
  routeProgramClipboardWrite,
  visibleClipboardText,
  writeProgramClipboardPrompt,
  type IProgramClipboardDeps,
} from '@/lib/terminal-clipboard-policy';
import useProgramClipboardStore from '@/hooks/use-program-clipboard-store';
import { endsDrag, startsTmuxSelection } from '@/lib/terminal-drag-copy';

// Clipboard writes need a user gesture. A program's OSC 52 never writes the clipboard: it is
// refused, or (if this browser's user turned the prompt on) shown in a sheet with a Copy button.

const memoryStorage = () => {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
};

const deps = (promptAllowed: boolean) => {
  const prompts: string[] = [];
  const notices: string[] = [];
  const value: IProgramClipboardDeps = {
    promptAllowed: () => promptAllowed,
    openPrompt: (text) => {
      if (prompts.length > 0) return false;
      prompts.push(text);
      return true;
    },
    notify: (outcome) => { notices.push(outcome); },
  };
  return { value, prompts, notices };
};

/** Drives the real ClipboardAddon OSC 52 handler, as xterm.js does for `ESC ] 52 ; c ; <base64> BEL`. */
const oscHandlerFor = (provider: ReturnType<typeof createProgramClipboardProvider>) => {
  let handler: ((data: string) => boolean | Promise<boolean>) | null = null;
  const terminal = {
    parser: {
      registerOscHandler: (code: number, h: (data: string) => boolean | Promise<boolean>) => {
        expect(code).toBe(52);
        handler = h;
        return { dispose: () => {} };
      },
    },
    input: vi.fn(),
  };
  new ClipboardAddon(undefined, provider).activate(terminal as never);
  return { send: (data: string) => handler!(data), terminal };
};

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('routeProgramClipboardWrite', () => {
  it('refuses by default and says so', () => {
    const d = deps(false);
    expect(routeProgramClipboardWrite('echo from-program', d.value)).toBe('blocked');
    expect(d.prompts).toEqual([]);
    expect(d.notices).toEqual(['blocked']);
  });

  it('with the prompt on, opens the sheet and copies nothing itself', () => {
    const d = deps(true);
    expect(routeProgramClipboardWrite('echo hi', d.value)).toBe('prompted');
    expect(d.prompts).toEqual(['echo hi']);
  });

  it('a second request while the sheet is open is refused: the text cannot change before Copy', () => {
    const d = deps(true);
    routeProgramClipboardWrite('first', d.value);
    expect(routeProgramClipboardWrite('second', d.value)).toBe('busy');
    expect(d.prompts).toEqual(['first']);
  });

  it('refuses text the sheet could not show whole', () => {
    const d = deps(true);
    expect(routeProgramClipboardWrite('x'.repeat(PROGRAM_CLIPBOARD_MAX_CHARS + 1), d.value)).toBe('too-large');
    expect(d.prompts).toEqual([]);
    expect(d.notices).toEqual(['too-large']);
    expect(routeProgramClipboardWrite('x'.repeat(PROGRAM_CLIPBOARD_MAX_CHARS), d.value)).toBe('prompted');
  });

  it('empty text is nothing', () => {
    const d = deps(true);
    expect(routeProgramClipboardWrite('', d.value)).toBe('empty');
    expect(d.notices).toEqual([]);
  });
});

describe('an OSC 52 write through the terminal', () => {
  const writeText = vi.fn(async () => {});

  beforeEach(() => {
    writeText.mockClear();
    vi.stubGlobal('navigator', { clipboard: { writeText, readText: vi.fn(async () => 'clipboard text'), write: vi.fn() } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('leaves the clipboard unchanged by default', async () => {
    const d = deps(false);
    const { send } = oscHandlerFor(createProgramClipboardProvider(d.value));
    await send(`c;${b64('echo from-program')}`);
    expect(writeText).not.toHaveBeenCalled();
    expect(d.notices).toEqual(['blocked']);
  });

  it('with the prompt on, the sheet gets the exact text and the clipboard is still unchanged', async () => {
    const d = deps(true);
    const { send } = oscHandlerFor(createProgramClipboardProvider(d.value));
    await send(`c;${b64('ls -la # 한글')}`);
    expect(writeText).not.toHaveBeenCalled();
    expect(d.prompts).toEqual(['ls -la # 한글']);
  });

  it('a read is refused: the program gets an empty answer, never the clipboard', async () => {
    const d = deps(true);
    const { send, terminal } = oscHandlerFor(createProgramClipboardProvider(d.value));
    await send('c;?');
    expect(terminal.input).toHaveBeenCalledWith('\x1b]52;c;\x07', false);
  });
});

describe('the per-browser prompt setting', () => {
  it('is off unless this browser turned it on', () => {
    const storage = memoryStorage();
    expect(readProgramClipboardPrompt(storage)).toBe(false);
    writeProgramClipboardPrompt(true, storage);
    expect(storage.data.get(PROGRAM_CLIPBOARD_PROMPT_KEY)).toBe('1');
    expect(readProgramClipboardPrompt(storage)).toBe(true);
    writeProgramClipboardPrompt(false, storage);
    expect(readProgramClipboardPrompt(storage)).toBe(false);
  });

  it('only the exact value turns it on, and a storage failure keeps it off', () => {
    const storage = memoryStorage();
    storage.setItem(PROGRAM_CLIPBOARD_PROMPT_KEY, 'true');
    expect(readProgramClipboardPrompt(storage)).toBe(false);
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => {} };
    expect(readProgramClipboardPrompt(broken)).toBe(false);
    expect(() => writeProgramClipboardPrompt(true, broken)).not.toThrow();
    expect(readProgramClipboardPrompt(null)).toBe(false);
  });
});

describe('useProgramClipboardStore', () => {
  afterEach(() => useProgramClipboardStore.getState().dismiss());

  it('holds one request; a second is refused until the first is dismissed', () => {
    const store = useProgramClipboardStore.getState();
    expect(store.request('first')).toBe(true);
    expect(useProgramClipboardStore.getState().request('second')).toBe(false);
    expect(useProgramClipboardStore.getState().pending).toEqual({ text: 'first' });
    useProgramClipboardStore.getState().dismiss();
    expect(useProgramClipboardStore.getState().request('second')).toBe(true);
  });
});

describe('drag copy gestures', () => {
  it('a left press starts a tmux selection only while the mouse goes to tmux, and never with Shift', () => {
    expect(startsTmuxSelection({ button: 0, shiftKey: false }, true)).toBe(true);
    expect(startsTmuxSelection({ button: 0, shiftKey: true }, true)).toBe(false);
    expect(startsTmuxSelection({ button: 2, shiftKey: false }, true)).toBe(false);
    expect(startsTmuxSelection({ button: 0, shiftKey: false }, false)).toBe(false);
  });

  it('a release counts as a drag only after 4 px of travel with the left button', () => {
    expect(endsDrag({ x: 10, y: 10 }, { x: 12, y: 12 }, 0)).toBe(false);
    expect(endsDrag({ x: 10, y: 10 }, { x: 14, y: 10 }, 0)).toBe(true);
    expect(endsDrag({ x: 10, y: 10 }, { x: 40, y: 10 }, 1)).toBe(false);
  });
});

describe('visibleClipboardText (the sheet shows the whole text)', () => {
  it('plain text, newlines and tabs are unchanged', () => {
    expect(visibleClipboardText('ls -la\n\tcd /tmp # 한글 ✓ 😀')).toBe('ls -la\n\tcd /tmp # 한글 ✓ 😀');
  });

  it('controls, zero-width and direction characters show as code points', () => {
    const text = 'a\r\u001b[2Kb\u200Bc\u202Ed\u2066e\uFEFFf\u0085g';
    expect(visibleClipboardText(text)).toBe(
      'a⟨U+000D⟩⟨U+001B⟩[2Kb⟨U+200B⟩c⟨U+202E⟩d⟨U+2066⟩e⟨U+FEFF⟩f⟨U+0085⟩g',
    );
  });
});
