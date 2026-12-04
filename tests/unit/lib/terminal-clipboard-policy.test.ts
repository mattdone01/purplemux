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

/** White_Space (PropList.txt, unchanged since Unicode 6.3), as code point ranges. */
const WHITE_SPACE: [number, number][] = [
  [0x09, 0x0d], [0x20, 0x20], [0x85, 0x85], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029],
  [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000],
];
/** Default_Ignorable_Code_Point (DerivedCoreProperties.txt, Unicode 16): 4174 code points. */
const DEFAULT_IGNORABLE: [number, number][] = [
  [0xad, 0xad], [0x34f, 0x34f], [0x61c, 0x61c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], [0x200b, 0x200f],
  [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0],
  [0xfff0, 0xfff8], [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
];
const inRanges = (cp: number, ranges: [number, number][]) => ranges.some(([from, to]) => cp >= from && cp <= to);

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

  it('every code point that draws nothing shows as its code point: tag characters, fillers, variation selectors', () => {
    // A tag-character payload draws nothing in the sheet, and Copy copies it (ASCII smuggling into a prompt).
    expect(visibleClipboardText('ok\u{E0001}\u{E0068}\u{E0069}\u{E007F}')).toBe('ok⟨U+E0001⟩⟨U+E0068⟩⟨U+E0069⟩⟨U+E007F⟩');
    expect(visibleClipboardText('a\u3164b\uFFA0c\u115Fd\u034Fe\u180Ef\u206Ag\uFE0Fh\u{E0100}i\u{1D173}j')).toBe(
      'a⟨U+3164⟩b⟨U+FFA0⟩c⟨U+115F⟩d⟨U+034F⟩e⟨U+180E⟩f⟨U+206A⟩g⟨U+FE0F⟩h⟨U+E0100⟩i⟨U+1D173⟩j',
    );
  });

  it('a blank that is not an ASCII space shows as its code point: the shell does not split a word there', () => {
    expect(visibleClipboardText('echo hi\u00A0#; rm\u2800x\u3000y')).toBe('echo hi⟨U+00A0⟩#; rm⟨U+2800⟩x⟨U+3000⟩y');
    expect(visibleClipboardText('true\u2028#; echo RAN\u2029x')).toBe('true⟨U+2028⟩#; echo RAN⟨U+2029⟩x');
    expect(visibleClipboardText('a\u1680b\u2000c\u200Ad\u202Fe\u205Ff')).toBe(
      'a⟨U+1680⟩b⟨U+2000⟩c⟨U+200A⟩d⟨U+202F⟩e⟨U+205F⟩f',
    );
  });

  it('every code point the sheet hides is shown, and no other code point changes', () => {
    const shown = /^⟨U\+[0-9A-F]{4,6}⟩$/;
    // Literal Unicode lists (PropList.txt, DerivedCoreProperties.txt), not the code's regex.
    const hidden = (cp: number) =>
      (cp <= 0x1f && cp !== 0x0a && cp !== 0x09) ||
      (cp >= 0x7f && cp <= 0x9f) ||
      cp === 0x2800 ||
      inRanges(cp, DEFAULT_IGNORABLE) ||
      (inRanges(cp, WHITE_SPACE) && ![0x20, 0x09, 0x0a].includes(cp));
    const wrong: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      const out = visibleClipboardText(ch);
      if (hidden(cp) ? !shown.test(out) : out !== ch) wrong.push(cp.toString(16));
    }
    expect(wrong).toEqual([]);
  });
});
