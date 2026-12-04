import { describe, expect, it, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import {
  cellAtPointer,
  checkedSelectionText,
  snapshotScreen,
  verifySelectionText,
  type ICellPoint,
  type IScreenCell,
  type IScreenSnapshot,
} from '@/lib/terminal-selection-verify';

// Copy verifies the selection. Each "copies" case below is a real drag on tmux 3.6 with
// src/config/tmux.conf, driven by SGR mouse input in a pty: the rows the client showed, the press
// and release cells, and the text tmux put in the pmuxsel buffer.

const isWide = (cp: number): boolean =>
  (cp >= 0x1100 && cp <= 0x115f) ||
  (cp >= 0x2e80 && cp <= 0xa4cf) ||
  (cp >= 0xac00 && cp <= 0xd7a3) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0xff00 && cp <= 0xff60);

/** Rows as xterm.js keeps them: a wide character is a cell of width 2 and a right half of width 0. */
const screenOf = (cols: number, rows: string[]): IScreenSnapshot => ({
  cols,
  rows: rows.map((text) => {
    const cells: IScreenCell[] = [];
    for (const ch of text) {
      if (ch === '\t') {
        const stop = Math.min(cols, (Math.floor(cells.length / 8) + 1) * 8);
        while (cells.length < stop) cells.push({ chars: '', width: 1 });
        continue;
      }
      if (isWide(ch.codePointAt(0)!)) {
        cells.push({ chars: ch, width: 2 }, { chars: '', width: 0 });
      } else {
        cells.push({ chars: ch, width: 1 });
      }
    }
    while (cells.length < cols) cells.push({ chars: '', width: 1 });
    return cells.slice(0, cols);
  }),
});

const at = (col: number, row: number): ICellPoint => ({ col, row });

/** The style of a cell in default colours, as xterm.js reports it. */
const VISIBLE_STYLE = {
  isInvisible: () => 0,
  isInverse: () => 0,
  isBold: () => 0,
  isDim: () => 0,
  getFgColorMode: () => 0,
  getFgColor: () => -1,
  getBgColorMode: () => 0,
  getBgColor: () => -1,
};

interface ICase {
  rows: string[];
  press: ICellPoint;
  release: ICellPoint;
  reply: string;
}

const C = 20;
const blank = ['', '', '', '', ''];

const measured: Record<string, ICase> = {
  'a normal drag': { rows: ['hello world foo bar', ...blank], press: at(2, 0), release: at(10, 0), reply: 'llo worl' },
  'a drag from right to left': { rows: ['hello world foo bar', ...blank], press: at(10, 0), release: at(2, 0), reply: 'llo worl' },
  'three rows': {
    rows: ['alpha beta', 'gamma delta', 'epsilon zeta', '', '', ''],
    press: at(3, 0),
    release: at(5, 2),
    reply: 'ha beta\ngamma delta\nepsil',
  },
  'a wrapped line': {
    rows: ['abcdefghijklmnopqrst', 'uvwxyz0123456789ABCD', 'EFGHIJKLMN', '', '', ''],
    press: at(5, 0),
    release: at(8, 2),
    reply: 'fghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKL',
  },
  'a line wrapped at a space': {
    rows: ['aaaa bbbb cccc dddd ', 'eeee ffff', '', '', '', ''],
    press: at(10, 0),
    release: at(4, 1),
    reply: 'cccc dddd eeee',
  },
  'wide characters, from the right half of one': {
    rows: ['가나다 abc def', ...blank],
    press: at(1, 0),
    release: at(9, 0),
    reply: '나다 ab',
  },
  'wide characters, to the right half of one': {
    rows: ['가나다 abc def', ...blank],
    press: at(0, 0),
    release: at(3, 0),
    reply: '가나',
  },
  'past the end of the text': { rows: ['short', 'next line', '', '', '', ''], press: at(0, 0), release: at(15, 0), reply: 'short' },
  'to the start of the next row': { rows: ['first', 'second', '', '', '', ''], press: at(0, 0), release: at(0, 1), reply: 'first\n' },
  'over blank rows': { rows: ['top', '', '', 'bottom', '', ''], press: at(0, 0), release: at(3, 2), reply: 'top\n\n' },
  tabs: { rows: ['a\tb\tc', ...blank], press: at(0, 0), release: at(12, 0), reply: 'a\tb\t' },
  'in the scrollback (copy mode scrolled up)': {
    rows: ['27', '28', '29', '30', '31', '32'],
    press: at(0, 1),
    release: at(2, 3),
    reply: '28\n29\n30',
  },
};

describe('verifySelectionText: what tmux copies passes', () => {
  for (const [name, c] of Object.entries(measured)) {
    it(name, () => {
      expect(verifySelectionText(screenOf(C, c.rows), c.press, c.release, c.reply)).toEqual({ ok: true });
    });
  }

  it('an empty reply passes: it copies nothing', () => {
    expect(verifySelectionText(screenOf(C, ['x']), at(0, 0), at(1, 0), '')).toEqual({ ok: true });
  });
});

describe('verifySelectionText: a text that is not the selection is refused', () => {
  const normal = measured['a normal drag'];
  const check = (c: ICase, reply: string) => verifySelectionText(screenOf(C, c.rows), c.press, c.release, reply);

  it('a different text', () => {
    expect(check(normal, 'other text')).toMatchObject({ ok: false, reason: 'char', matchedChars: 0 });
  });

  it('the same text with a newline added at the end', () => {
    const c = measured['past the end of the text'];
    expect(check({ ...c, release: at(5, 0) }, 'short\n')).toMatchObject({ ok: false, reason: 'end-after-selection' });
  });

  it('a newline in the middle of a row', () => {
    expect(check(normal, 'llo\nworl')).toMatchObject({ ok: false, reason: 'newline-before-row-end' });
  });

  it('text cut short', () => {
    expect(check(normal, 'llo w')).toMatchObject({ ok: false, reason: 'text-left-out' });
  });

  it('text that starts a cell early', () => {
    expect(check(normal, 'ello worl')).toMatchObject({ ok: false, reason: 'char' });
  });

  it('text that takes the cell under the pointer (vi keys, which tmux.conf does not use)', () => {
    expect(check(normal, 'llo world')).toMatchObject({ ok: false, reason: 'end-after-selection' });
  });

  it('a join of two rows that are not one line', () => {
    const c = measured['three rows'];
    expect(check(c, 'ha betagamma delta\nepsil')).toMatchObject({ ok: false, reason: 'char' });
  });

  it('a tab where the screen has text', () => {
    expect(check(normal, 'llo\tworl')).toMatchObject({ ok: false, reason: 'tab' });
  });

  it('text longer than the screen', () => {
    const c: ICase = { rows: ['ab', 'cd'], press: at(0, 0), release: at(2, 1), reply: 'ab\ncd\nef' };
    expect(check(c, c.reply)).toMatchObject({ ok: false, reason: 'past-screen' });
  });

  it('a drag that scrolled the view past its start (tmux, measured): the start left the screen', () => {
    const c: ICase = {
      rows: ['32', '33', '34', '35', '36', '37'],
      press: at(0, 2),
      release: at(1, 5),
      reply: '29\n30\n31\n32\n33\n34\n35\n36\n3',
    };
    expect(check(c, c.reply)).toMatchObject({ ok: false, reason: 'char', at: { row: 2, col: 0 } });
  });

  it('the refusal says what it measured, with no text from the reply', () => {
    const result = check(normal, 'llo wXrl');
    expect(result).toEqual({
      ok: false,
      reason: 'char',
      at: { row: 0, col: 7 },
      matchedChars: 5,
      replyChars: 8,
      selection: { from: at(2, 0), to: at(10, 0) },
    });
  });
});

describe('checkedSelectionText', () => {
  const c = measured['a normal drag'];
  const screen = screenOf(C, c.rows);

  it('passes the reply on when it is the selection', async () => {
    const onRefused = vi.fn();
    expect(await checkedSelectionText(Promise.resolve('llo worl'), screen, c.press, c.release, onRefused)).toBe('llo worl');
    expect(onRefused).not.toHaveBeenCalled();
  });

  it('turns a reply that is not the selection into no text, with one refusal', async () => {
    const onRefused = vi.fn();
    expect(await checkedSelectionText(Promise.resolve('some other text'), screen, c.press, c.release, onRefused)).toBe('');
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onRefused.mock.calls[0][0]).toMatchObject({ ok: false, reason: 'char' });
  });

  it('an empty reply is no text and no refusal', async () => {
    const onRefused = vi.fn();
    expect(await checkedSelectionText(Promise.resolve(''), screen, c.press, c.release, onRefused)).toBe('');
    expect(onRefused).not.toHaveBeenCalled();
  });
});

describe('cellAtPointer (the cell xterm.js reports to tmux)', () => {
  // 20 columns of 10 px, 6 rows of 20 px, the screen at (10, 20).
  const box = { left: 10, top: 20, width: 200, height: 120 };

  it('maps a pointer to its cell the way xterm.js does', () => {
    expect(cellAtPointer(box, 20, 6, 15, 25)).toEqual(at(0, 0));
    expect(cellAtPointer(box, 20, 6, 20, 40)).toEqual(at(0, 0));
    expect(cellAtPointer(box, 20, 6, 20.5, 40.5)).toEqual(at(1, 1));
    expect(cellAtPointer(box, 20, 6, 119, 79)).toEqual(at(10, 2));
  });

  it('keeps the cell inside the grid', () => {
    expect(cellAtPointer(box, 20, 6, -50, -50)).toEqual(at(0, 0));
    expect(cellAtPointer(box, 20, 6, 900, 900)).toEqual(at(19, 5));
  });
});

describe('snapshotScreen', () => {
  it('reads the rows on screen from the viewport, with each cell and its width', () => {
    const lines: Record<number, IScreenCell[]> = {
      7: [{ chars: 'a', width: 1 }, { chars: '가', width: 2 }, { chars: '', width: 0 }],
      8: [{ chars: 'z', width: 1 }],
    };
    const buffer = {
      viewportY: 7,
      getLine: (y: number) =>
        lines[y]
          ? { getCell: (x: number) => (lines[y][x] ? { ...VISIBLE_STYLE, getChars: () => lines[y][x].chars, getWidth: () => lines[y][x].width } : undefined) }
          : undefined,
    };
    const cell = (chars: string, width: number, hidden = false) => ({ chars, width, hidden });
    expect(snapshotScreen(buffer, 3, 3, { theme: {}, drawBoldTextInBrightColors: true })).toEqual({
      cols: 3,
      rows: [
        [cell('a', 1), cell('가', 2), cell('', 0)],
        [cell('z', 1), cell('', 1), cell('', 1)],
        [cell('', 1), cell('', 1), cell('', 1)],
      ],
    });
  });
});

describe('copy verifies that the selection is visible (a real xterm.js terminal, no DOM)', () => {
  const RENDER = { theme: { foreground: '#e0e0e0', background: '#101010' }, drawBoldTextInBrightColors: true };

  const screenAfter = async (data: string, cols = 40): Promise<IScreenSnapshot> => {
    const terminal = new Terminal({ cols, rows: 3, allowProposedApi: true });
    await new Promise<void>((resolve) => terminal.write(data, resolve));
    const screen = snapshotScreen(terminal.buffer.active, terminal.cols, terminal.rows, RENDER);
    terminal.dispose();
    return screen;
  };

  /** The whole first row as one drag: the reply is the text tmux would copy, so only visibility decides. */
  const check = async (data: string, reply: string) =>
    verifySelectionText(await screenAfter(data), at(0, 0), at(reply.length, 0), reply);

  it('refuses concealed text (SGR 8) inside the selection', async () => {
    const result = await check('echo ok\x1b[8m; touch ./x\x1b[28m', 'echo ok; touch ./x');
    expect(result).toMatchObject({ ok: false, reason: 'hidden-text', at: at(7, 0), matchedChars: 7 });
  });

  it('refuses text drawn in its own background colour', async () => {
    expect(await check('echo ok\x1b[31;41m; touch ./x\x1b[0m', 'echo ok; touch ./x')).toMatchObject({
      ok: false,
      reason: 'hidden-text',
    });
    // A true colour equal to the theme's background, on the default background.
    expect(await check('echo ok\x1b[38;2;16;16;16m; touch ./x\x1b[0m', 'echo ok; touch ./x')).toMatchObject({
      ok: false,
      reason: 'hidden-text',
    });
    // Inverse draws the default foreground as the background: #e0e0e0 text on #e0e0e0.
    expect(await check('echo ok\x1b[7;48;2;224;224;224m; touch ./x\x1b[0m', 'echo ok; touch ./x')).toMatchObject({
      ok: false,
      reason: 'hidden-text',
    });
  });

  it('copies the same text in normal colours', async () => {
    expect(await check('echo ok; touch ./x', 'echo ok; touch ./x')).toEqual({ ok: true });
    expect(await check('echo \x1b[31mok\x1b[0m; \x1b[1;31;41mtouch\x1b[0m ./x', 'echo ok; touch ./x')).toEqual({
      ok: true,
    });
    expect(await check('echo \x1b[7mok\x1b[27m; touch ./x', 'echo ok; touch ./x')).toEqual({ ok: true });
  });

  it('copies concealed blanks: they show what the user saw', async () => {
    expect(await check('ab\x1b[8m   \x1b[28mcd', 'ab   cd')).toEqual({ ok: true });
  });

  it('copies a selection that ends before the hidden text', async () => {
    expect(await check('echo ok\x1b[8m; touch ./x\x1b[28m', 'echo ok')).toEqual({ ok: true });
  });

  it('refuses hidden text that the reply leaves out (the selection is not what was shown)', async () => {
    const screen = await screenAfter('echo ok\x1b[8m; touch ./x\x1b[28m');
    expect(verifySelectionText(screen, at(0, 0), at(18, 0), 'echo ok')).toMatchObject({
      ok: false,
      reason: 'text-left-out',
    });
  });
});

describe('copy refuses code points that draw nothing (a real xterm.js terminal with the Unicode 11 widths purplemux loads)', () => {
  const RENDER = { theme: { foreground: '#e0e0e0', background: '#101010' }, drawBoldTextInBrightColors: true };

  /** The first row written with [data], dragged from column 0 to column [end], with [reply] as the server's text. */
  const check = async (data: string, end: number, reply: string = data) => {
    const terminal = new Terminal({ cols: 40, rows: 3, allowProposedApi: true });
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = '11';
    await new Promise<void>((resolve) => terminal.write(data, resolve));
    const screen = snapshotScreen(terminal.buffer.active, terminal.cols, terminal.rows, RENDER);
    terminal.dispose();
    return verifySelectionText(screen, at(0, 0), at(end, 0), reply);
  };

  it('refuses a zero-width space and a tag character inside a visible cell', async () => {
    expect(await check('zz\u200B\u{E0021}yy', 4)).toMatchObject({ ok: false, reason: 'hidden-text', at: at(1, 0) });
  });

  it('refuses a bidirectional control (RLO)', async () => {
    expect(await check('a\u202Eb', 2)).toMatchObject({ ok: false, reason: 'hidden-text', at: at(0, 0) });
  });

  it('refuses a zero-width space at the row start, which xterm.js keeps in a cell of width 0', async () => {
    // At the drag's start, R2 steps over a width-0 cell, so the reply's zero-width space fails the character match.
    expect(await check('\u200Bab', 3)).toMatchObject({ ok: false, reason: 'char' });
    // Reached inside a drag, the cell is judged before the width-0 step: hidden text.
    const screen: IScreenSnapshot = {
      cols: 2,
      rows: [
        [{ chars: 'a', width: 1 }, { chars: 'b', width: 1 }],
        [{ chars: '\u200B', width: 0 }, { chars: 'c', width: 1 }],
      ],
    };
    expect(verifySelectionText(screen, at(0, 0), at(2, 1), 'abc')).toMatchObject({
      ok: false,
      reason: 'hidden-text',
      at: at(0, 1),
    });
  });

  it('copies an emoji with VS16, a ZWJ sequence and a combining accent', async () => {
    expect(await check('\u2764\uFE0Fx', 2)).toEqual({ ok: true });
    expect(await check('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}x', 7)).toEqual({ ok: true });
    expect(await check('\u{1F3F3}\uFE0F\u200D\u{1F308}x', 4)).toEqual({ ok: true });
    expect(await check('e\u0301x', 2)).toEqual({ ok: true });
  });
});

describe('blanks that are not an ASCII space copy as the spaces the user saw (S11c-blanks; a real xterm.js terminal)', () => {
  const RENDER = { theme: { foreground: '#e0e0e0', background: '#101010' }, drawBoldTextInBrightColors: true };
  // Measured on tmux 3.6 with src/config/tmux.conf: a drag over this line copies its bytes unchanged, and bash takes
  // "hi<U+00A0>#" as one word, so the text after "#" runs although the screen shows a comment.
  const LINE = 'echo hi\u00A0#; rm\u2800x\u3000y end';

  const screenWith = async (data: string): Promise<IScreenSnapshot> => {
    const terminal = new Terminal({ cols: 40, rows: 3, allowProposedApi: true });
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = '11';
    await new Promise<void>((resolve) => terminal.write(data, resolve));
    const screen = snapshotScreen(terminal.buffer.active, terminal.cols, terminal.rows, RENDER);
    terminal.dispose();
    return screen;
  };
  const copied = async (data: string, end: ICellPoint, reply: string) => {
    const onRefused = vi.fn();
    const text = await checkedSelectionText(Promise.resolve(reply), await screenWith(data), at(0, 0), end, onRefused);
    return { text, refused: onRefused.mock.calls.map(([check]) => check) };
  };

  it("copies tmux's text with each blank as ASCII spaces, one per cell: U+3000 is two", async () => {
    const screen = await screenWith(LINE);
    expect(screen.rows[0][15]).toMatchObject({ chars: '\u3000', width: 2 });
    expect(await copied(LINE, at(22, 0), LINE)).toEqual({ text: 'echo hi #; rm x  y end', refused: [] });
  });

  it('a release on the right half of U+3000 copies both of its spaces (R8, measured: tmux copies through it)', async () => {
    expect(await copied(LINE, at(16, 0), 'echo hi\u00A0#; rm\u2800x\u3000')).toEqual({ text: 'echo hi #; rm x  ', refused: [] });
  });

  it('each other mapped blank copies as one space', async () => {
    for (const blank of ['\u2000', '\u2005', '\u200A', '\u202F', '\u205F']) {
      expect(await copied(`a${blank}b`, at(3, 0), `a${blank}b`)).toEqual({ text: 'a b', refused: [] });
    }
  });

  it('a blank is not blank to the row rules: tmux keeps it, so a newline before it is refused (R5)', async () => {
    const screen = await screenWith('abc\u00A0\r\ndef');
    expect(verifySelectionText(screen, at(0, 0), at(1, 1), 'abc\nd')).toMatchObject({
      ok: false,
      reason: 'newline-before-row-end',
      at: at(3, 0),
    });
    expect(verifySelectionText(screen, at(0, 0), at(1, 1), 'abc\u00A0\nd')).toEqual({ ok: true });
  });

  it('refuses U+1680, U+2028, U+2029, a blank with a combining mark, and U+3164 (default-ignorable)', async () => {
    const cases = [['a\u1680b', 1], ['a\u2028b', 1], ['a\u2029b', 1], ['a\u00A0\u0301b', 1], ['a\u2800\u0301b', 1], ['a\u3164b', 1]] as const;
    for (const [data, col] of cases) {
      const { text, refused } = await copied(data, at(4, 0), data);
      expect(text).toBe('');
      expect(refused).toEqual([expect.objectContaining({ ok: false, reason: 'hidden-text', at: at(col, 0) })]);
    }
  });
});
